import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { LoopNode } from "../consts";
import { motionOn } from "../lib/motion";

export type NavKey = "ArrowRight" | "ArrowLeft" | "Home" | "End";

export function nextIndex(current: number, key: NavKey, len: number): number {
  switch (key) {
    case "ArrowRight":
      return (current + 1) % len;
    case "ArrowLeft":
      return (current - 1 + len) % len;
    case "Home":
      return 0;
    case "End":
      return len - 1;
  }
}

function isNavKey(k: string): k is NavKey {
  return k === "ArrowRight" || k === "ArrowLeft" || k === "Home" || k === "End";
}

const STEP_MS = 4200;

export function Loop({ nodes }: { nodes: LoopNode[] }) {
  const [active, setActive] = useState(0);
  // Walks the loop by itself until the reader takes over.
  const [auto, setAuto] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const taken = useRef(false);
  const panelId = useId();

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let seen = false;
    const sync = () => setAuto(seen && !taken.current && motionOn());
    const io = new IntersectionObserver(
      ([e]) => {
        seen = e?.isIntersecting ?? false;
        sync();
      },
      { threshold: 0.4 },
    );
    io.observe(el);
    document.addEventListener("vir:motion", sync);
    return () => {
      io.disconnect();
      document.removeEventListener("vir:motion", sync);
    };
  }, []);

  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(() => {
      if (!document.hidden) setActive((n) => (n + 1) % nodes.length);
    }, STEP_MS);
    return () => clearInterval(timer);
  }, [auto, nodes.length]);

  const take = (i: number) => {
    taken.current = true;
    setAuto(false);
    setActive(i);
  };

  const onKey = (e: JSX.TargetedKeyboardEvent<HTMLButtonElement>, i: number) => {
    if (!isNavKey(e.key)) return;
    e.preventDefault();
    const n = nextIndex(i, e.key, nodes.length);
    take(n);
    refs.current[n]?.focus();
  };

  const shown = nodes[active] ?? nodes[0];
  if (!shown) return null;

  return (
    <div className="loop" ref={rootRef} data-auto={auto || undefined} style={{ "--step": `${STEP_MS}ms` }}>
      <div role="tablist" aria-label="The vir loop" className="loop-track">
        {nodes.map((n, i) => (
          <button
            key={n.id}
            type="button"
            role="tab"
            id={`${panelId}-${n.id}`}
            aria-selected={i === active}
            aria-controls={panelId}
            tabIndex={i === active ? 0 : -1}
            ref={(el) => {
              refs.current[i] = el;
            }}
            className="loop-stop"
            onClick={() => take(i)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="loop-mark" aria-hidden="true" />
            <span className="loop-label">{n.label}</span>
          </button>
        ))}
        <svg className="loop-back" viewBox="0 0 1000 60" preserveAspectRatio="none" aria-hidden="true">
          <path d="M900 0 V26 Q900 46 880 46 H120 Q100 46 100 26 V4" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${shown.id}`} className="loop-panel">
        <div key={shown.id} className="loop-say">
          <p>{shown.blurb}</p>
          {shown.command && <code>$ {shown.command}</code>}
        </div>
      </div>
    </div>
  );
}
