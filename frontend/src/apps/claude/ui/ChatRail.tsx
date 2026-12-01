// The left-edge conversation rail, after T3 Code's TimelineMinimap: one tick
// per user message on an 8px pitch (neighbours merge when the rail is short),
// a dock-style fisheye around the hovered mark, an in-view highlight that keeps
// a long reply's tick lit, one pointer-indexed button, and hover-revealed
// previous/next chevrons.
//
// `.chat-logwrap` is the scroller, so the rail is a zero-height sticky box at
// its top (the JumpButton's trick) with the strip centred at the port's middle
// (`--rail-mid`). Pure logic lives in `protocol/chat-rail.ts`.
import { ChevronDown, ChevronUp } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import {
  atEnd as isAtEnd,
  currentIndex,
  indexFromPointer,
  markCount as markCountFor,
  markIndex as markIndexFor,
  railHeightPx,
  railTicks,
  TARGET_OFFSET,
  topPercent,
  turnVisible,
} from "../protocol/chat-rail";
import type { Turn } from "../protocol/controller-api";
import { forwardWheelToLog } from "./chatRailWheel";

function userNodes(port: HTMLElement): HTMLElement[] {
  if (typeof port.querySelectorAll !== "function") return [];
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
  /** Called right before a jump scrolls, so the owner can drop its follow-tail
   *  (otherwise the next resize snaps the log back to the end). */
  onJump?: () => void;
}

