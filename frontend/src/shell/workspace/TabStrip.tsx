// The workspace's tab strip (WorkspaceHost): Home first — its icon and name,
// no close, never moved — then one tab per page, each its page's icon, its
// label and a ×. Presentational: what activating or closing means for history,
// the URL and the frames is the host's; this only reports gestures.
//
// MORE TABS THAN FIT (owner, 2026-11-29, "scroll + arrows"): the tabs keep
// their width and the strip scrolls sideways — by a ‹ and a › that stand at
// its ends while it overflows, by the mouse wheel (turned up-down, it has only
// sideways to go), by a trackpad's own swipe, and by the keyboard's arrows.
//
// THE + (SPEC §56 WS-44): right after the last tab — and while the strip
// overflows, pinned beside the › at the bar's right end, never scrolled
// away. What it opens is the host's (`plus`: NewTabMenu, the menu of kinds;
// owner, 2026-12-01); the strip only seats it.
//
// THE PAGE TOOLS' SLOT (SPEC §56 WS-51; owner, 2026-12-02): an empty box at the
// bar's right end, after everything else, handed to the host (`onToolsSlot`)
// so the panel's chat can draw its Screenshot / Comment tools into it. Its
// place is reserved at the end — the tabs' scroll area takes what is left, so
// the tools are never pushed out and never cover a tab or the +. The tools'
// words give way before a tab does: they fold to glyphs when the tabs scroll
// or one is squeezed (workspace.css reads the bar's `is-tight`), and come back
// only when the measured room beside them holds the words with some to spare
// (`toolsTight`) — a state of its own, apart from the arrows', so the two
// cannot flip each other.
import { flushSync } from "react-dom";
import { cloneElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, Bot, ChevronLeft, ChevronRight, FileText, Folder, ListTodo, Search, Settings, Store, X } from "lucide-react";
import { CanvasGlyph } from "@apps/canvases/glyph";
import { GIT_ICON } from "@shell/nav-icons";
import { stripOverflow, stripPage, toolsTight, wheelScroll, type TabKind } from "./workspace-lib";

const SVG = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
  className: "ws-tab-icon",
} as const;
const LUCIDE = { size: 14, strokeWidth: 2, "aria-hidden": true, className: "ws-tab-icon" } as const;

// ONE ICON PER KIND OF PAGE, and where the left sidebar has an entry for that
// page it is the sidebar's own drawing (GlobalSidebar HOME_ICON,
// AI_MODELS_ICON, MARKETPLACE_ICON, CANVASES_ICON): a page reads the same in
// the strip as in the list it was opened from.
const KIND_ICON: Record<TabKind, ReactNode> = {
  home: (
    <svg {...SVG} strokeWidth="2">
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 9.5V21h14V9.5" />
      <path d="M10 21v-6h4v6" />
    </svg>
  ),
  models: (
    <svg {...SVG} strokeWidth="1.8">
      <rect x="5" y="5" width="14" height="14" rx="3" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M8.5 5V2.5M12 5V2.5M15.5 5V2.5M8.5 19v2.5M12 19v2.5M15.5 19v2.5M5 8.5H2.5M5 12H2.5M5 15.5H2.5M19 8.5h2.5M19 12h2.5M19 15.5h2.5" />
    </svg>
  ),
  community: <Store {...LUCIDE} strokeWidth={1.9} />,
  canvas: (
    <span className="ws-tab-icon">
      <CanvasGlyph size={14} />
    </span>
  ),
  folder: <Folder {...LUCIDE} />,
  file: <FileText {...LUCIDE} />,
  app: <AppWindow {...LUCIDE} />,
  tasks: <ListTodo {...LUCIDE} />,
  bots: <Bot {...LUCIDE} />,
  settings: <Settings {...LUCIDE} />,
  newtab: <Search {...LUCIDE} />,
  // A Git view (`_mode=git`, WS-25): the rail and the head's Git glyph, at
  // the strip's size.
  git: cloneElement(GIT_ICON, { width: 14, height: 14, className: "ws-tab-icon" }),
  page: <FileText {...LUCIDE} />,
};

