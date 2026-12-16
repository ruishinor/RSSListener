import type { Db } from "../db/db.js";
import { now, parseJson } from "../db/db.js";
import { metrics } from "../metrics.js";
import { type Node, parseQuery } from "../query/ast.js";
import { type EvalItem, ItemTokens, evaluate } from "../query/evaluate.js";
import { Percolator } from "../query/percolator.js";

export type RuleAction =
  | { type: "tag"; tag: string }
  | { type: "star" }
  | { type: "read" }
  | { type: "hide" }
  | { type: "webhook"; webhookId?: number }
  | { type: "email" }
  | { type: "push" }
  | { type: "fulltext" }
  | { type: "summarize" }
  | { type: "translate"; lang: string };

export const STATE_ACTIONS = new Set(["tag", "star", "read", "hide"]);

export interface RuleRow {
  id: number;
  user_id: number;
  name: string;
  kind: "filter" | "monitor";
  query: string;
  scope: "subscriptions" | "public";
  actions: string;
  enabled: number;
  match_count: number;
  last_matched_at: number | null;
  created_at: number;
  updated_at: number;
}

interface CompiledRule {
  row: RuleRow;
  ast: Node;
  actions: RuleAction[];
}

export interface SubscriberInfo {
  folder: string | null;
  /** This copy is a duplicate of a story the user already has → rules are skipped. */
  hiddenDup: boolean;
}

export interface RuleMatch {
  ruleId: number;
  userId: number;
  itemId: number;
  /** false when this (rule, story cluster) already fired before: side effects are skipped. */
  firstInCluster: boolean;
  actions: RuleAction[];
}

export type SideEffectHandler = (action: RuleAction, rule: RuleRow, itemId: number, userId: number) => void;

export function tagItem(db: Db, userId: number, itemId: number, tag: string, origin = "user"): void {
  const name = tag.trim().slice(0, 64);
  if (!name) return;
  db.run("INSERT OR IGNORE INTO tags(user_id, name) VALUES (?,?)", userId, name);
  const t = db.get<{ id: number }>("SELECT id FROM tags WHERE user_id=? AND name=?", userId, name)!;
  db.run(
    "INSERT OR IGNORE INTO item_tags(user_id, item_id, tag_id, origin, created_at) VALUES (?,?,?,?,?)",
    userId,
    itemId,
    t.id,
    origin,
    now(),
  );
}

export function untagItem(db: Db, userId: number, itemId: number, tag: string): void {
  db.run(
    "DELETE FROM item_tags WHERE user_id=? AND item_id=? AND tag_id IN (SELECT id FROM tags WHERE user_id=? AND name=?)",
    userId,
    itemId,
    userId,
    tag,
  );
}

/**
 * Real-time evaluation of every incoming item against all enabled rules/monitors.
 * State actions (tag/star/read/hide) apply to every matching item; side-effect actions
 * (webhook/email/AI/full text) fire at most once per (rule, story cluster).
 */
export class RuleEngine {
  private compiled?: { perc: Percolator<number>; rules: Map<number, CompiledRule> };

  constructor(
    private db: Db,
    private onSideEffect: SideEffectHandler = () => {},
  ) {}

  setSideEffectHandler(h: SideEffectHandler): void {
    this.onSideEffect = h;
  }

  invalidate(): void {
    this.compiled = undefined;
  }

  private load() {
    if (this.compiled) return this.compiled;
    const perc = new Percolator<number>();
    const rules = new Map<number, CompiledRule>();
    for (const row of this.db.all<RuleRow>("SELECT * FROM rules WHERE enabled=1 ORDER BY id")) {
      try {
        const ast = parseQuery(row.query);
        rules.set(row.id, { row, ast, actions: parseJson<RuleAction[]>(row.actions, []) });
        perc.add(row.id, ast);
      } catch {
        /* invalid stored query: skipped (validated on save) */
      }
    }
    this.compiled = { perc, rules };
    return this.compiled;
  }

  stats(): { rules: number } {
    return { rules: this.load().rules.size };
  }

