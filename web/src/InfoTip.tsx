import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * A small "(i)" button that shows a short explanation on hover, keyboard focus or tap.
 * Escape or a tap elsewhere closes it. Use it instead of long help paragraphs.
 */
export function InfoTip({ children, label = "More information" }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [shift, setShift] = useState(0);
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setPinned(false);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) {
        setOpen(false);
        setPinned(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  // Keep the bubble inside the window.
  useLayoutEffect(() => {
    if (!open || !bubble.current) return setShift(0);
    const r = bubble.current.getBoundingClientRect();
    const pad = 8;
    if (r.right > window.innerWidth - pad) setShift(window.innerWidth - pad - r.right);
    else if (r.left < pad) setShift(pad - r.left);
  }, [open]);

  return (
    <span
      className="infotip"
      ref={wrap}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => !pinned && setOpen(false)}
    >
      <button
        type="button"
        className="infotip-btn"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => !pinned && setOpen(false)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const next = !pinned;
          setPinned(next);
          setOpen(next);
        }}
      >
        i
      </button>
      {open && (
        <span role="tooltip" id={id} className="infotip-bubble" ref={bubble} style={shift ? { transform: `translateX(${shift}px)` } : undefined}>
          {children}
        </span>
      )}
    </span>
  );
}

/** A label text with an info tip after it. */
export function Hint({ text, children }: { text: ReactNode; children: ReactNode }) {
  return (
    <span className="hint">
      {text}
      <InfoTip>{children}</InfoTip>
    </span>
  );
}

/** Short, plain-English help for the search language, shared by the search box and rule editor. */
export function SearchHelp() {
  return (
    <InfoTip label="How to search">
      <p>
        <code>climate tax</code> finds articles with both words.
      </p>
      <p>
        <code>"climate tax"</code> finds the exact phrase.
      </p>
      <p>
        <code>climate OR weather</code> finds either word. <code>-sports</code> leaves out articles with that word.
      </p>
      <p>
        <code>title:apple</code> looks only in titles. <code>site:bbc.com</code>, <code>folder:Tech</code>, <code>tag:work</code> and <code>is:unread</code> narrow the results.
      </p>
      <p>
        <code>newer:7d</code> means the last 7 days. <code>clim*</code> matches words that start with “clim”.
      </p>
    </InfoTip>
  );
}
