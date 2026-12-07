// The left-edge conversation rail, after T3 Code's TimelineMinimap: one tick
// per user message on an 8px pitch (neighbours merge when the rail is short),
// a dock-style fisheye around the hovered mark, an in-view highlight that keeps
// a long reply's tick lit, one pointer-indexed button, and hover-revealed
// previous/next chevrons.
//
// `.chat-logwrap` is the scroller, so the rail is a zero-height sticky box at
// its top (the JumpButton's trick) with the strip centred at the port's middle
// (`--rail-mid`). Pure logic lives in `protocol/chat-rail.ts`.
//
// PREVIOUS / NEXT ALWAYS MOVE (Akshil 2026-12-07: "sometimes they get stuck and
// sometimes they don't scroll all the way"). A target is the nearest turn whose
// LANDING is above / below the view (`navTargets`), read at the press — not a
// "current" index cached off the last scroll event, which named the turn BELOW
// the one just jumped to, so Previous jumped to the same turn again. A press
// while a jump is still running steps from that jump's landing, not from the
// half-way offset; and the scroll is the jump pills' 100ms `animateScroll`
// with the landing re-read every frame, not the browser's long smooth glide
// that a picture loading above could throw short.
//
// ↑ / ↓ AFTER A CLICK IN THE CHAT do the same as the chevrons — not in the
// composer, a field, or an open card (they own their arrows).
import { ChevronDown, ChevronUp } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import {
  currentIndex,
  indexFromPointer,
  landing,
  markCount as markCountFor,
  markIndex as markIndexFor,
  navTargets,
  railHeightPx,
  railTicks,
  topPercent,
  turnVisible,
} from "../protocol/chat-rail";
import type { Turn } from "../protocol/controller-api";
import { forwardWheelToLog } from "./chatRailWheel";
import { animateScroll, JUMP_MS } from "./scrollAnim";

function userNodes(port: HTMLElement): HTMLElement[] {
  if (typeof port.querySelectorAll !== "function") return [];
  return Array.from(port.querySelectorAll<HTMLElement>(".chat-log > .turn.user"));
}

/** Content offset of an element's top inside the scroller. */
function topIn(port: HTMLElement, node: HTMLElement): number {
  return node.getBoundingClientRect().top - port.getBoundingClientRect().top + port.scrollTop;
}

/** A press here does not hand ↑ / ↓ to the rail: fields and open cards. */
const OWNS_PRESS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .turn.perm:not(.resolved)';
/** …nor does a key whose target is one of these: the above, the strip (its own
 *  keys move the hover card), and the widgets that read arrows themselves. */
const OWNS_KEYS =
  OWNS_PRESS +
  ', .chat-rail-strip, [role="listbox"], [role="menu"], [role="menubar"], [role="radiogroup"], [role="slider"], [role="tablist"], [role="grid"], [role="tree"], [role="combobox"], [role="toolbar"], [role="spinbutton"], [role="scrollbar"]';

function closestOf(t: EventTarget | null, sel: string): boolean {
  const c = (t as Element | null)?.closest;
  return typeof c === "function" && !!c.call(t, sel);
}

/** Keys the browser scrolls the port with. */
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", " "]);

/** How long a press may step from an unfinished jump's landing. */
const PENDING_MS = JUMP_MS + 400;

export interface ChatRailProps {
  turns: readonly Turn[];
  /** The scroll container (`.chat-logwrap`). */
  port: RefObject<HTMLElement | null>;
  /** Called right before a jump scrolls, so the owner can drop its follow-tail
   *  (otherwise the next resize snaps the log back to the end). */
  onJump?: () => void;
  /** Called when a jump lands (not when the reader cut it short), so the owner
   *  can re-arm its follow-tail if the landing is the end. */
  onLand?: () => void;
}

