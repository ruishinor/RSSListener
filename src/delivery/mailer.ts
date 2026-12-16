import fs from "node:fs";
import path from "node:path";
import nodemailer, { type Transporter } from "nodemailer";
import { escapeAttribute, escapeText } from "entities";
import type { App } from "../app.js";
import { kvGet, kvSet } from "../util/kv.js";
import { randomToken } from "../util/crypto.js";
import { log } from "../log.js";

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
}

const ALERTS_PER_HOUR = 20;

/** Outbound email (digests, alerts). Default "file" transport writes .eml files to data/outbox. */
export class Mailer {
  private transport?: Transporter;
  readonly outbox: string;

  constructor(private app: App) {
    this.outbox = path.join(app.cfg.dataDir, "outbox");
  }

  private getTransport(): Transporter {
    if (!this.transport) {
      const target = this.app.cfg.email.outbound;
      this.transport =
        target === "file" ? nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" }) : nodemailer.createTransport(target);
    }
    return this.transport;
  }

  async send(mail: Mail): Promise<string> {
    const info = await this.getTransport().sendMail({
      from: this.app.cfg.email.from,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      headers: mail.headers,
    });
    if (this.app.cfg.email.outbound === "file") {
      fs.mkdirSync(this.outbox, { recursive: true });
      const file = path.join(this.outbox, `${Date.now()}-${randomToken(6)}.eml`);
      fs.writeFileSync(file, (info as any).message as Buffer);
      log.info({ file, to: mail.to, subject: mail.subject }, "mail written to outbox");
      return file;
    }
    return info.messageId;
  }

  async ruleAlert(userId: number, itemId: number, ruleId: number): Promise<void> {
    const user = this.app.users.byId(userId);
    const rule = this.app.db.get<{ name: string }>("SELECT name FROM rules WHERE id=? AND user_id=?", ruleId, userId);
    const item = this.app.items.get(userId, itemId, { proxy: false });
    if (!user || !rule || !item) return;
    // Rate limit alerts per user; overflow is still visible in the app and digests.
    const hourKey = `alerts:${userId}:${Math.floor(Date.now() / 3600_000)}`;
    const sent = Number(kvGet(this.app.db, hourKey) ?? "0");
    if (sent >= ALERTS_PER_HOUR) return;
    kvSet(this.app.db, hourKey, String(sent + 1), 2 * 3600_000);
    const link = `${this.app.cfg.publicUrl}/?item=${itemId}`;
    await this.send({
      to: user.email,
      subject: `[${rule.name}] ${item.title}`,
      html: `<p style="color:#666;font:13px system-ui">Matched rule <b>${escapeText(rule.name)}</b> · ${escapeText(item.sourceTitle)}</p>
<h2 style="font:600 20px system-ui"><a href="${escapeAttribute(item.url ?? link)}">${escapeText(item.title)}</a></h2>
<p style="font:15px/1.5 system-ui">${escapeText(item.summary ?? "")}</p>
<p><a href="${escapeAttribute(link)}">Open in RSSListener</a></p>`,
      text: `${item.title}\n${item.url ?? link}\n\n${item.summary ?? ""}`,
    });
  }
}
