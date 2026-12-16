import { SMTPServer } from "smtp-server";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import type { App } from "../app.js";
import type { RawEntry } from "../core/types.js";
import { sha256Hex } from "../util/crypto.js";
import { log } from "../log.js";
import { textToHtml } from "../normalize/normalizer.js";

/**
 * Inbound newsletters (Kill-the-Newsletter style). Each user has a private address
 * <token>@INBOUND_DOMAIN (plus-addressing allowed). Every sender becomes its own private
 * source in the "Newsletters" folder. Accepts via a built-in SMTP server or an HTTP endpoint
 * fed by a mail provider's inbound webhook.
 */
export class InboundEmail {
  private server?: SMTPServer;

  constructor(private app: App) {}

  addressFor(inboundToken: string): string {
    return `${inboundToken}@${this.app.cfg.email.inboundDomain}`;
  }

  /** Resolve recipient address → user (null when unknown or wrong domain). */
  userForAddress(address: string) {
    const m = address.trim().toLowerCase().match(/^([a-z0-9]+)(?:\+[^@]*)?@(.+)$/);
    if (!m) return undefined;
    const domain = this.app.cfg.email.inboundDomain.toLowerCase();
    if (m[2] !== domain) return undefined;
    return this.app.users.byInboundToken(m[1]);
  }

  async receive(raw: Buffer, recipients: string[]): Promise<{ delivered: number; itemIds: number[] }> {
    const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: false });
    const users = new Map<number, string>();
    for (const r of recipients.length ? recipients : addresses(mail.to)) {
      const u = this.userForAddress(r);
      if (u) users.set(u.id, r);
    }
    const itemIds: number[] = [];
    for (const userId of users.keys()) {
      const entry = mailToEntry(mail, raw);
      const from = mail.from?.value?.[0];
      const senderKey = (from?.address ?? "unknown").toLowerCase();
      const title = from?.name || from?.address || "Newsletter";
      const source = this.app.sources.privateSource(userId, "email", senderKey, title, "Newsletters", from?.address ? `mailto:${from.address}` : undefined);
      const stats = this.app.pipeline.ingest(source, [entry], { via: "email" });
      itemIds.push(...stats.itemIds);
    }
    return { delivered: users.size, itemIds };
  }

  async startSmtp(): Promise<void> {
    const cfg = this.app.cfg.email;
    this.server = new SMTPServer({
      name: cfg.inboundDomain,
      banner: "RSSListener inbound mail",
      authOptional: true,
      disabledCommands: ["AUTH", "STARTTLS"],
      size: cfg.maxMessageBytes,
      logger: false,
      onRcptTo: (address, _session, cb) => {
        if (this.userForAddress(address.address)) return cb();
        const err = new Error("No such mailbox") as Error & { responseCode: number };
        err.responseCode = 550;
        cb(err);
      },
      onData: (stream, session, cb) => {
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= cfg.maxMessageBytes) chunks.push(c);
        });
        stream.on("end", () => {
          if ((stream as any).sizeExceeded) {
            const err = new Error("Message too large") as Error & { responseCode: number };
            err.responseCode = 552;
            return cb(err);
          }
          const rcpts = session.envelope.rcptTo.map((r) => r.address);
          this.receive(Buffer.concat(chunks), rcpts)
            .then(() => cb())
            .catch((e) => {
              log.warn({ err: (e as Error).message }, "inbound mail failed");
              cb(e as Error);
            });
        });
      },
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(cfg.smtpInboundPort, cfg.smtpInboundHost, () => resolve());
    });
    log.info({ port: cfg.smtpInboundPort, domain: cfg.inboundDomain }, "SMTP inbound listening");
  }

  async stopSmtp(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = undefined;
  }
}

function addresses(a: AddressObject | AddressObject[] | undefined): string[] {
  if (!a) return [];
  const list = Array.isArray(a) ? a : [a];
  return list.flatMap((x) => x.value.map((v) => v.address ?? "")).filter(Boolean);
}

export function mailToEntry(mail: ParsedMail, raw: Buffer): RawEntry {
  const html = typeof mail.html === "string" && mail.html ? mail.html : mail.text ? textToHtml(mail.text) : "";
  const listUnsub = mail.headers.get("list-unsubscribe");
  const webVersion = html.match(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>\s*(view (it )?(in|on) (your )?(web )?browser|view online|read online|web version)/i)?.[1];
  return {
    guid: mail.messageId ?? sha256Hex(raw.subarray(0, 64 * 1024)),
    title: mail.subject ?? "(no subject)",
    contentHtml: html,
    author: mail.from?.value?.[0]?.name || mail.from?.value?.[0]?.address,
    published: mail.date ?? new Date(),
    url: webVersion,
    kind: "email",
    meta: {
      from: mail.from?.value?.[0]?.address,
      listId: mail.headers.get("list-id") ? String((mail.headers.get("list-id") as any)?.text ?? mail.headers.get("list-id")) : undefined,
      listUnsubscribe: listUnsub ? String(typeof listUnsub === "object" ? JSON.stringify(listUnsub) : listUnsub) : undefined,
      attachments: mail.attachments?.map((a) => ({ filename: a.filename, type: a.contentType, size: a.size })),
    },
  };
}
