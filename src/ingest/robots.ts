/**
 * robots.txt support (RFC 9309) used for web-page scraping and full-text extraction.
 * Feed polling is not gated by robots.txt (feeds are published for machine consumption),
 * matching common feed-reader practice.
 */

interface Group {
  agents: string[];
  rules: Array<{ allow: boolean; pattern: string }>;
}

export function parseRobots(body: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === "allow" || field === "disallow") && current) {
      lastWasAgent = false;
      if (field === "disallow" && value === "") continue; // empty disallow = allow all
      current.rules.push({ allow: field === "allow", pattern: value });
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function patternToRegex(p: string): RegExp {
  const anchored = p.endsWith("$");
  const body = (anchored ? p.slice(0, -1) : p)
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

/** Returns true when `path` (incl. query) may be fetched by `userAgent`. Longest match wins; ties → allow. */
export function isAllowed(groups: Group[], userAgent: string, path: string): boolean {
  const ua = userAgent.toLowerCase();
  const token = ua.split(/[/\s]/)[0];
  let group = groups.find((g) => g.agents.some((a) => a !== "*" && (token.includes(a) || a.includes(token))));
  group ??= groups.find((g) => g.agents.includes("*"));
  if (!group) return true;
  let best: { allow: boolean; len: number } | null = null;
  for (const r of group.rules) {
    if (patternToRegex(r.pattern).test(path)) {
      const len = r.pattern.length;
      if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
    }
  }
  return best ? best.allow : true;
}
