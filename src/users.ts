import { Db, now, parseJson } from "./db/db.js";
import type { User, UserSettings } from "./core/types.js";
import { hashPassword, randomToken, sha256Hex, verifyPassword } from "./util/crypto.js";

const SESSION_TTL_MS = 30 * 24 * 3600_000;

export class Users {
  constructor(private db: Db) {}

  create(email: string, password: string, opts: { admin?: boolean; timezone?: string } = {}): User {
    email = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error("invalid email");
    if (password.length < 8) throw new Error("password must be at least 8 characters");
    if (this.byEmail(email)) throw new Error("email already registered");
    const isFirst = (this.db.get<{ n: number }>("SELECT COUNT(*) n FROM users")?.n ?? 0) === 0;
    const r = this.db.run(
      `INSERT INTO users(email, password_hash, is_admin, timezone, inbound_token, created_at) VALUES (?,?,?,?,?,?)`,
      email,
      hashPassword(password),
      opts.admin || isFirst ? 1 : 0,
      opts.timezone ?? "UTC",
      randomToken(9).toLowerCase().replace(/[^a-z0-9]/g, "x"),
      now(),
    );
    return this.byId(r.lastInsertRowid)!;
  }

  byId(id: number): User | undefined {
    return this.db.get<User>(
      "SELECT id, email, is_admin, timezone, inbound_token, settings, created_at FROM users WHERE id=?",
      id,
    );
  }
  byEmail(email: string): User | undefined {
    return this.db.get<User>(
      "SELECT id, email, is_admin, timezone, inbound_token, settings, created_at FROM users WHERE email=?",
      email.trim().toLowerCase(),
    );
  }
  byInboundToken(token: string): User | undefined {
    return this.db.get<User>(
      "SELECT id, email, is_admin, timezone, inbound_token, settings, created_at FROM users WHERE inbound_token=?",
      token.toLowerCase(),
    );
  }
  count(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) n FROM users")?.n ?? 0;
  }

  authenticate(email: string, password: string): User | undefined {
    const row = this.db.get<{ id: number; password_hash: string }>(
      "SELECT id, password_hash FROM users WHERE email=?",
      email.trim().toLowerCase(),
    );
    if (!row) {
      // Constant-ish time: still run a hash to avoid user enumeration by timing.
      verifyPassword(password, hashPassword("timing-equalizer"));
      return undefined;
    }
    return verifyPassword(password, row.password_hash) ? this.byId(row.id) : undefined;
  }

  changePassword(userId: number, password: string): void {
    if (password.length < 8) throw new Error("password must be at least 8 characters");
    this.db.run("UPDATE users SET password_hash=? WHERE id=?", hashPassword(password), userId);
    this.db.run("DELETE FROM sessions WHERE user_id=?", userId);
  }

  settings(user: User): UserSettings {
    return parseJson<UserSettings>(user.settings, {});
  }
  updateSettings(userId: number, patch: Partial<UserSettings> & { timezone?: string }): UserSettings {
    const u = this.byId(userId)!;
    const { timezone, ...rest } = patch;
    const merged = { ...this.settings(u), ...rest };
    this.db.run("UPDATE users SET settings=? WHERE id=?", JSON.stringify(merged), userId);
    if (timezone) this.db.run("UPDATE users SET timezone=? WHERE id=?", timezone, userId);
    return merged;
  }

  createSession(userId: number, userAgent?: string): string {
    const token = randomToken(32);
    this.db.run(
      "INSERT INTO sessions(token_hash, user_id, created_at, expires_at, user_agent) VALUES (?,?,?,?,?)",
      sha256Hex(token),
      userId,
      now(),
      now() + SESSION_TTL_MS,
      userAgent?.slice(0, 200),
    );
    return token;
  }
  userForSession(token: string): User | undefined {
    const row = this.db.get<{ user_id: number; expires_at: number }>(
      "SELECT user_id, expires_at FROM sessions WHERE token_hash=?",
      sha256Hex(token),
    );
    if (!row || row.expires_at < now()) return undefined;
    return this.byId(row.user_id);
  }
  deleteSession(token: string): void {
    this.db.run("DELETE FROM sessions WHERE token_hash=?", sha256Hex(token));
  }

  createApiToken(userId: number, name: string, kind: "api" | "greader" = "api"): { id: number; token: string } {
    const token = `rdr_${randomToken(30)}`;
    const r = this.db.run(
      "INSERT INTO api_tokens(user_id, name, kind, token_hash, created_at) VALUES (?,?,?,?,?)",
      userId,
      name,
      kind,
      sha256Hex(token),
      now(),
    );
    return { id: r.lastInsertRowid, token };
  }
  userForApiToken(token: string): User | undefined {
    const row = this.db.get<{ id: number; user_id: number }>(
      "SELECT id, user_id FROM api_tokens WHERE token_hash=?",
      sha256Hex(token),
    );
    if (!row) return undefined;
    this.db.run("UPDATE api_tokens SET last_used_at=? WHERE id=?", now(), row.id);
    return this.byId(row.user_id);
  }
  listApiTokens(userId: number) {
    return this.db.all(
      "SELECT id, name, kind, created_at, last_used_at FROM api_tokens WHERE user_id=? ORDER BY id",
      userId,
    );
  }
  deleteApiToken(userId: number, id: number): void {
    this.db.run("DELETE FROM api_tokens WHERE user_id=? AND id=?", userId, id);
  }

  audit(userId: number | null, action: string, detail?: unknown, ip?: string): void {
    this.db.run(
      "INSERT INTO audit_log(user_id, action, detail, ip, created_at) VALUES (?,?,?,?,?)",
      userId,
      action,
      detail === undefined ? null : JSON.stringify(detail),
      ip ?? null,
      now(),
    );
  }
}