// The strip's own side padding (workspace.css `.ws-strip`, 8px a side), which
// it drops beside the arrows and wears again once they go.
const STRIP_GUTTERS = 16;
/** A tab's widest (workspace.css `.ws-strip > .ws-tab` max-width): a name cut
 *  short at that width is cut by the cap, not by a squeeze. */
const TAB_MAX_WIDTH = 220;

export interface StripTab {
  id: string;
  label: string;
  kind: TabKind;
  // The page's OWN icon (an app's), or null: the kind's glyph then.
  icon: string | null;
  active: boolean;
  home: boolean;
  /** Unsent annotation notes the panel chat holds for this tab's page (SPEC
   *  §56 WS-51): drawn as a small count after the tab's name. */
  notes?: number;
}

/** "1 unsent note" / "3 unsent notes", for the tab's accessible name. */
export function notesPhrase(n: number): string {
  return n + " unsent note" + (n === 1 ? "" : "s");
}

// A page icon that fails to load falls back to the kind's glyph rather than a
// broken image; remembered per href so a re-render does not retry it. A new
// tab's page draws its "Switch to tab" rows with it too.
export function TabIcon({ tab }: { tab: Pick<StripTab, "kind" | "icon" | "home"> }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (tab.home || !tab.icon || broken === tab.icon) return <>{KIND_ICON[tab.home ? "home" : tab.kind]}</>;
  const src = tab.icon;
  return <img src={src} alt="" aria-hidden="true" className="ws-tab-icon" onError={() => setBroken(src)} />;
}

