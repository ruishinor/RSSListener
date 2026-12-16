import { Fragment, useMemo, useState, type ReactNode } from "react";
import { FAQ } from "./faq";

const SHORTCUTS: Array<[string, string]> = [
  ["j / k", "Next / previous article"],
  ["o, Enter", "Open the article"],
  ["m", "Mark as read or unread"],
  ["s", "Star or unstar"],
  ["v", "Open the original website"],
  ["f", "Get the full text"],
  ["i", "Summarize"],
  ["r", "Refresh"],
  ["/", "Search"],
  ["a", "Add"],
  ["Shift+A", "Mark all as read"],
  ["?", "Help (this page)"],
  ["Esc", "Close"],
];

/** **bold** and `code` inside a line of FAQ text. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : part.startsWith("`") && part.endsWith("`") && part.length > 1 ? <code key={i}>{part.slice(1, -1)}</code> : <Fragment key={i}>{part}</Fragment>,
  );
}

/** Paragraphs and "- " lists. */
export function FaqText({ text }: { text: string }) {
  return (
    <>
      {text
        .trim()
        .split(/\n\s*\n/)
        .map((block, i) => {
          const lines = block.split("\n");
          const list = lines.filter((l) => l.startsWith("- "));
          const intro = lines.filter((l) => !l.startsWith("- ")).join(" ");
          return (
            <Fragment key={i}>
              {intro && <p>{inline(intro)}</p>}
              {list.length > 0 && (
                <ul>
                  {list.map((l, j) => (
                    <li key={j}>{inline(l.slice(2))}</li>
                  ))}
                </ul>
              )}
            </Fragment>
          );
        })}
    </>
  );
}

export function HelpView({ isAdmin }: { isAdmin: boolean }) {
  const [q, setQ] = useState("");
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const sections = useMemo(
    () =>
      FAQ.filter((s) => !s.serverOwners || isAdmin)
        .map((s) => ({ ...s, entries: s.entries.filter((e) => words.every((w) => `${e.q} ${e.a}`.toLowerCase().includes(w))) }))
        .filter((s) => s.entries.length),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q, isAdmin],
  );
  return (
    <section className="page help">
      <div className="page-header">
        <h2>Help &amp; FAQ</h2>
        <input className="filter" type="search" placeholder="Search the questions…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the questions" />
      </div>
      {!q && (
        <nav className="help-toc" aria-label="Topics">
          {sections.map((s) => (
            <a key={s.id} href={`#faq-${s.id}`}>
              {s.title}
            </a>
          ))}
          <a href="#faq-keys">Keyboard shortcuts</a>
        </nav>
      )}
      {sections.map((s) => (
        <section key={s.id} id={`faq-${s.id}`} className="faq-section">
          <h3>{s.title}</h3>
          {s.entries.map((e) => (
            <details key={e.q} className="faq" open={words.length > 0}>
              <summary>{e.q}</summary>
              <div className="faq-answer">
                <FaqText text={e.a} />
              </div>
            </details>
          ))}
        </section>
      ))}
      {q && !sections.length && <div className="empty">No questions match. Try other words.</div>}
      {!q && (
        <section id="faq-keys" className="faq-section">
          <h3>Keyboard shortcuts</h3>
          <table className="kbd-table">
            <tbody>
              {SHORTCUTS.map(([k, v]) => (
                <tr key={k}>
                  <td>
                    <kbd>{k}</kbd>
                  </td>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </section>
  );
}
