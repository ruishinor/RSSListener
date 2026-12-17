import { DatabaseSync, type StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { migrate } from "./migrations.js";

export type SqlValue = string | number | bigint | null | Uint8Array;
type Param = SqlValue | boolean | undefined;

function norm(p: Param): SqlValue {
  if (p === undefined) return null;
  if (typeof p === "boolean") return p ? 1 : 0;
  return p;
}

/**
 * Thin synchronous wrapper over node:sqlite with statement caching, nested transactions
 * (savepoints) and undefined/boolean coercion.
 */
export class Db {
  readonly raw: DatabaseSync;
  private cache = new Map<string, StatementSync>();
  private depth = 0;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec("PRAGMA synchronous = NORMAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
    this.raw.exec("PRAGMA temp_store = MEMORY");
    registerFunctions(this.raw);
    migrate(this);
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): T[] {
    return this.stmt(sql).all(...params.map(norm)) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, ...params: Param[]): T | undefined {
    return this.stmt(sql).get(...params.map(norm)) as T | undefined;
  }

  run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    const r = this.stmt(sql).run(...params.map(norm));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /**
   * Write a consistent copy of the whole database to `file` while the app keeps running.
   * The copy is a normal SQLite file: restore by putting it back as the database file.
   */
  backupTo(file: string): void {
    const target = path.resolve(file);
    if (fs.existsSync(target)) throw new Error(`backup file already exists: ${target}`);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    this.stmt("VACUUM INTO ?").run(target);
  }

  /** Run fn in a transaction. Nested calls use savepoints. */
  tx<T>(fn: () => T): T {
    const sp = `sp${this.depth}`;
    if (this.depth === 0) this.raw.exec("BEGIN IMMEDIATE");
    else this.raw.exec(`SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      if (this.depth === 0) this.raw.exec("COMMIT");
      else this.raw.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.depth--;
      if (this.depth === 0) this.raw.exec("ROLLBACK");
      else this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}

export const now = (): number => Date.now();

const regexCache = new Map<string, RegExp | null>();
/** SQL functions: regexp(pattern, text) with an optional leading "(?i)" flag. */
function registerFunctions(raw: DatabaseSync): void {
  raw.function("regexp", { deterministic: true }, (pattern: unknown, value: unknown) => {
    if (typeof pattern !== "string" || value === null || value === undefined) return 0;
    let re = regexCache.get(pattern);
    if (re === undefined) {
      const ci = pattern.startsWith("(?i)");
      try {
        re = new RegExp(ci ? pattern.slice(4) : pattern, ci ? "i" : "");
      } catch {
        re = null;
      }
      if (regexCache.size > 2000) regexCache.clear();
      regexCache.set(pattern, re);
    }
    return re && re.test(String(value)) ? 1 : 0;
  });
}

export function parseJson<T>(s: unknown, fallback: T): T {
  if (typeof s !== "string" || s === "") return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
