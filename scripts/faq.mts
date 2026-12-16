// Writes docs/FAQ.md from web/src/faq.ts (the single source of the FAQ). Run: npm run faq
import fs from "node:fs";
import { faqToMarkdown } from "../web/src/faq.ts";

const out = new URL("../docs/FAQ.md", import.meta.url);
fs.writeFileSync(out, faqToMarkdown());
console.log(`wrote ${out.pathname}`);
