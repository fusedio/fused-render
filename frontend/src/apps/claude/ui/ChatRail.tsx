// The left-edge breadcrumb rail: one short tick per user message, the exchange
// in view drawn longer and darker; hover for a card, click to jump there.
//
// `.chat-logwrap` is the scroller, so the rail is a zero-height sticky box at
// its top (the JumpButton's trick) with the tick column positioned inside it
// at the port's vertical middle. Pure logic lives in `protocol/chat-rail.ts`.
import { memo, useCallback, useEffect, useMemo, useState, type RefObject } from "react";

import { activeTick, railTicks } from "../protocol/chat-rail";
import type { Turn } from "../protocol/controller-api";

const TICK_PX = 2;
const MAX_GAP = 6;
/** The column may use this share of the port's height before the gap shrinks. */
const COLUMN_SHARE = 0.6;

function userNodes(port: HTMLElement): HTMLElement[] {
  return Array.from(port.querySelectorAll<HTMLElement>(".chat-log > .turn.user"));
}

function reducedMotion(): boolean {
  try {
    return !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export interface ChatRailProps {
  turns: readonly Turn[];
  /** The scroll container (`.chat-logwrap`). */
  port: RefObject<HTMLElement | null>;
}

export const ChatRail = memo(function ChatRail({ turns, port }: ChatRailProps) {
  const ticks = useMemo(() => railTicks(turns), [turns]);
  const n = ticks.length;
  const [active, setActive] = useState(0);
  const [geo, setGeo] = useState({ mid: 0, gap: MAX_GAP });

  const measure = useCallback(() => {
    const el = port.current;
    if (!el) return;
    const h = el.clientHeight;
    const nodes = userNodes(el);
    const base = el.getBoundingClientRect().top - el.scrollTop;
    const tops = nodes.map((x) => x.getBoundingClientRect().top - base);
    const a = activeTick(tops, el.scrollTop, h);
    const gap = n > 1 ? Math.max(0, Math.min(MAX_GAP, Math.floor((h * COLUMN_SHARE - n * TICK_PX) / (n - 1)))) : MAX_GAP;
    setActive((p) => (p === a ? p : a));
    setGeo((p) => (p.mid === h / 2 && p.gap === gap ? p : { mid: h / 2, gap }));
  }, [port, n]);

  useEffect(() => {
    const el = port.current;
    if (!el) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onScroll);
      ro.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [port, measure, turns]);

  const jump = (i: number) => {
    const el = port.current && userNodes(port.current)[i];
    if (!el) return;
    try {
      el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    } catch {
      el.scrollIntoView();
    }
  };

  if (n < 2) return null;
  return (
    <div className="chat-rail-anchor" style={{ ["--rail-mid" as string]: geo.mid + "px", ["--rail-gap" as string]: geo.gap + "px" }}>
      <nav className="chat-rail" aria-label="Conversation outline">
        {ticks.map((t, i) => (
          <div className="chat-rail-item" key={t.key}>
            <button
              type="button"
              className={"chat-rail-tick" + (i === active ? " is-active" : "")}
              aria-label={"Jump to: " + t.title.slice(0, 60)}
              aria-current={i === active ? "true" : undefined}
              onClick={() => jump(i)}
            />
            <div className="chat-rail-card" role="presentation">
              <div className="chat-rail-card-title">{t.title}</div>
              {t.snippet ? <div className="chat-rail-card-snippet">{t.snippet.slice(0, 280)}</div> : null}
            </div>
          </div>
        ))}
      </nav>
    </div>
  );
});
