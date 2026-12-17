import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db/db.js";

describe("database backup", () => {
  it("writes a complete, openable copy while the database stays open", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rssl-backup-"));
    const db = new Db(path.join(dir, "live.db"));
    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT)");
    db.run("INSERT INTO note (body) VALUES (?)", "kept");

    const file = path.join(dir, "backups", "copy.db");
    db.backupTo(file);
    db.run("INSERT INTO note (body) VALUES (?)", "after the backup");

    const copy = new Db(file);
    expect(copy.all<{ body: string }>("SELECT body FROM note").map((r) => r.body)).toEqual(["kept"]);
    copy.close();
    expect(() => db.backupTo(file)).toThrow(/already exists/);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
