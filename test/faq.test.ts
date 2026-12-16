import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { FAQ, faqToMarkdown } from "../web/src/faq.js";

describe("FAQ", () => {
  it("docs/FAQ.md matches the in-app FAQ (run `npm run faq` after editing web/src/faq.ts)", () => {
    expect(fs.readFileSync(new URL("../docs/FAQ.md", import.meta.url), "utf8")).toBe(faqToMarkdown());
  });

  it("has unique questions and section ids", () => {
    const qs = FAQ.flatMap((s) => s.entries.map((e) => e.q));
    expect(new Set(qs).size).toBe(qs.length);
    expect(new Set(FAQ.map((s) => s.id)).size).toBe(FAQ.length);
  });

  it("keeps sentences short for non-native readers", () => {
    for (const e of FAQ.flatMap((s) => s.entries)) {
      const sentences = e.a.replace(/`[^`]*`/g, "x").split(/(?<=[.!?:])\s+|\n/);
      for (const s of sentences) expect(s.split(/\s+/).length, `${e.q}: "${s}"`).toBeLessThanOrEqual(40);
    }
  });
});
