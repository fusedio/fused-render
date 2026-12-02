// The workspace's tab strip (WorkspaceHost): Home first — its icon and name,
// no close, never moved — then one tab per page, each its page's icon, its
// label and a ×. Presentational: what activating or closing means for history,
// the URL and the frames is the host's; this only reports gestures.
//
// MORE TABS THAN FIT (owner, 2026-11-29, "scroll + arrows"): the tabs keep
// their width and the strip scrolls sideways — by a ‹ and a › that float over
// its ends while the pointer is on the bar (owner, 2026-12-02: "overlay on
// hover"; they take no room), by the mouse wheel (turned up-down, it has only
// sideways to go), by a trackpad's own swipe, and by the keyboard's arrows.
//
// HOW WIDE A TAB IS (owner, 2026-12-02, Chrome's strip as the reference): while
// every unpinned tab fits at EQUAL_W they are all that wide ("all equal until
// no more space"); past that each fits its name (workspace.css, up to its
// cap) and the strip scrolls. A PINNED tab is its icon alone, always.
//
// RIGHT-CLICK A TAB: Pin / Unpin (Chrome's menu, those two items only). What
// pinning means — the left group, no ×, opens go to a new tab — is the host's.
//
// THE + (SPEC §56 WS-44): right after the last tab — and while the strip
// overflows, pinned beside the › at the bar's right end, never scrolled
// away. What it opens is the host's (`plus`: NewTabMenu, the menu of kinds;
// owner, 2026-12-01); the strip only seats it.
import { cloneElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { AppWindow, Bot, ChevronLeft, ChevronRight, FileText, Folder, ListTodo, Search, Settings, Store, X } from "lucide-react";
import { CanvasGlyph } from "@apps/canvases/glyph";
import { GIT_ICON } from "@shell/nav-icons";
import { stripPage, stripWidthMode, wheelScroll, type TabKind } from "./workspace-lib";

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

// The strip's own side padding (workspace.css `.ws-strip`: 8px on the left,
// none on the right — the + sits right after the last tab) and the gap
// between tabs.
const STRIP_GUTTERS = 8;
const TAB_GAP = 2;

export interface StripTab {
  id: string;
  label: string;
  kind: TabKind;
  // The page's OWN icon (an app's), or null: the kind's glyph then.
  icon: string | null;
  active: boolean;
  /** The page is Home (its house icon). */
  home: boolean;
  /** Pinned: the left group, its icon alone, no ×. */
  pinned: boolean;
  /** A × is drawn: unpinned, and not the last tab. */
  closable: boolean;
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
  onPin,
  plus,
}: {
  tabs: StripTab[];
  onSelect: (id: string) => void;
  /** A × press, or Delete on the focused tab: the host decides (a pinned tab
   *  asks twice, the last tab never closes). */
  onClose: (id: string) => void;
  /** The tab's menu: pin (true) or unpin (false). */
  onPin: (id: string, pinned: boolean) => void;
  /** The + and what it opens (`.ws-strip-new`), seated after the tabs. */
  plus: ReactNode;
}) {
  const strip = useRef<HTMLDivElement | null>(null);
  const bar = useRef<HTMLDivElement | null>(null);
  const tabEls = useRef(new Map<string, HTMLDivElement>()).current;
  const activeId = tabs.find((t) => t.active)?.id ?? null;

  // MORE TABS THAN FIT: the strip scrolls sideways with no bar. Its edges
  // fade where tabs lie beyond them (workspace.css reads the two attributes),
  // and while it overflows the two arrows float over its ends, shown while
  // the pointer is on the bar — the one with nothing left to show hidden.
  const [over, setOver] = useState<{ left: boolean; right: boolean } | null>(null);
  const markEdges = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    el.toggleAttribute("data-more-left", left);
    el.toggleAttribute("data-more-right", right);
    const next = el.scrollWidth > el.clientWidth + 1 ? { left, right } : null;
    setOver((was) => (was?.left === next?.left && was?.right === next?.right && (was === null) === (next === null) ? was : next));
  }, []);

  // EQUAL OR FITTED (header): measured off the bar, never the tabs' own
  // widths, so the verdict cannot flip itself.
  const [mode, setMode] = useState<"equal" | "fit">("equal");
  const unpinned = tabs.filter((t) => !t.pinned).length;
  const pinnedN = tabs.length - unpinned;
  const measureMode = useCallback(() => {
    const b = bar.current;
    const el = strip.current;
    if (!b || !el) return;
    let room = b.clientWidth - STRIP_GUTTERS;
    for (const c of Array.from(b.children)) {
      if (c === el.parentElement) continue;
      const cs = getComputedStyle(c);
      if (cs.position === "absolute" || cs.position === "fixed") continue;
      room -= (c as HTMLElement).offsetWidth + (parseFloat(cs.marginLeft) || 0) + (parseFloat(cs.marginRight) || 0);
    }
    let pinnedW = 0;
    for (const t of el.querySelectorAll<HTMLElement>(":scope > .ws-tab.is-pinned")) pinnedW += t.offsetWidth;
    const next = stripWidthMode(room, pinnedW, unpinned, pinnedN + unpinned, TAB_GAP);
    setMode((was) => (was === next ? was : next));
  }, [unpinned, pinnedN]);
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
    measureMode();
  }, [measureMode]);
  useLayoutEffect(() => {
    if (activeId) reveal(activeId);
    markEdges();
  }, [activeId, tabs.length, mode, reveal, markEdges]);

  // …and when the STRIP changes width (the right panel dragged wider, the
  // window narrowed): the shown tab could end up past its edge with nothing
  // having been opened or switched.
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  useEffect(() => {
    const el = strip.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      measureMode();
      if (activeRef.current) reveal(activeRef.current);
      markEdges();
    });
    ro.observe(el);
    if (bar.current) ro.observe(bar.current);
    return () => ro.disconnect();
  }, [markEdges, reveal, measureMode]);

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
    if (e.key === "Delete" || e.key === "Backspace") {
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

  // THE TAB'S MENU (right-click): Pin or Unpin, at the pointer.
  const [menu, setMenu] = useState<{ id: string; pinned: boolean; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    const doc = bar.current?.ownerDocument ?? document;
    const away = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setMenu(null);
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // The keyboard goes back to the tab the menu was for.
        tabEls.get(menu.id)?.focus({ preventScroll: true });
        setMenu(null);
      }
    };
    const blur = () => setMenu(null);
    doc.addEventListener("pointerdown", away, true);
    doc.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", blur);
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    return () => {
      doc.removeEventListener("pointerdown", away, true);
      doc.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", blur);
    };
  }, [menu]);
  const openMenu = (e: ReactMouseEvent, t: StripTab) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ id: t.id, pinned: t.pinned, x: e.clientX, y: e.clientY });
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
    <div ref={bar} className="ws-strip-bar">
      <div className={"ws-strip-wrap" + (over ? " is-over" : "")}>
        <div ref={strip} className="ws-strip" role="tablist" aria-label="Pages" data-fit={mode} onScroll={markEdges}>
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
              title={t.label}
              className={
                "ws-tab" + (t.active ? " is-active" : "") + (t.home ? " is-home" : "") + (t.pinned ? " is-pinned" : "") + (t.closable ? " is-closable" : "")
              }
              onClick={() => onSelect(t.id)}
              onContextMenu={(e) => openMenu(e, t)}
              onKeyDown={(e) => onKeyDown(e, t)}
            >
              <TabIcon tab={t} />
              <span className="ws-tab-label">{t.label}</span>
              {t.closable && (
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
        {/* Over the strip's ends, never beside them: they take no room. */}
        {over && arrow(-1, over.left)}
        {over && arrow(1, over.right)}
      </div>
      {/* Outside the scroller, so it never scrolls away. */}
      {plus}
      {menu && (
        <div
          ref={menuRef}
          className="ws-newmenu ws-tabmenu"
          role="menu"
          // Kept on screen near the window's right edge (its min-width, 140px).
          style={{ position: "fixed", left: Math.max(4, Math.min(menu.x, window.innerWidth - 148)), top: menu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="ws-newmenu-item ws-tabmenu-item"
            onClick={() => {
              const m = menu;
              setMenu(null);
              onPin(m.id, !m.pinned);
              tabEls.get(m.id)?.focus({ preventScroll: true });
            }}
          >
            {menu.pinned ? "Unpin" : "Pin"}
          </button>
        </div>
      )}
    </div>
  );
}