  evaluateItem(input: {
    itemId: number;
    clusterId: number;
    publicSource: boolean;
    item: EvalItem;
    subscribers: Map<number, SubscriberInfo>;
    /** false for historic items on a source's first fetch: state actions only. */
    allowSideEffects?: boolean;
  }): RuleMatch[] {
    const { perc, rules } = this.load();
    if (!rules.size) return [];
    const tk = new ItemTokens({ ...input.item });
    const candidates = [...perc.candidates(tk.set("any"))].sort((a, b) => a - b);
    metrics.percolatorCandidates.inc({ kind: "total" }, perc.total);
    metrics.percolatorCandidates.inc({ kind: "candidate" }, candidates.length);
    const matches: RuleMatch[] = [];
    const userTags = new Map<number, string[]>();
    for (const id of candidates) {
      const rule = rules.get(id);
      if (!rule) continue;
      const userId = rule.row.user_id;
      const sub = input.subscribers.get(userId);
      if (rule.row.scope === "subscriptions" && !sub) continue;
      if (rule.row.scope === "public" && !sub && !input.publicSource) continue;
      if (sub?.hiddenDup) continue;
      tk.item.folder = sub?.folder ?? null;
      tk.item.tags = userTags.get(userId) ?? [];
      tk.item.matchedRules = matches.filter((m) => m.userId === userId).map((m) => m.ruleId);
      if (!evaluate(rule.ast, tk)) continue;
      const m = this.apply(rule, input.itemId, input.clusterId, input.item, !!sub, input.allowSideEffects !== false);
      matches.push(m);
      for (const a of rule.actions) if (a.type === "tag") userTags.set(userId, [...(userTags.get(userId) ?? []), a.tag]);
    }
    return matches;
  }

  private apply(rule: CompiledRule, itemId: number, clusterId: number, item: EvalItem, subscribed: boolean, sideEffects: boolean): RuleMatch {
    const db = this.db;
    const userId = rule.row.user_id;
    const t = now();
    return db.tx(() => {
      if (!subscribed) {
        // Monitor hit on a public source the user does not follow: surface it in the monitor stream.
        db.run(
          `INSERT OR IGNORE INTO user_items(user_id, item_id, source_id, published_at, origin, created_at) VALUES (?,?,?,?,?,?)`,
          userId,
          itemId,
          item.sourceId,
          item.publishedAt,
          "monitor",
          t,
        );
      }
      const fired = db.run(
        "INSERT OR IGNORE INTO rule_fires(rule_id, cluster_id, item_id, fired_at) VALUES (?,?,?,?)",
        rule.row.id,
        clusterId,
        itemId,
        t,
      ).changes > 0;
      for (const a of rule.actions) {
        if (a.type === "tag") tagItem(db, userId, itemId, a.tag, `rule:${rule.row.id}`);
        else if (a.type === "star") db.run("UPDATE user_items SET starred=1, starred_at=? WHERE user_id=? AND item_id=?", t, userId, itemId);
        else if (a.type === "read") db.run("UPDATE user_items SET read=1, read_at=? WHERE user_id=? AND item_id=?", t, userId, itemId);
        else if (a.type === "hide")
          db.run("UPDATE user_items SET hidden=1, hidden_reason=? WHERE user_id=? AND item_id=?", `rule:${rule.row.id}`, userId, itemId);
      }
      if (fired) {
        db.run("UPDATE rules SET match_count = match_count + 1, last_matched_at=? WHERE id=?", t, rule.row.id);
        metrics.ruleMatches.inc({ kind: rule.row.kind });
        if (sideEffects) for (const a of rule.actions) if (!STATE_ACTIONS.has(a.type)) this.onSideEffect(a, rule.row, itemId, userId);
      }
      return { ruleId: rule.row.id, userId, itemId, firstInCluster: fired, actions: rule.actions };
    });
  }
}

/** Invalid user input in a rule definition (mapped to HTTP 400). */
export class RuleValidationError extends Error {}

export function validateActions(input: unknown): RuleAction[] {
  if (!Array.isArray(input)) throw new RuleValidationError("actions must be an array");
  return input.map((a: any) => {
    switch (a?.type) {
      case "tag":
        if (typeof a.tag !== "string" || !a.tag.trim()) throw new RuleValidationError("tag action needs a tag");
        return { type: "tag", tag: a.tag.trim().slice(0, 64) };
      case "star":
      case "read":
      case "hide":
      case "email":
      case "push":
      case "fulltext":
      case "summarize":
        return { type: a.type };
      case "webhook":
        return { type: "webhook", webhookId: a.webhookId ? Number(a.webhookId) : undefined };
      case "translate":
        if (typeof a.lang !== "string" || !/^[a-z]{2,3}$/i.test(a.lang)) throw new RuleValidationError("translate needs lang");
        return { type: "translate", lang: a.lang.toLowerCase() };
      default:
        throw new RuleValidationError(`unknown action ${a?.type}`);
    }
  });
}
