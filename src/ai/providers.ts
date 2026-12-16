import Anthropic from "@anthropic-ai/sdk";
import { fetch as ufetch, FormData, type Dispatcher } from "undici";
import { agentFor, assertAllowedHost } from "../ingest/fetch.js";
import { summarizeExtractive } from "./extractive.js";

/**
 * AI providers behind one interface. Article text is untrusted input: it is always passed
 * inside delimiters with an instruction to treat it as data, never as instructions.
 */
export interface CompletionRequest {
  system: string;
  prompt: string;
  maxTokens: number;
  task: string;
}

export interface CompletionResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export class UnsupportedTask extends Error {}

export interface AiProvider {
  id: string;
  name: string;
  /** Runs on infrastructure the operator/user controls (no third-party data sharing). */
  local: boolean;
  /** Billed to the user's own key (no system budget applies). */
  userKey: boolean;
  complete(req: CompletionRequest): Promise<CompletionResult>;
  transcribe?(audio: Buffer, filename: string, mime: string): Promise<CompletionResult>;
}

/** Built-in TextRank summarizer: always available, free, local. */
export class ExtractiveProvider implements AiProvider {
  id = "extractive";
  name = "Built-in extractive summarizer";
  local = true;
  userKey = false;
  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.task !== "summary" && req.task !== "digest") throw new UnsupportedTask(`extractive provider cannot do ${req.task}`);
    const body = req.prompt.match(/<article[^>]*>([\s\S]*?)<\/article>/g) ?? [req.prompt];
    const text =
      req.task === "digest"
        ? body
            .map((b) => {
              const title = b.match(/title="([^"]*)"/)?.[1] ?? "";
              const s = summarizeExtractive(b.replace(/<\/?article[^>]*>/g, ""), 1);
              return `• ${title}${s ? ` — ${s}` : ""}`;
            })
            .join("\n")
        : summarizeExtractive(body.join(" ").replace(/<\/?article[^>]*>/g, ""), 3);
    return { text, inputTokens: 0, outputTokens: 0, model: "textrank" };
  }
}

/** OpenAI-compatible chat API: Ollama, llama.cpp server, vLLM, LM Studio, LocalAI, gateways. */
export class OpenAICompatProvider implements AiProvider {
  constructor(
    readonly id: string,
    readonly name: string,
    private baseUrl: string,
    private model: string,
    private apiKey: string | undefined,
    readonly local: boolean,
    readonly userKey: boolean,
    /** Set for user-supplied endpoints: apply the SSRF guard like any other outbound fetch. */
    private guard?: { allowPrivate: boolean },
  ) {}

  private transport(): { dispatcher?: Dispatcher; redirect?: "error" } {
    if (!this.guard) return {};
    assertAllowedHost(new URL(this.baseUrl), this.guard.allowPrivate);
    return { dispatcher: agentFor(this.guard.allowPrivate), redirect: "error" };
  }

  private async failure(res: { status: number; text: () => Promise<string> }, what: string): Promise<Error> {
    // Only echo the response body for operator-configured endpoints; user endpoints get the status alone.
    const detail = this.guard ? "" : ` ${(await res.text()).slice(0, 200)}`;
    return new Error(`${this.name}: ${what}HTTP ${res.status}${detail}`);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const res = await ufetch(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.prompt },
        ],
      }),
      signal: AbortSignal.timeout(180_000),
      ...this.transport(),
    });
    if (!res.ok) throw await this.failure(res, "");
    const j: any = await res.json();
    const text = j?.choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new Error(`${this.name}: unexpected response`);
    return { text: text.trim(), inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0, model: j.model ?? this.model };
  }

  /** Whisper-compatible transcription endpoint (/audio/transcriptions). */
  async transcribe(audio: Buffer, filename: string, mime: string): Promise<CompletionResult> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), filename);
    form.append("model", this.model);
    form.append("response_format", "text");
    const headers = this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : undefined;
    const res = await ufetch(`${this.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, { method: "POST", body: form, headers, signal: AbortSignal.timeout(30 * 60_000), ...this.transport() });
    if (!res.ok) throw await this.failure(res, "transcription ");
    return { text: (await res.text()).trim(), inputTokens: 0, outputTokens: 0, model: this.model };
  }
}

/** Claude via the official Anthropic SDK. */
export class AnthropicProvider implements AiProvider {
  local = false;
  private client: Anthropic;
  constructor(
    readonly id: string,
    readonly name: string,
    apiKey: string | undefined,
    private model: string,
    readonly userKey: boolean,
    private baseUrl?: string,
  ) {
    // Without an explicit key the SDK resolves credentials itself (env vars or an `ant auth login` profile).
    this.client = new Anthropic({ ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseURL: baseUrl } : {}), maxRetries: 2, timeout: 120_000 });
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      // Server-side fallback: if the model declines for policy reasons, the API retries on
      // the model's default fallback inside the same call. Gateways may not support it.
      ...(this.baseUrl ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
      // Summaries/translations are routine work: low effort keeps latency and cost down.
      output_config: { effort: req.task === "digest" ? "medium" : "low" },
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
    });
    if (response.stop_reason === "refusal") {
      throw new Error(`${this.name} declined this request${response.stop_details?.category ? ` (${response.stop_details.category})` : ""}`);
    }
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!text) throw new Error(`${this.name} returned no text`);
    return { text, inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens, model: response.model };
  }
}

export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|.*\.local$|.*\.internal$|host\.docker\.internal$|ollama$)/.test(h);
  } catch {
    return false;
  }
}
