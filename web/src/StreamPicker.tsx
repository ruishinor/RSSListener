import { useEffect, useState, type ChangeEvent } from "react";
import { api, type Rule, type Subscription } from "./api";

interface Choices {
  folders: string[];
  subs: Subscription[];
  tags: Array<{ name: string }>;
  rules: Rule[];
}

let cache: Promise<Choices> | null = null;
function loadChoices(): Promise<Choices> {
  cache ??= Promise.all([api<string[]>("/api/folders"), api<Subscription[]>("/api/subscriptions"), api<Array<{ name: string }>>("/api/tags"), api<Rule[]>("/api/rules")])
    .then(([folders, subs, tags, rules]) => ({ folders, subs, tags, rules }))
    .finally(() => setTimeout(() => (cache = null), 30_000));
  return cache;
}

/** A plain-language picker for "which articles": everything, a folder, a subscription, a tag or an alert. */
export function StreamPicker({ name, value, onChange, defaultValue = "all", allLabel = "All articles" }: { name?: string; value?: string; onChange?: (v: string) => void; defaultValue?: string; allLabel?: string }) {
  const [c, setC] = useState<Choices | null>(null);
  useEffect(() => {
    loadChoices().then(setC, () => setC({ folders: [], subs: [], tags: [], rules: [] }));
  }, []);
  const controlled = value !== undefined ? { value, onChange: (e: ChangeEvent<HTMLSelectElement>) => onChange?.(e.target.value) } : { defaultValue, onChange: (e: ChangeEvent<HTMLSelectElement>) => onChange?.(e.target.value) };
  return (
    <select name={name} {...controlled} key={c ? "ready" : "loading"}>
      <option value="all">{allLabel}</option>
      <option value="unread">Unread</option>
      <option value="starred">Starred</option>
      {!!c?.folders.length && (
        <optgroup label="Folders">
          {c.folders.map((f) => (
            <option key={f} value={`folder:${f}`}>
              {f}
            </option>
          ))}
        </optgroup>
      )}
      {!!c?.tags.length && (
        <optgroup label="Tags">
          {c.tags.map((t) => (
            <option key={t.name} value={`tag:${t.name}`}>
              #{t.name}
            </option>
          ))}
        </optgroup>
      )}
      {!!c?.rules.length && (
        <optgroup label="Rules and alerts">
          {c.rules.map((r) => (
            <option key={r.id} value={`rule:${r.id}`}>
              {r.name}
            </option>
          ))}
        </optgroup>
      )}
      {!!c?.subs.length && (
        <optgroup label="Subscriptions">
          {c.subs.map((s) => (
            <option key={s.id} value={`feed:${s.sourceId}`}>
              {s.title}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}
