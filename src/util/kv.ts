import type { Db } from "../db/db.js";
import { now } from "../db/db.js";

export function kvGet(db: Db, key: string): string | undefined {
  const row = db.get<{ value: string; expires_at: number | null }>("SELECT value, expires_at FROM kv WHERE key=?", key);
  if (!row) return undefined;
  if (row.expires_at && row.expires_at < now()) {
    db.run("DELETE FROM kv WHERE key=?", key);
    return undefined;
  }
  return row.value;
}

export function kvSet(db: Db, key: string, value: string, ttlMs?: number): void {
  db.run(
    "INSERT INTO kv(key, value, expires_at, updated_at) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at, updated_at=excluded.updated_at",
    key,
    value,
    ttlMs ? now() + ttlMs : null,
    now(),
  );
}
