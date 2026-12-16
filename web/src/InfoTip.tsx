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
