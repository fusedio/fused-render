// The workspace's tab strip (WorkspaceHost): one tab per page, each its page's
// icon, its label and a ×. HOME IS NOT HERE (owner, 2026-12-03): it is the
// left sidebar's Fused icon, so every tab drawn closes, the last one too, and
// while Home is the page none is active (the strip may be empty — just the
// +). Presentational: what activating or closing means for history,
// the URL and the frames is the host's; this only reports gestures.
//
// MORE TABS THAN FIT (owner, 2026-11-29, "scroll + arrows"): the tabs keep
// their width and the strip scrolls sideways — by a ‹ and a › that float over
// its ends while the pointer is on the bar, each gone once the strip is at
// that end (owner, 2026-12-02: they take no room), by the mouse wheel (turned
// up-down, it has only sideways to go), by a trackpad's own swipe, and by the
// keyboard's arrows.
//
// PINNED TABS (owner, 2026-12-02; Chrome's): the strip's first ones, each its
// icon alone, no ×. RIGHT-CLICK A TAB for the app's own context menu (the
// left sidebar's): Pin / Unpin and Close. What they mean is the host's.
//
// THE + (SPEC §56 WS-44): right after the last tab — and while the strip
// overflows, pinned beside the › at the bar's right end, never scrolled
// away. What it opens is the host's (`plus`: NewTabMenu, the menu of kinds;
// owner, 2026-12-01); the strip only seats it.
import { cloneElement, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, Bot, ChevronLeft, ChevronRight, FileText, Folder, Globe, ListTodo, Search, Settings, Store, X } from "lucide-react";
import ContextMenu from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { PinAngle } from "@shell/claude-rail/RailPin";
import { CanvasGlyph } from "@apps/canvases/glyph";
import { CanvasTile } from "@apps/canvases/tile";
import { GIT_ICON } from "@shell/nav-icons";
import { stripOverflow, stripPage, wheelScroll, type TabKind } from "./workspace-lib";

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
  // A browser tab (SPEC §58) before its site's own icon arrives.
  web: <Globe {...LUCIDE} />,
  page: <FileText {...LUCIDE} />,
};

export interface StripTab {
  id: string;
  label: string;
  kind: TabKind;
  // The page's OWN icon (an app's), or null: the kind's glyph then.
  icon: string | null;
  // The canvas a canvas tab shows, by name: it wears that canvas's initials
  // tile (the sidebar's and the Home widget's), not the kind's glyph.
  canvas?: string | null;
  active: boolean;
  /** The page is Home (its house icon). */
  home: boolean;
  /** Unsent annotation notes the panel chat holds for this tab's page (SPEC
   *  §56 WS-55): drawn as a small count on the icon's corner. */
  notes?: number;
  /** Pinned: the left group, its icon alone, no ×. */
  pinned: boolean;
  /** A × is drawn: unpinned. */
  closable: boolean;
}

/** "1 unsent note" / "3 unsent notes", for the tab's accessible name. */
export function notesPhrase(n: number): string {
  return n + " unsent note" + (n === 1 ? "" : "s");
}

// A page icon that fails to load falls back to the kind's glyph rather than a
// broken image; remembered per href so a re-render does not retry it. A new
// tab's page draws its "Switch to tab" rows with it too.
export function TabIcon({ tab }: { tab: Pick<StripTab, "kind" | "icon" | "home" | "canvas"> }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (!tab.home && tab.kind === "canvas" && tab.canvas)
    return (
      <span className="ws-tab-icon">
        <CanvasTile name={tab.canvas} size={14} />
      </span>
    );
  if (tab.home || !tab.icon || broken === tab.icon) return <>{KIND_ICON[tab.home ? "home" : tab.kind]}</>;
  const src = tab.icon;
  return <img src={src} alt="" aria-hidden="true" referrerPolicy="no-referrer" className="ws-tab-icon" onError={() => setBroken(src)} />;
}

// MEMO (2026-12-03): the host re-renders for much that is not the strip's,
// and hands this the same `tabs`, callbacks and `plus` while the strip says
// the same (WorkspaceHost `stripTabs`, `doors`, `plus`).
export default memo(TabStrip);