export const ChatRail = memo(function ChatRail({ turns, port, onJump, onLand }: ChatRailProps) {
  const items = useMemo(() => railTicks(turns), [turns]);
  const n = items.length;
  const [viewportH, setViewportH] = useState(0);
  const [rawCurrent, setCurrent] = useState<number | null>(null);
  const [nav, setNav] = useState<{ prev: number | null; next: number | null }>({ prev: null, next: null });
  const [rawActive, setActive] = useState<number | null>(null);
  const [passThrough, setPassThrough] = useState(false);

  const railRef = useRef<HTMLDivElement | null>(null);
  const tickRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const pressOnStrip = useRef(false);
  /** The running jump's cancel. */
  const jumpAnim = useRef<(() => void) | null>(null);
  /** Where the last jump lands, while it is still on its way. */
  const pending = useRef<{ top: number; at: number } | null>(null);

  const railH = railHeightPx(n, viewportH);
  const marks = markCountFor(n, railH);
  const markOf = useCallback((i: number) => markIndexFor(i, n, marks), [n, marks]);

  const measure = useCallback((el: HTMLElement) => {
    const base = el.getBoundingClientRect().top - el.scrollTop;
    return userNodes(el).map((x) => x.getBoundingClientRect().top - base);
  }, []);

  const refresh = useCallback(() => {
    const el = port.current;
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    const tops = measure(el);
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
    const max = el.scrollHeight - el.clientHeight;
    const cur = currentIndex(tops, el.scrollTop, max);
    const nt = navTargets(tops, el.scrollTop, max);
    setViewportH((p) => (p === el.clientHeight ? p : el.clientHeight));
    setCurrent((p) => (p === cur ? p : cur));
    setNav((p) => (p.prev === nt.prev && p.next === nt.next ? p : nt));
  }, [port, marks, measure]);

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
      if (!el || !node || typeof el.getBoundingClientRect !== "function") return;
      // ONE JUMP AT A TIME: this one takes over from wherever the last got to.
      jumpAnim.current?.();
      onJump?.();
      // A turn removed mid-way (a fork, an edit) keeps the landing it last had:
      // `animateScroll` eases from its start offset, so returning the live
      // offset would pull the view back toward where the jump began.
      let last = landing(topIn(el, node), el.scrollHeight - el.clientHeight);
      const dest = () => {
        if (node.isConnected !== false) last = landing(topIn(el, node), el.scrollHeight - el.clientHeight);
        return last;
      };
      pending.current = { top: last, at: Date.now() };
      jumpAnim.current = animateScroll(el, dest, (landed) => {
        jumpAnim.current = null;
        if (!landed) return;
        pending.current = null;
        onLand?.();
      });
    },
    [port, onJump, onLand],
  );

  /** Previous (-1) / next (+1) turn, from the view — or from the landing of a
   *  jump still on its way, so quick presses (a held arrow key) keep stepping. */
  const step = useCallback(
    (dir: -1 | 1) => {
      const el = port.current;
      if (!el || typeof el.getBoundingClientRect !== "function") return;
      const p = pending.current;
      const pos = p && Date.now() - p.at < PENDING_MS ? p.top : el.scrollTop;
      const t = navTargets(measure(el), pos, el.scrollHeight - el.clientHeight);
      jump(dir < 0 ? t.prev : t.next);
    },
    [port, measure, jump],
  );
  const stepRef = useRef<((dir: -1 | 1) => void) | null>(null);
  stepRef.current = n < 2 ? null : step;

  useEffect(() => () => jumpAnim.current?.(), []);

  // The reader's own wheel / touch / press ends a pending jump (other keys: the
  // key listener below); a press on the rail does not (a quick second click on
  // a chevron steps on from the first).
  useEffect(() => {
    const el = port.current;
    if (!el || typeof el.addEventListener !== "function") return;
    const forget = (e: Event) => {
      if (e.type === "pointerdown" && closestOf(e.target, ".chat-rail")) return;
      pending.current = null;
    };
    for (const t of ["wheel", "touchstart", "pointerdown"]) el.addEventListener(t, forget, { capture: true, passive: true });
    return () => {
      for (const t of ["wheel", "touchstart", "pointerdown"]) el.removeEventListener(t, forget, { capture: true });
    };
  }, [port]);

  // ↑ / ↓ after a click in the chat. A click on the log's text focuses nothing,
  // so the keys land on <body>: they count when the last press was in the port
  // and not on a field or an open card. A key on something focused inside the
  // port counts unless that thing reads arrows itself. Bubble phase, so a
  // handler that already took the key (preventDefault) wins.
  useEffect(() => {
    const el = port.current;
    const doc = el?.ownerDocument;
    if (!el || !doc || typeof doc.addEventListener !== "function") return;
    let pressedIn = false;
    const onPress = (e: Event) => {
      const t = e.target as Node | null;
      pressedIn = !!t && typeof el.contains === "function" && el.contains(t) && !closestOf(t, OWNS_PRESS);
    };
    // Focus going into a frame (a preview card's iframe) is a press we never see.
    const onBlur = () => {
      pressedIn = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") {
        // Any other key may scroll the port itself (PageUp, End): a pending
        // jump's landing is no longer where the view is going. A key on <body>
        // never reaches the port, where `animateScroll` listens to cancel, so
        // a scroll key stops a running jump here, or its frames would fight
        // the native scroll (and its landing re-arm the follow).
        pending.current = null;
        if (SCROLL_KEYS.has(e.key)) jumpAnim.current?.();
        return;
      }
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing) return;
      const go = stepRef.current;
      if (!go) return;
      const t = e.target as Node | null;
      const onBody = !t || t === doc.body || t === doc.documentElement;
      if (onBody ? !pressedIn : !el.contains(t) || closestOf(t, OWNS_KEYS)) return;
      // A modal over the chat (the launcher, a dialog) owns the keyboard even
      // when focus was left on <body>.
      const modal = typeof doc.querySelector === "function" ? doc.querySelector('[aria-modal="true"], dialog[open]') : null;
      if (modal && !modal.contains(el)) return;
      e.preventDefault();
      go(e.key === "ArrowUp" ? -1 : 1);
    };
    const win = doc.defaultView;
    doc.addEventListener("pointerdown", onPress, true);
    doc.addEventListener("keydown", onKey);
    win?.addEventListener("blur", onBlur);
    return () => {
      win?.removeEventListener("blur", onBlur);
      doc.removeEventListener("pointerdown", onPress, true);
      doc.removeEventListener("keydown", onKey);
    };
  }, [port]);

  const pointerIndex = (y: number): number | null => {
    const r = railRef.current?.getBoundingClientRect();
    return r ? indexFromPointer({ n, railTop: r.top, railH: r.height, y }) : null;
  };

  if (n < 2) return null;

  // A fork or edit can shrink the list under a stale index: clamp both.
  const current = rawCurrent == null ? null : Math.min(rawCurrent, n - 1);
  const active = rawActive == null ? null : Math.min(rawActive, n - 1);
  const hot = active == null ? null : markOf(active);
  const canPrev = nav.prev != null;
  const canNext = nav.next != null && nav.next < n;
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

  const chevron = (dir: "prev" | "next", enabled: boolean) => (
    <div className={"chat-rail-nav is-" + dir}>
      <button
        type="button"
        className="chat-rail-navbtn"
        disabled={!enabled}
        aria-label={dir === "prev" ? "Previous turn" : "Next turn"}
        data-hint={dir === "prev" ? "Previous turn" : "Next turn"}
        onClick={() => step(dir === "prev" ? -1 : 1)}
      >
        {dir === "prev" ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );

  return (
    <div className="chat-rail-anchor" style={{ ["--rail-mid" as string]: viewportH / 2 + "px" }}>
      <div className="chat-rail" ref={railRef} style={{ height: railH + "px" }}>
        {chevron("prev", canPrev)}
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
        {chevron("next", canNext)}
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
