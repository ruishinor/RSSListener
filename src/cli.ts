#!/usr/bin/env node
import fs from "node:fs";
import { App } from "./app.js";
import { loadConfig } from "./config.js";
import { importOpml } from "./delivery/opml.js";
import { log } from "./log.js";

const USAGE = `RSSListener — content aggregation & automation platform

Usage:
  rsslistener serve [--roles=api,worker,scheduler,smtp]   Start the platform (default: all roles)
  rsslistener migrate                                      Apply database migrations and exit
  rsslistener user:create --email E --password P [--admin] Create a user
                         (or --password-stdin to read the password from standard input)
  rsslistener import-opml --email E FILE.opml              Import subscriptions for a user
  rsslistener fetch-due                                    Run one scheduler + worker pass and exit
  rsslistener retention                                    Run the retention job once and exit
  rsslistener backup FILE                                  Save a copy of the database (safe while running)
  rsslistener users:count                                  Print how many accounts exist

Configuration is read from environment variables (see .env.example).`;

function arg(name: string): string | undefined {
  const pre = `--${name}=`;
  const i = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(pre));
  if (i < 0) return undefined;
  const a = process.argv[i];
  return a.startsWith(pre) ? a.slice(pre.length) : process.argv[i + 1];
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }
  const roles = arg("roles");
  const cfg = loadConfig(roles ? { ROLES: roles } : {});
  if (cmd === "serve") {
    const app = new App(cfg);
    await app.start();
    const shutdown = async (sig: string) => {
      log.info({ sig }, "shutting down");
      await app.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    return;
  }
  const app = new App({ ...cfg, roles: new Set() });
  try {
    switch (cmd) {
      case "migrate":
        console.log("database is up to date:", cfg.dbPath);
        break;
      case "user:create": {
        const email = arg("email");
        const password = process.argv.includes("--password-stdin")
          ? fs.readFileSync(0, "utf8").replace(/\r?\n$/, "")
          : arg("password");
        if (!email || !password) throw new Error("--email and --password (or --password-stdin) are required");
        const u = app.users.create(email, password, { admin: process.argv.includes("--admin") });
        console.log(`created user ${u.email} (id ${u.id}${u.is_admin ? ", admin" : ""})`);
        console.log(`newsletter address: ${app.email.addressFor(u.inbound_token)}`);
        break;
      }
      case "import-opml": {
        const email = arg("email");
        const file = process.argv[process.argv.length - 1];
        const u = email ? app.users.byEmail(email) : undefined;
        if (!u) throw new Error("unknown --email");
        const r = importOpml(app, u.id, fs.readFileSync(file, "utf8"));
        console.log(`imported ${r.imported} subscriptions, ${r.failed.length} failed`);
        break;
      }
      case "fetch-due":
        app.schedulerTick();
        await app.worker.drain();
        console.log("done");
        break;
      case "retention":
        console.log(app.compliance.retention());
        break;
      case "backup": {
        const file = process.argv[3];
        if (!file || file.startsWith("--")) throw new Error("usage: rsslistener backup FILE");
        app.db.backupTo(file);
        console.log(`saved ${file}`);
        break;
      }
      case "users:count":
        console.log(app.users.count());
        break;
      default:
        console.log(USAGE);
        process.exitCode = 1;
    }
  } finally {
    await app.stop();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