function TabStrip({
  tabs,
  onSelect,
  onClose,
  onMenuClose,
  onPin,
  plus,
}: {
  tabs: StripTab[];
  onSelect: (id: string) => void;
  /** A × press, or Delete on the focused tab: the host decides (a pinned tab
   *  asks twice). */
  onClose: (id: string) => void;
  /** The menu's Close: the tab goes, pinned or not. */
  onMenuClose: (id: string) => void;
  /** The menu's Pin (true) / Unpin (false). */
  onPin: (id: string, pinned: boolean) => void;
  /** The + and what it opens (`.ws-strip-new`), seated after the tabs. */
  plus: ReactNode;
}) {
  const strip = useRef<HTMLDivElement | null>(null);
  const tabEls = useRef(new Map<string, HTMLDivElement>()).current;
  // THE TAB'S MENU (right-click, or the keyboard's menu key), the sidebar's
  // own ContextMenu. `kbd`: opened from the keyboard, which gets the tab back.
  const [menu, setMenu] = useState<{ tab: StripTab; x: number; y: number; kbd?: boolean } | null>(null);
  const activeId = tabs.find((t) => t.active)?.id ?? null;
  // The strip's one tab stop: the shown tab — or, while Home is the page
  // (no tab here is), the first one.
  const stopId = activeId ?? tabs[0]?.id ?? null;

  // MORE TABS THAN FIT: the strip scrolls sideways with no bar. Its edges
  // fade where tabs lie beyond them (workspace.css reads the two attributes),
  // and while it overflows the two arrows float over its ends, on the fade —
  // shown while the pointer is on the bar, the one with nothing left to show
  // gone. They take no room, so nothing moves when they come or go.
  const [over, setOver] = useState<{ left: boolean; right: boolean } | null>(null);
  const markEdges = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    el.toggleAttribute("data-more-left", left);
    el.toggleAttribute("data-more-right", right);
    const next = stripOverflow(el.scrollWidth, el.clientWidth, left, right);
    setOver((was) => (was?.left === next?.left && was?.right === next?.right && (was === null) === (next === null) ? was : next));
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
      markEdges();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [markEdges, reveal]);

  // ONE TAB STOP for the whole strip (the shown tab), and the arrows walk it —
  // the tablist pattern. Twelve tabs were twenty-four stops before (each tab
  // and each ×). Delete closes the focused tab; the × stays a pointer target.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, t: StripTab) => {
    if (e.target !== e.currentTarget) return;
    // THE TAB'S MENU FROM THE KEYBOARD: the ContextMenu key or Shift+F10, at
    // the tab, its first row focused.
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ tab: t, x: r.left, y: r.bottom + 4, kbd: true });
      return;
    }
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
    <div className={"ws-strip-bar" + (over ? " is-over" : "")}>
      <div className="ws-strip-wrap">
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
          tabIndex={t.id === stopId ? 0 : -1}
          title={t.notes ? t.label + " — " + notesPhrase(t.notes) : t.label}
          aria-label={t.notes ? t.label + ", " + notesPhrase(t.notes) : undefined}
          className={
            "ws-tab" + (t.active ? " is-active" : "") + (t.home ? " is-home" : "") + (t.pinned ? " is-pinned" : "") + (t.closable ? " is-closable" : "")
          }
          onClick={() => onSelect(t.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setMenu({ tab: t, x: e.clientX, y: e.clientY });
          }}
          onKeyDown={(e) => onKeyDown(e, t)}
        >
          <TabIcon tab={t} />
          {/* ON THE ICON'S CORNER, out of flow (`.ws-tab-notes`): the tab
              keeps its width, the × its seat over the label's end, and a
              pinned tab its icon. */}
          {t.notes ? (
            <span className="ws-tab-notes" aria-hidden="true">
              {t.notes > 9 ? "9+" : t.notes}
            </span>
          ) : null}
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
        <ContextMenu
          x={menu.x}
          y={menu.y}
          autoFocus={menu.kbd === true}
          onClose={() => {
            const m = menu;
            setMenu(null);
            if (m.kbd) tabEls.get(m.tab.id)?.focus({ preventScroll: true });
          }}
          items={[
            {
              label: menu.tab.pinned ? "Unpin" : "Pin",
              // The rail windows' pin (window A / B, RailPin): outlined to
              // pin, filled — the pinned state — to unpin.
              icon: <PinAngle size={16} filled={menu.tab.pinned} />,
              onClick: () => onPin(menu.tab.id, !menu.tab.pinned),
            },
            {
              label: "Close",
              icon: MenuIcons.close,
              onClick: () => onMenuClose(menu.tab.id),
            },
          ]}
        />
      )}
    </div>
  );
}