export const ChatRail = memo(function ChatRail({ turns, port, onJump }: ChatRailProps) {
  const items = useMemo(() => railTicks(turns), [turns]);
  const n = items.length;
  const [viewportH, setViewportH] = useState(0);
  const [rawCurrent, setCurrent] = useState<number | null>(null);
  const [end, setEnd] = useState(false);
  const [rawActive, setActive] = useState<number | null>(null);
  const [passThrough, setPassThrough] = useState(false);

  const railRef = useRef<HTMLDivElement | null>(null);
  const tickRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const pressOnStrip = useRef(false);

  const railH = railHeightPx(n, viewportH);
  const marks = markCountFor(n, railH);
  const markOf = useCallback((i: number) => markIndexFor(i, n, marks), [n, marks]);

  const refresh = useCallback(() => {
    const el = port.current;
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    const base = el.getBoundingClientRect().top - el.scrollTop;
    const tops = userNodes(el).map((x) => x.getBoundingClientRect().top - base);
    const visStart = el.scrollTop;
    const visEnd = el.scrollTop + el.clientHeight;
    const lit = new Set<number>();
    for (let i = 0; i < tops.length; i++) {
      if (turnVisible(tops[i]!, tops[i + 1], visStart, visEnd)) lit.add(markIndexFor(i, tops.length, marks));
    }
    tickRefs.current.forEach((t, m) => {
      if (!t || !t.dataset) return;
      const v = lit.has(m) ? "true" : "false";
      if (t.dataset.inView !== v) t.dataset.inView = v;
    });
    const cur = currentIndex(tops, el.scrollTop, el.clientHeight);
    const e = isAtEnd(el.scrollHeight, el.scrollTop, el.clientHeight);
    setViewportH((p) => (p === el.clientHeight ? p : el.clientHeight));
    setCurrent((p) => (p === cur ? p : cur));
    setEnd((p) => (p === e ? p : e));
  }, [port, marks]);

  useEffect(() => {
    const el = port.current;
    if (!el) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        refresh();
      });
    };
    refresh();
    const canListen = typeof el.addEventListener === "function";
    if (canListen) el.addEventListener("scroll", schedule, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      if (el instanceof Element) ro.observe(el);
      const log = typeof el.querySelector === "function" ? el.querySelector(".chat-log") : null;
      if (log) ro.observe(log);
    }
    return () => {
      if (canListen) el.removeEventListener("scroll", schedule);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [port, refresh, turns]);

  // Wheel over the rail scrolls the log (non-passive, so it can preventDefault).
  useEffect(() => {
    const rail = railRef.current;
    const el = port.current;
    if (!rail || !el || typeof rail.addEventListener !== "function") return;
    const onWheel = (e: WheelEvent) => forwardWheelToLog(e, el);
    rail.addEventListener("wheel", onWheel, { passive: false });
    return () => rail.removeEventListener("wheel", onWheel);
  }, [port, n < 2]);

  // A drag that started outside the strip passes through it until released.
  useEffect(() => {
    const release = (e: MouseEvent) => {
      if (e.buttons !== 0) return;
      pressOnStrip.current = false;
      setPassThrough(false);
    };
    window.addEventListener("mouseup", release);
    return () => window.removeEventListener("mouseup", release);
  }, []);

  const jump = useCallback(
    (i: number | null) => {
      const el = port.current;
      const node = i == null || !el ? null : userNodes(el)[i];
      if (!el || !node || typeof el.scrollTo !== "function" || typeof el.getBoundingClientRect !== "function") return;
      onJump?.();
      const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - TARGET_OFFSET;
      el.scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? "auto" : "smooth" });
    },
    [port, onJump],
  );

  const pointerIndex = (y: number): number | null => {
    const r = railRef.current?.getBoundingClientRect();
    return r ? indexFromPointer({ n, railTop: r.top, railH: r.height, y }) : null;
  };

  if (n < 2) return null;

  // A fork or edit can shrink the list under a stale index: clamp both.
  const current = rawCurrent == null ? null : Math.min(rawCurrent, n - 1);
  const active = rawActive == null ? null : Math.min(rawActive, n - 1);
  const hot = active == null ? null : markOf(active);
  const prev = current != null && current > 0 ? current - 1 : null;
  const next = current != null && !end && current + 1 < n ? current + 1 : null;
  const shown = active == null ? null : items[active]!;
  const label = items[active ?? current ?? 0]!.title;

  const onMove = (e: React.MouseEvent) => {
    if (e.buttons !== 0 && !pressOnStrip.current) {
      setPassThrough(true);
      return;
    }
    setActive(pointerIndex(e.clientY));
  };
  const onKey = (e: React.KeyboardEvent) => {
    const at = active ?? current ?? 0;
    let to: number | null = null;
    if (e.key === "ArrowDown") to = Math.min(n - 1, at + 1);
    else if (e.key === "ArrowUp") to = Math.max(0, at - 1);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = n - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      jump(at);
      return;
    }
    if (to == null) return;
    e.preventDefault();
    setActive(to);
  };

  const chevron = (dir: "prev" | "next", target: number | null) => (
    <div className={"chat-rail-nav is-" + dir}>
      <button
        type="button"
        className="chat-rail-navbtn"
        disabled={target == null}
        aria-label={dir === "prev" ? "Previous turn" : "Next turn"}
        data-hint={dir === "prev" ? "Previous turn" : "Next turn"}
        onClick={() => jump(target)}
      >
        {dir === "prev" ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );

  return (
    <div className="chat-rail-anchor" style={{ ["--rail-mid" as string]: viewportH / 2 + "px" }}>
      <div className="chat-rail" ref={railRef} style={{ height: railH + "px" }}>
        {chevron("prev", prev)}
        <button
          type="button"
          className={"chat-rail-strip" + (passThrough ? " is-passthrough" : "")}
          aria-label={"Jump to message: " + label}
          onMouseDown={(e) => {
            e.preventDefault();
            pressOnStrip.current = true;
          }}
          onMouseEnter={onMove}
          onMouseMove={onMove}
          onMouseLeave={() => setActive(null)}
          onFocus={() => setActive((p) => p ?? current ?? 0)}
          onBlur={() => setActive(null)}
          onKeyDown={onKey}
          onClick={(e) => {
            // A keyboard activation (detail 0) is handled in onKey.
            if (e.detail === 0) return;
            const i = pointerIndex(e.clientY);
            if (i != null) jump(i);
            (e.currentTarget as HTMLElement).blur();
          }}
        >
          {Array.from({ length: marks }, (_, m) => {
            const d = hot == null ? 3 : Math.min(3, Math.abs(m - hot));
            return (
              <span
                key={m}
                ref={(t) => {
                  tickRefs.current[m] = t;
                }}
                className="chat-rail-tick"
                aria-hidden="true"
                data-dist={d}
                data-in-view="false"
                style={{ top: topPercent(m, marks) + "%" }}
              />
            );
          })}
        </button>
        {chevron("next", next)}
        {shown ? (
          <div className="chat-rail-card" style={{ top: topPercent(active!, n) + "%" }}>
            <div className="chat-rail-card-title">{shown.title}</div>
            {shown.snippet ? <div className="chat-rail-card-snippet">{shown.snippet.slice(0, 280)}</div> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});