export default function TabStrip({
  tabs,
  onSelect,
  onClose,
  plus,
  onToolsSlot,
}: {
  tabs: StripTab[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** The + and what it opens (`.ws-strip-new`), seated after the tabs. */
  plus: ReactNode;
  /** The page tools' empty slot at the bar's right end, as it mounts (and
   *  null as it goes): whoever draws the tools portals them into it. */
  onToolsSlot?: (el: HTMLElement | null) => void;
}) {
  const strip = useRef<HTMLDivElement | null>(null);
  const tools = useRef<HTMLDivElement | null>(null);
  /** The tools' width with their words, last seen unfolded (null: never). */
  const toolsWide = useRef<number | null>(null);
  const onToolsSlotRef = useRef(onToolsSlot);
  onToolsSlotRef.current = onToolsSlot;
  const bindTools = useCallback((el: HTMLDivElement | null) => {
    tools.current = el;
    onToolsSlotRef.current?.(el);
  }, []);
  const tabEls = useRef(new Map<string, HTMLDivElement>()).current;
  const activeId = tabs.find((t) => t.active)?.id ?? null;

  // MORE TABS THAN FIT: the strip scrolls sideways with no bar. Its edges
  // fade where tabs lie beyond them (workspace.css reads the two attributes),
  // and while it overflows at all the two arrows stand at its ends — both,
  // the one with nothing left to show dimmed, so they never jump in and out
  // under the pointer as the strip is walked.
  const [over, setOver] = useState<{ left: boolean; right: boolean } | null>(null);
  /** The page tools show glyphs only (`toolsTight`): its own state, apart
   *  from the arrows', so neither can flip the other. */
  const [tight, setTight] = useState(false);
  /** The same answer, readable by the measure that makes the next one. */
  const tightNow = useRef(false);
  const markEdges = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    el.toggleAttribute("data-more-left", left);
    el.toggleAttribute("data-more-right", right);
    // With the arrows up the strip is narrower than it will be without them.
    let regained = 0;
    const arrows = el.parentElement?.querySelectorAll<HTMLElement>(":scope > .ws-strip-arrow");
    const toolsW = tools.current?.offsetWidth ?? 0;
    if (arrows && arrows.length > 0) {
      for (const a of arrows) {
        const cs = getComputedStyle(a);
        regained += a.offsetWidth + (parseFloat(cs.marginLeft) || 0) + (parseFloat(cs.marginRight) || 0);
      }
      regained -= STRIP_GUTTERS;
    }
    const next = stripOverflow(el.scrollWidth, el.clientWidth, left, right, regained);
    setOver((was) => (was?.left === next?.left && was?.right === next?.right && (was === null) === (next === null) ? was : next));
    // THE TOOLS' WORDS, by the room the bar really has (`toolsTight`).
    const slot = tools.current;
    const before = slot?.previousElementSibling as HTMLElement | null;
    const boxOf = (n: HTMLElement | null | undefined) =>
      n && typeof n.getBoundingClientRect === "function" ? n.getBoundingClientRect() : null;
    const slotBox = boxOf(slot);
    const beforeBox = boxOf(before);
    const gap = slotBox && beforeBox ? slotBox.left - beforeBox.right : 0;
    let squeezed = false;
    for (const tab of tabEls.values()) {
      // Home never shrinks (workspace.css `.ws-tab.is-home`).
      const has = (n: Element, cls: string) => (" " + (n.className || "") + " ").includes(" " + cls + " ");
      if (has(tab, "is-home")) continue;
      const label = Array.from(tab.children ?? []).find((c) => has(c, "ws-tab-label")) as HTMLElement | undefined;
      if (label && label.scrollWidth > label.clientWidth + 1 && tab.offsetWidth < TAB_MAX_WIDTH - 1) {
        squeezed = true;
        break;
      }
    }
    // Their width with words is learned whenever they are seen unfolded.
    if (!tightNow.current && toolsW > 0) toolsWide.current = toolsW;
    tightNow.current = toolsTight(tightNow.current, {
      overflow: el.scrollWidth > el.clientWidth + 1,
      squeezed,
      gap,
      wide: toolsWide.current,
      now: toolsW,
    });
    setTight(tightNow.current);
  }, []);
  // An arrow walks most of a stripful, so the tab at the edge stays in view
  // as the landmark.
  const page = (dir: -1 | 1) => {
    const el = strip.current;
    if (!el) return;
    el.scrollBy({ left: dir * stripPage(el.clientWidth), behavior: "smooth" });
  };
  // THE MOUSE WHEEL: turned up-down over the strip it scrolls it sideways (a
  // trackpad's sideways swipe already does, natively). A native listener:
  // React's is passive, and the turn must not also reach the page.
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const by = wheelScroll(e.deltaX, e.deltaY, e.deltaMode, el.scrollWidth > el.clientWidth + 1);
      if (by === 0) return;
      el.scrollLeft += by;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // THE SHOWN TAB IS ON SCREEN. A tab opened past the strip's edge, or
  // switched to from the sidebar while the strip was scrolled elsewhere, was
  // active and invisible. Layout phase, so it never paints off screen; by
  // hand, not scrollIntoView, which may scroll an ancestor too.
  const reveal = useCallback(
    (id: string) => {
      const el = strip.current;
      const tab = tabEls.get(id);
      if (!el || !tab) return;
      const s = el.getBoundingClientRect();
      const t = tab.getBoundingClientRect();
      // Clear of the edge's fade (workspace.css, 28px), not merely inside.
      if (t.left < s.left) el.scrollLeft -= s.left - t.left + 32;
      else if (t.right > s.right) el.scrollLeft += t.right - s.right + 32;
    },
    [tabEls],
  );
  useLayoutEffect(() => {
    if (activeId) reveal(activeId);
    markEdges();
  }, [activeId, tabs.length, reveal, markEdges]);

  // …and when the STRIP changes width (the right panel dragged wider, the
  // window narrowed): the shown tab could end up past its edge with nothing
  // having been opened or switched.
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  useEffect(() => {
    const el = strip.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (activeRef.current) reveal(activeRef.current);
      // COMMITTED BEFORE THE PAINT: an observer runs after layout and before
      // the frame is drawn, and a state change left to React's own schedule
      // lands a frame later — the tools were seen with their words, the
      // strip's arrows up, for that one frame.
      flushSync(markEdges);
    });
    ro.observe(el);
    // The page tools coming, going or changing their words moves the room the
    // tabs have, and when the strip does not overflow its own box need not.
    if (tools.current) ro.observe(tools.current);
    // …and the bar itself: a wider window or a narrower panel gives room back
    // without either of them changing size.
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [markEdges, reveal]);

  // ONE TAB STOP for the whole strip (the shown tab), and the arrows walk it —
  // the tablist pattern. Twelve tabs were twenty-four stops before (each tab
  // and each ×). Delete closes the focused tab; the × stays a pointer target.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, t: StripTab) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(t.id);
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && !t.home) {
      e.preventDefault();
      onClose(t.id);
      return;
    }
    const i = tabs.findIndex((x) => x.id === t.id);
    const to =
      e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0 || to >= tabs.length || to === i) return;
    e.preventDefault();
    reveal(tabs[to].id);
    tabEls.get(tabs[to].id)?.focus({ preventScroll: true });
    markEdges();
  };

  // The arrows are pointer targets only: the keyboard walks the tabs
  // themselves (above), and each tab it lands on is brought into view.
  const arrow = (dir: -1 | 1, on: boolean) => (
    <button
      type="button"
      className={"ws-strip-arrow" + (dir === -1 ? " is-left" : " is-right")}
      tabIndex={-1}
      disabled={!on}
      aria-label={dir === -1 ? "Scroll tabs left" : "Scroll tabs right"}
      title={dir === -1 ? "Earlier tabs" : "More tabs"}
      onClick={() => page(dir)}
    >
      {dir === -1 ? <ChevronLeft size={15} strokeWidth={2} aria-hidden="true" /> : <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />}
    </button>
  );

  return (
    <div className={"ws-strip-bar" + (over ? " is-over" : "") + (tight ? " is-tight" : "")}>
      {over && arrow(-1, over.left)}
      <div ref={strip} className="ws-strip" role="tablist" aria-label="Pages" onScroll={markEdges}>
      {tabs.map((t) => (
        <div
          key={t.id}
          ref={(el) => {
            if (el) tabEls.set(t.id, el);
            else tabEls.delete(t.id);
          }}
          role="tab"
          aria-selected={t.active}
          tabIndex={t.active ? 0 : -1}
          title={t.notes ? t.label + " — " + notesPhrase(t.notes) : t.label}
          aria-label={t.notes ? t.label + ", " + notesPhrase(t.notes) : undefined}
          className={"ws-tab" + (t.active ? " is-active" : "") + (t.home ? " is-home" : "")}
          onClick={() => onSelect(t.id)}
          onKeyDown={(e) => onKeyDown(e, t)}
        >
          <TabIcon tab={t} />
          <span className="ws-tab-label">{t.label}</span>
          {/* AFTER THE NAME, in flow: on the icon's corner it covered the
              name's first letter. The × keeps its seat on the right. */}
          {t.notes ? (
            <span className="ws-tab-notes" aria-hidden="true">
              {t.notes > 9 ? "9+" : t.notes}
            </span>
          ) : null}
          {!t.home && (
            <button
              type="button"
              className="ws-tab-close"
              tabIndex={-1}
              aria-label={`Close ${t.label}`}
              title="Close tab"
              onClick={(e) => {
                e.stopPropagation();
                onClose(t.id);
              }}
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
      </div>
      {/* Outside the scroller, so it never scrolls away. */}
      {plus}
      {over && arrow(1, over.right)}
      {/* The page tools' seat (the panel chat portals into it), last. */}
      <div ref={bindTools} className="ws-strip-tools" />
    </div>
  );
}
