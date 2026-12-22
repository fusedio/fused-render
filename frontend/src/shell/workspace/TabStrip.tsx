// The workspace's tab strip (WorkspaceHost): one tab per page, each its page's
// icon, its label and a ×. Presentational: what activating or closing means
// for history, the URL and the frames is the host's; this only reports
// gestures.
//
// HOME IS THE FIRST TAB, FIXED (owner, 2026-12-04; supersedes 2026-12-03's
// "Home is not drawn", D1575): the host's tab 0, drawn before every pinned
// tab — its house icon alone, as a pinned tab, "Home" its name. It is never
// closed, pinned, unpinned or moved: no ×, no menu (right-click or the menu
// key opens nothing), Delete does nothing. While Home is the page it is the
// active tab, so one tab always is. The left sidebar's Fused icon is Home too.
//
// THE STRIP IS CHROME'S TAB BAR (owner, 2026-12-04; supersedes 2026-11-29's
// "scroll + arrows"): it never scrolls. A TAB IS AS WIDE AS ITS ICON AND ITS
// NAME, no wider (owner, the same day, on seeing equal 240px tabs: "max width
// of tab should be length of tab icon + word" — 2026-12-02's "fit its name"
// stands; its cap is 235px, D1625); when the tabs no longer fit they all shrink
// together (workspace.css, pure flex), an inactive one down to its icon
// alone, the shown one never below its icon and its ×. PAST THAT THE
// WINDOW'S OWN TABS SCROLL SIDEWAYS, AND THE SHOWN TAB IS ALWAYS IN VIEW
// (D1687; Firefox's and VS Code's overflow, where 2026-12-04 had the strip
// clip and the shown tab could sit past the bar's end or under the chevron):
// Home and the pins stand still before them (`.ws-strip-pins`), the rest is a
// run that scrolls (`.ws-strip-run`) — no scrollbar, a fade on each end that
// has more tabs, the wheel or a trackpad moves it — and the shown tab is
// scrolled to whenever it changes, a tab opens or closes, or the bar narrows
// (`revealShown`). The chevron's tab search still lists every tab. THE × shows only
// under the pointer, over the name's end, no seat of its own — and on an
// inactive tab only while the tab is wide enough, by Chrome's own cutoff
// (`fit`, below). CLOSED BY ITS ×, a tab leaves the others at the width they
// had until the pointer leaves the bar, so the next tab's × comes to rest
// under the pointer (`hold`, below).
//
// THE CHEVRON (owner, 2026-12-04; Chrome's tab search): the bar's first
// thing, left of every tab — TabSearch.
//
// PINNED TABS (owner, 2026-12-02; Chrome's): the strip's first ones after
// Home, each its icon alone, no ×. RIGHT-CLICK A TAB for the app's own context
// menu (the left sidebar's): Pin / Unpin and Close. What they mean is the
// host's.
//
// DRAG A TAB TO MOVE IT (SPEC §56 WS-59; owner, 2026-12-05, Chrome's rules):
// a press that travels past a few pixels lifts the tab, which follows the
// pointer 1:1 along its own group — the pins, or the window's own tabs —
// while the others slide aside to show where it lands: one gives way once the
// dragged tab's leading edge passes its middle, and held against either end
// of the group the tab takes that end (workspace-lib `dragPlace`; owner,
// 2026-12-06: "when I drag the tab all the way to the end sometimes my last
// tab doesn't shift"). Home never moves and nothing goes before it, and a
// drag never pins or unpins (it stops at its group's edge). The drop is the
// host's (`onReorder`) wherever the button comes up — over the strip, past
// it, outside the window; the tab settles into its seat from where it was let
// go, still above the others, which are already in theirs — no jump. A press
// that never travels is a click, as before.
//
// THE + (SPEC §56 WS-44): right after the last tab — and once the tabs fill
// the bar, at its right end, never clipped. What it opens is the host's
// (`plus`: NewTabMenu, the menu of kinds; owner, 2026-12-01); the strip only
// seats it.
//
// THE END GAP (`endGap`; D1624, with the task rail on the left bar; Akshil,
// 2026-12-12: "between + button in the topbar and edge [sidebar or window]
// there should be 80px gap. fixed always. if there are many tabs. also when
// that gap limit is hit we show the chevron … we move it between tab and +
// button"): the bar ends in a box never narrower than 80px, so the + stops
// that far from the panel's seam or the window's edge and the tabs shrink
// sooner. THE CHEVRON SHOWS ONLY ONCE THE TABS ARE DOWN TO 120px (`full`;
// D1680, Akshil, 2026-12-14: "when tab size reaches 120px we show the
// chevron … between tab and +"; D1626 showed it at the 80px gap): not at the
// bar's start, but between the last tab and the + — where the tabs it lists
// ran out — and not at all while the tabs have more room than that. The box's
// far end seats the host's `tail`: "Ask AI", its mark alone while the
// chevron stands (D1680: "when chevron comes up we show claude icon only, and
// hide 'ask ai' so it is much cleaner"; workspace.css).
import {
  cloneElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { AppWindow, Bot, FileText, Folder, Globe, ListTodo, Mic, Search, Settings, Store, Video, X } from "lucide-react";
import ContextMenu from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { PinAngle } from "@shell/claude-rail/RailPin";
import { CanvasGlyph } from "@apps/canvases/glyph";
import { CanvasTile } from "@apps/canvases/tile";
import { GIT_ICON } from "@shell/nav-icons";
import TabSearch from "./TabSearch";
import { dragPlace, dragShift, pressMove, revealDelta, stripFull, tabFit, type DragBox, type TabKind } from "./workspace-lib";
import { agentLabel, defaultBackend } from "@platform/lib/agent-backends";
import { capturePhrase, DRIVEN_PHRASE, listeningPhrase, SHARING_PHRASE } from "./browser/browser-lib";

/** A drag under way: the tab, its group (ids, left to right) and where in
 *  it the tab started, the pointer's start, the group's resting boxes, the
 *  right edge the strip shows and the step the others slide by. */
interface Drag {
  id: string;
  pointerId: number;
  startX: number;
  moved: boolean;
  group: string[];
  from: number;
  boxes: DragBox[];
  limit: number;
  start: number;
  left: number;
  step: number;
  /** Where it stands now: its offset and the slot it is over. */
  dx: number;
  to: number;
}

/** What the render draws of a drag: the slot the dragged tab stands over
 *  and its group to slide the others in. The dragged tab's own offset is
 *  written on it by the pointer move itself (`follow`), never through a
 *  render: a render lands a frame late, and the tab would trail the pointer. */
interface Lift {
  id: string;
  to: number;
  from: number;
  group: string[];
  step: number;
}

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
// page it is the sidebar's own drawing (GlobalSidebar AI_MODELS_ICON,
// MARKETPLACE_ICON; settings-menu CANVASES_ICON): a page reads the same in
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
  /** Home, the host's tab 0 (its house icon): the strip's first tab, fixed —
   *  no ×, no menu, never closed, pinned, unpinned or moved. */
  home: boolean;
  /** Unsent annotation notes the panel chat holds for this tab's page (SPEC
   *  §56 WS-55): drawn as a small count on the icon's corner. */
  notes?: number;
  /** The chat's browser tools are driving this tab's page (D1745): the tab
   *  wears a full outline, whichever tab it is, shown or not. */
  driven?: boolean;
  /** Claude listens to this tab's call (D1781 / SPEC BT-26): the tab wears
   *  the drive mark's twin, a dashed outline, while its Listen switch is on. */
  listening?: boolean;
  /** A page of this tab shares the screen (D1785): the same outline, in the
   *  recording red, while the share is live. */
  sharing?: boolean;
  /** This tab's call has a new question or answer not seen yet (D1793): a
   *  small accent dot on the icon's corner until the tab is shown. */
  attention?: boolean;
  /** A page of this tab uses the camera / the microphone now, as the engine
   *  counts it (D1788): a small mark on the icon's corner, shown or not. */
  camera?: boolean;
  microphone?: boolean;
  /** Pinned: the left group, its icon alone, no ×. */
  pinned: boolean;
  /** A × is drawn: unpinned. */
  closable: boolean;
}

/** A tab's caption: its label, then its unsent notes, the drive mark and
 *  the listen mark, the sharing mark and the in-use mark. */
export function tabHint(t: Pick<StripTab, "label" | "notes" | "driven" | "listening" | "sharing" | "camera" | "microphone" | "attention">, sep: string): string {
  return [
    t.label,
    t.attention ? ATTENTION_PHRASE : "",
    t.notes ? notesPhrase(t.notes) : "",
    t.driven ? DRIVEN_PHRASE : "",
    t.listening ? listeningPhrase(agentLabel(defaultBackend())) : "",
    t.sharing ? SHARING_PHRASE : "",
    capturePhrase({ camera: !!t.camera, microphone: !!t.microphone }),
  ]
    .filter(Boolean)
    .join(sep);
}

/** A call's new question waits in the tab (D1793). */
export const ATTENTION_PHRASE = "New question from the call";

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
  // Not draggable: the browser's own image drag would cancel a tab's drag
  // (WS-59) before it lifts. A browser tab's icon is its SITE's (SPEC §58):
  // asked for without a referrer, so the site never learns this window's
  // address; every other tab's icon is asked for as before.
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      referrerPolicy={tab.kind === "web" ? "no-referrer" : undefined}
      className="ws-tab-icon"
      draggable={false}
      onError={() => setBroken(src)}
    />
  );
}

// The tab search's rows wear the strip's own icons.
const searchIcon = (t: StripTab) => <TabIcon tab={t} />;

/** THE SHRUNK TABS' WIDTHS (`full`, workspace-lib `stripFull`): every
 *  unpinned tab whose name the bar has cut — its label clipped while still
 *  short of its own cap, so it is the bar's share and not the 235px cap
 *  that cut it. A label hidden down to the icon (`[data-icon-only]`) keeps
 *  its box (`visibility`), so it still reads clipped. */
function shrunkWidths(els: Iterable<HTMLElement>): number[] {
  const out: number[] = [];
  if (typeof getComputedStyle !== "function") return out;
  for (const el of els) {
    if (el.classList.contains("is-pinned")) continue;
    const label = el.querySelector<HTMLElement>(".ws-tab-label");
    if (!label || label.scrollWidth <= label.clientWidth + 0.5) continue;
    const cap = parseFloat(getComputedStyle(label).maxWidth);
    if (Number.isFinite(cap) && label.clientWidth >= cap - 0.5) continue;
    out.push(el.getBoundingClientRect().width);
  }
  return out;
}

/** How far the shown tab stands clear of a strip edge that has more tabs
 *  past it: the width of that edge's fade (workspace.css `.ws-strip-run`
 *  `data-more-*`), so the tab is never under it. */
const REVEAL_MARGIN = 20;

/** THE STRIP'S FADES (D1687): which ends have tabs scrolled out past them. */
function markEdges(strip: HTMLElement) {
  const max = strip.scrollWidth - strip.clientWidth;
  strip.toggleAttribute("data-more-start", max > 0.5 && strip.scrollLeft > 0.5);
  strip.toggleAttribute("data-more-end", max > 0.5 && max - strip.scrollLeft > 0.5);
}

/** Scroll `strip` so `el` stands wholly in it (`revealDelta`). Instant: the
 *  tab the reader switched to is simply there. */
function bringIntoStrip(strip: HTMLElement, el: HTMLElement) {
  if (strip.scrollWidth - strip.clientWidth > 0.5) {
    const delta = revealDelta(strip.getBoundingClientRect(), el.getBoundingClientRect(), REVEAL_MARGIN);
    if (delta !== 0) strip.scrollLeft += delta;
  }
  // Marked even when the tabs fit now: a run already at 0 fires no scroll
  // to clear a fade left from when they did not.
  markEdges(strip);
}

/** WHAT A TAB SHOWS AT ITS WIDTH, marked on the tab itself (`data-icon-only`,
 *  `data-tight`; workspace.css reads them, workspace-lib `tabFit` decides).
 *  Measured, not a container query: a tab that fits its name cannot be a size
 *  container (its width would stop following its label). The label is hidden
 *  by `visibility`, never `display`, so it keeps giving the tab its natural
 *  width and the mark cannot latch. */
function markFit(els: Iterable<HTMLElement>) {
  // EVERY TAB IS READ BEFORE ANY IS MARKED: a mark written between two reads
  // would cost a layout per tab (review, 2026-12-04).
  const marks: [HTMLElement, { iconOnly: boolean; tight: boolean } | null][] = [];
  for (const el of els) {
    // A pinned tab is its icon alone by its own rule: nothing to mark, and a
    // tab pinned since loses what it wore.
    const label = el.classList.contains("is-pinned") ? null : el.querySelector<HTMLElement>(".ws-tab-label");
    if (!label || typeof getComputedStyle !== "function") {
      marks.push([el, null]);
      continue;
    }
    const cs = getComputedStyle(el);
    const content = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    marks.push([el, tabFit(content, label.scrollWidth > label.clientWidth + 0.5)]);
  }
  for (const [el, fit] of marks) {
    el.toggleAttribute("data-icon-only", fit?.iconOnly === true);
    el.toggleAttribute("data-tight", fit?.tight === true);
  }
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
  onReorder,
  plus,
  onEmptyMenu,
  endGap = false,
  tail = null,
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
  /** A drag dropped tab `id` at strip index `to` (the host clamps it). */
  onReorder?: (id: string, to: number) => void;
  /** The + and what it opens (`.ws-strip-new`), seated after the tabs. */
  plus: ReactNode;
  /** A right-click on the bar's empty space (not a tab, not a button): the
   *  host opens the + menu at that point. */
  onEmptyMenu?: (at: { x: number; y: number }) => void;
  /** THE BAR'S END (header, "THE END GAP"; D1624): keep 80px clear between
   *  the + and the bar's right edge, and show the chevron — beside the + —
   *  only once the tabs are down to 120px (D1626, D1680). */
  endGap?: boolean;
  /** What stands at the bar's far right, inside that gap (the host's "Ask
   *  AI"). Drawn only with `endGap`. */
  tail?: ReactNode;
}) {
  // THE TABS ARE DOWN TO 120px (`endGap`; D1680, amends D1626): the bar
  // has shrunk its tabs to an equal share of 120px or less, and the chevron
  // comes up beside the + (workspace.css `.is-full`), and Ask AI is its mark
  // alone. Read off the tabs (`shrunkWidths`) whenever one changes size —
  // the window, the panel's seam, a tab opened or closed (`fitWatch`, below)
  // — and after every render; workspace-lib `stripFull` holds the line
  // (it was the end box at its 80px floor until 2026-12-14).
  const tabEls = useRef(new Map<string, HTMLDivElement>()).current;
  const [full, setFull] = useState(false);
  const readFull = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    if (!endGap || typeof ResizeObserver === "undefined") {
      setFull(false);
      return;
    }
    const read = () => setFull((was) => stripFull(was, shrunkWidths(tabEls.values())));
    read();
    // Read on the next frame: a state change inside a resize observer's own
    // callback can move the boxes again in the same frame (WebKit reports a
    // "ResizeObserver loop").
    let raf = 0;
    readFull.current = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(read);
    };
    return () => {
      cancelAnimationFrame(raf);
      readFull.current = () => {};
    };
  }, [endGap, tabEls]);
  // THE TAB'S MENU (right-click, or the keyboard's menu key), the sidebar's
  // own ContextMenu. `kbd`: opened from the keyboard, which gets the tab back.
  // Never Home's: it has nothing to offer (header).
  const [menu, setMenu] = useState<{ tab: StripTab; x: number; y: number; kbd?: boolean } | null>(null);
  // The strip's one tab stop: the shown tab (Home while it is the page — one
  // always is), else the first.
  const stopId = tabs.find((t) => t.active)?.id ?? tabs[0]?.id ?? null;

  // CHROME'S CLOSE (header): a × press holds every unpinned tab at the width
  // it has (its own `max-width`, inline) until the pointer leaves the bar —
  // each its own, now that tabs fit their names. `count`: how many tabs
  // stood at the press. It holds only while the strip is that press's tab
  // short: any other count — a tab opened since, another closed by ⌘W or the
  // tab search — lets go at once, in this very render (the count unchanged
  // is the close not landed yet, or a pinned tab's first ask: nothing held,
  // nothing dropped). So do a resize of the window, a close by the keyboard
  // or the menu, and the tab search coming up. A MOUSE's × only: a touch's
  // pointer has left the bar before its click, so nothing would ever let go
  // (review, 2026-12-04).
  const [hold, setHold] = useState<{ widths: Map<string, number>; count: number } | null>(null);
  const held = hold && tabs.length === hold.count - 1 ? hold.widths : null;
  const spent = hold !== null && tabs.length !== hold.count && held === null;
  useEffect(() => {
    if (spent) setHold(null);
  }, [spent]);
  const closeBy = useRef("mouse");
  useEffect(() => {
    if (held === null) return;
    const release = () => setHold(null);
    window.addEventListener("resize", release);
    return () => window.removeEventListener("resize", release);
  }, [held]);
  const releaseHold = useCallback(() => setHold(null), []);
  const closeByPointer = (id: string) => {
    const widths = new Map<string, number>();
    for (const t of closeBy.current === "mouse" ? tabs : []) {
      const w = t.pinned ? 0 : (tabEls.get(t.id)?.getBoundingClientRect().width ?? 0);
      if (w > 0) widths.set(t.id, w);
    }
    setHold(widths.size ? { widths, count: tabs.length } : null);
    onClose(id);
  };

  // WHAT EACH TAB SHOWS AT ITS WIDTH (`markFit`): whenever a tab's box changes
  // (the bar filling, the panel dragged, the window narrowed), and after every
  // render — a title can change under a tab the bar holds at one width.
  const fitWatch = useRef<ResizeObserver | null>(null);
  // A tab's size changed: the shown one is brought into view on the next
  // frame (a scroll inside a resize observer's callback can move the boxes
  // again in the same frame).
  const revealSoon = useRef<() => void>(() => {});
  useEffect(() => {
    let raf = 0;
    revealSoon.current = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => revealShown.current());
    };
    return () => {
      cancelAnimationFrame(raf);
      revealSoon.current = () => {};
    };
  }, []);
  const watched = useRef(new Set<HTMLElement>()).current;
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = (fitWatch.current ??= new ResizeObserver((entries) => {
      markFit(entries.map((e) => e.target as HTMLElement));
      readFull.current();
      revealSoon.current();
    }));
    const now = new Set<HTMLElement>(tabEls.values());
    for (const el of watched) {
      if (now.has(el)) continue;
      ro.unobserve(el);
      watched.delete(el);
    }
    for (const el of now) {
      if (watched.has(el)) continue;
      ro.observe(el);
      watched.add(el);
    }
    markFit(now);
    readFull.current();
  });
  useEffect(
    () => () => {
      fitWatch.current?.disconnect();
      fitWatch.current = null;
      watched.clear();
    },
    [watched],
  );

  // THE DRAG (header). `drag` is the gesture (a ref: every pointer move reads
  // it); `lift` is what the render draws — the dragged tab's offset and the
  // slot it stands over.
  const drag = useRef<Drag | null>(null);
  const [lift, setLift] = useState<Lift | null>(null);
  // The press ended a drag: the click that follows it is not a click.
  const dragged = useRef(false);
  // Where the dropped tab was let go, for it to settle from (`useLayoutEffect`).
  const settle = useRef<{ id: string; left: number } | null>(null);
  // A settle still running: finishes it at once (a new lift, the next drop).
  const settling = useRef<(() => void) | null>(null);
  const stripEl = useRef<HTMLDivElement | null>(null);
  // THE WINDOW'S OWN TABS' RUN, the strip's scroller (D1687): Home and the
  // pins stand before it and never scroll, as Firefox's pinned tabs.
  const runEl = useRef<HTMLDivElement | null>(null);
  const groups = [
    { key: "pins", ref: undefined, className: "ws-strip-pins", tabs: tabs.filter((t) => t.home || t.pinned) },
    { key: "run", ref: runEl, className: "ws-strip-run", tabs: tabs.filter((t) => !t.home && !t.pinned) },
  ];

  // THE SHOWN TAB STAYS IN VIEW (header; D1687). Scrolled to when it changes,
  // when the count of tabs changes (one opened or closed beside it), and when
  // the strip or a tab changes size (the window, the panel's seam, the tabs
  // shrinking) — never on a plain re-render, so a wheel that scrolled the
  // strip on purpose is not undone by a title update. Not while a tab is
  // pressed or dragged (the drag measures the strip as it stands) or a ×
  // close holds the widths (the next × must stay under the pointer) — and
  // again once each is over: a drag letting go (`lift`), the order changing
  // (its drop landing) and the hold letting go bring it back.
  const shownId = tabs.find((t) => t.active)?.id ?? null;
  const order = tabs.map((t) => t.id).join("\n");
  const holding = hold !== null;
  const lifted = lift !== null;
  const revealShown = useRef<() => void>(() => {});
  revealShown.current = () => {
    const strip = runEl.current;
    if (!strip) return;
    const el = shownId ? tabEls.get(shownId) : undefined;
    if (el && strip.contains(el) && !drag.current && !hold) bringIntoStrip(strip, el);
    else markEdges(strip);
  };
  useLayoutEffect(() => {
    revealShown.current();
  }, [shownId, order, holding, lifted]);
  useEffect(() => {
    const strip = runEl.current;
    const bar = stripEl.current;
    if (!strip || !bar) return;
    const onScroll = () => markEdges(strip);
    // THE WHEEL SCROLLS IT SIDEWAYS (a mouse has no sideways wheel): only
    // while there is somewhere to scroll, and a trackpad's own sideways
    // swipe and a zoom (ctrl-wheel, a pinch) are left to the browser. Heard
    // on the strip, over the run's box: the run lets presses through to
    // the pin under its edge (`pointer-events`), so a wheel over the gaps
    // between its tabs lands on the strip.
    const onWheel = (e: WheelEvent) => {
      const max = strip.scrollWidth - strip.clientWidth;
      if (max <= 0.5 || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const r = strip.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * strip.clientWidth : e.deltaY;
    };
    strip.addEventListener("scroll", onScroll, { passive: true });
    bar.addEventListener("wheel", onWheel, { passive: false });
    let raf = 0;
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(() => revealShown.current());
          });
    ro?.observe(strip);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      strip.removeEventListener("scroll", onScroll);
      bar.removeEventListener("wheel", onWheel);
    };
  }, []);
  // THE DRAGGED TAB FOLLOWS THE POINTER from the move itself (`Lift`).
  const follow = (id: string, dx: number | null) => {
    const el = tabEls.get(id);
    if (el) el.style.transform = dx === null ? "" : `translateX(${dx}px)`;
  };
  // A PRESS ENDS however it ends — released on the tab, released where the
  // tab never heard it (a frame, outside the window: the next move says so,
  // `pressMove` "end"), cancelled, or its tab gone — and nothing of it is
  // left: no press waiting to lift on a later hover, no strip held lifted.
  const endDrag = (commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    setLift(null);
    if (!d || !d.moved) return;
    dragged.current = true;
    // Let go: the tab is drawn in its seat again, and settles into it from
    // where it stood (`settle`), dropped or not.
    follow(d.id, null);
    settle.current = { id: d.id, left: d.left + d.dx };
    if (!commit) return;
    const target = d.group[d.to];
    const to = target === undefined ? -1 : tabs.findIndex((x) => x.id === target);
    if (d.to !== d.from && to > 0) onReorder?.(d.id, to);
  };
  const onTabPointerDown = (e: ReactPointerEvent<HTMLDivElement>, t: StripTab) => {
    dragged.current = false;
    if (!onReorder || t.home || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if ((e.target as Element).closest?.(".ws-tab-close")) return;
    drag.current = {
      id: t.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      moved: false,
      group: [],
      from: 0,
      boxes: [],
      limit: Infinity,
      start: -Infinity,
      left: 0,
      step: 0,
      dx: 0,
      to: 0,
    };
    // HELD FROM THE PRESS: the first moves of a drag often leave the tab
    // before the slop (a 36px pin, a press near an edge); they still come
    // here, so the press always lifts or ends on its own pointer.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is gone already */
    }
  };
  const onTabPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const step = pressMove(d, e);
    if (step === "ignore" || step === "wait") return;
    // Released where the tab never heard it (a frame, outside the window):
    // a release all the same — the drag drops where it stands.
    if (step === "end") {
      endDrag(true);
      return;
    }
    const dx = e.clientX - d.startX;
    if (step === "lift") {
      // LIFTED: the group measured once, at rest — after a × close's held
      // widths have let go, so the measure is the layout the drag moves in.
      const me = tabs.find((x) => x.id === d.id);
      if (!me) return;
      settling.current?.();
      if (hold) flushSync(() => setHold(null));
      const group = tabs.filter((x) => !x.home && x.pinned === me.pinned).map((x) => x.id);
      const rects = group.map((id) => tabEls.get(id)?.getBoundingClientRect());
      if (rects.some((r) => !r)) return;
      const rs = rects as DOMRect[];
      const from = group.indexOf(d.id);
      const own = rs[from];
      // The gap between two tabs, as laid out (none with one tab).
      const gap = rs.length > 1 ? Math.max(0, (from > 0 ? own.left - rs[from - 1].right : rs[from + 1].left - own.right)) : 0;
      // The tab never travels where it would not be seen: past either end
      // of the window's tabs' run (a scroller, D1687) — or of the strip, for
      // a pin.
      const strip = me.pinned ? stripEl.current : runEl.current;
      const sr = strip?.getBoundingClientRect();
      const cs = strip ? getComputedStyle(strip) : null;
      const limit = sr && cs ? sr.right - (parseFloat(cs.paddingRight) || 0) : Infinity;
      const start = sr && cs ? sr.left + (parseFloat(cs.paddingLeft) || 0) : -Infinity;
      Object.assign(d, {
        moved: true,
        group,
        from,
        boxes: rs.map((r) => ({ left: r.left, width: r.width })),
        limit,
        start,
        left: own.left,
        step: own.width + gap,
        to: -1,
      });
    }
    const place = dragPlace(d.boxes, d.from, dx, d.limit, d.start);
    d.dx = place.dx;
    follow(d.id, d.dx);
    if (place.to === d.to) return;
    d.to = place.to;
    // The others give way in the frame the slot changes (rarely: once per
    // tab passed), and the dragged tab is raised in the frame it lifts.
    const next = { id: d.id, to: d.to, from: d.from, group: d.group, step: d.step };
    flushSync(() => setLift(next));
  };
  // A tab gone mid-drag (closed elsewhere, a pin another window dropped)
  // ends the drag; so does its group changing under a lifted drag (a pin
  // added, dropped or reordered by another window): its measure and its
  // slots would name the old group.
  useEffect(() => {
    const d = drag.current;
    if (!d) return;
    const me = tabs.find((t) => t.id === d.id);
    if (!me) {
      endDrag(false);
      return;
    }
    if (!d.moved) return;
    const group = tabs.filter((x) => !x.home && x.pinned === me.pinned).map((x) => x.id);
    if (group.length !== d.group.length || group.some((id, i) => id !== d.group[i])) endDrag(false);
  });

  // THE DROPPED TAB SETTLES from where it was let go into its new seat: the
  // others stood in theirs already, so nothing else moves. It stays raised
  // and opaque (`is-dragged`) till it is in, so it never slides under the
  // tab it passes.
  useLayoutEffect(() => {
    const s = settle.current;
    if (!s) return;
    settle.current = null;
    settling.current?.();
    const el = tabEls.get(s.id);
    if (!el) return;
    const delta = s.left - el.getBoundingClientRect().left;
    if (Math.abs(delta) < 0.5) return;
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    el.style.transition = "none";
    el.style.transform = `translateX(${delta}px)`;
    el.classList.add("is-dragged");
    void el.offsetWidth;
    el.style.transition = "transform 150ms ease";
    el.style.transform = "";
    let timer = 0;
    const done = () => {
      if (settling.current !== done) return;
      settling.current = null;
      window.clearTimeout(timer);
      el.removeEventListener("transitionend", onEnd);
      el.style.transition = "";
      el.style.transform = "";
      if (drag.current?.id !== s.id || !drag.current.moved) el.classList.remove("is-dragged");
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === el && e.propertyName === "transform") done();
    };
    settling.current = done;
    el.addEventListener("transitionend", onEnd);
    // A transition that never ends (cancelled, the tab hidden) still lets go.
    timer = window.setTimeout(done, 250);
  });
  const liftStyle = (t: StripTab): CSSProperties | undefined => {
    // The dragged tab's offset is `follow`'s, written on it directly.
    if (!lift || t.id === lift.id) return undefined;
    const i = lift.group.indexOf(t.id);
    const shift = i === -1 ? 0 : dragShift(i, lift.from, lift.to, lift.step);
    return shift ? { transform: `translateX(${shift}px)` } : undefined;
  };

  // ONE TAB STOP for the whole strip (the shown tab), and the arrows walk it —
  // the tablist pattern. Twelve tabs were twenty-four stops before (each tab
  // and each ×). Delete closes the focused tab; the × stays a pointer target.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, t: StripTab) => {
    if (e.target !== e.currentTarget) return;
    // THE TAB'S MENU FROM THE KEYBOARD: the ContextMenu key or Shift+F10, at
    // the tab, its first row focused. None on Home.
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      if (t.home) return;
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
      // Home never closes.
      if (t.home) return;
      setHold(null);
      onClose(t.id);
      return;
    }
    const i = tabs.findIndex((x) => x.id === t.id);
    const to =
      e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0 || to >= tabs.length || to === i) return;
    e.preventDefault();
    // The focused tab is scrolled into the strip (D1687), never the page.
    const el = tabEls.get(tabs[to].id);
    el?.focus({ preventScroll: true });
    if (el && runEl.current?.contains(el)) bringIntoStrip(runEl.current, el);
  };

  return (
    <div
      className={"ws-strip-bar" + (endGap ? " has-end" : "") + (full ? " is-full" : "")}
      onPointerLeave={() => setHold(null)}
      // THE BAR'S EMPTY SPACE, RIGHT-CLICKED (owner, 2026-12-14: "on right
      // clicking on the empty space in the top tab bar, we should show the
      // dropdown … we do when we click on the new tab plus"): the + menu. A
      // tab has its own menu (it stops the event); a button is left alone.
      onContextMenu={(e) => {
        if (!onEmptyMenu) return;
        const at = e.target instanceof Element ? e.target : null;
        // In the bar's own DOM only: React bubbles a portal's events through
        // its owner, so a right-click in the tab search's list, a tab's menu
        // or the + menu itself would land here too (Bugbot on #2957).
        if (!at || !e.currentTarget.contains(at)) return;
        if (at.closest("button, a, input, [role='tab']")) return;
        e.preventDefault();
        onEmptyMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {/* Its popup is a portal: the pointer moving onto it leaves the bar
          with no `pointerleave` here (a React child still), so its coming up
          lets go of the hold. */}
      <TabSearch tabs={tabs} onSelect={onSelect} onClose={onClose} icon={searchIcon} onOpen={releaseHold} />
      <div ref={stripEl} className={"ws-strip" + (lift ? " is-dragging" : "")} role="tablist" aria-label="Pages">
        {/* TWO RUNS (D1687): Home and the pins, which never scroll, then the
            window's own tabs, which scroll once they are down to their floor. */}
        {groups.map((g) => (
          <div key={g.key} ref={g.ref} className={g.className} role="presentation">
            {g.tabs.map((t) => (
              <div
                key={t.id}
                ref={(el) => {
                  if (el) tabEls.set(t.id, el);
                  else tabEls.delete(t.id);
                }}
                role="tab"
                aria-selected={t.active}
                tabIndex={t.id === stopId ? 0 : -1}
                // The whole title in the app's instant caption (platform/lib/hints),
                // not the browser's slow `title` (D1688); none while a drag moves it.
                data-hint={lift ? "" : tabHint(t, " — ")}
                aria-label={t.notes || t.driven || t.listening || t.sharing || t.camera || t.microphone || t.attention ? tabHint(t, ", ") : t.pinned ? t.label : undefined}
                className={
                  "ws-tab" +
                  (t.active ? " is-active" : "") +
                  (t.home ? " is-home" : "") +
                  (t.pinned ? " is-pinned" : "") +
                  (t.closable ? " is-closable" : "") +
                  (t.driven ? " is-driven" : "") +
                  (t.listening ? " is-listening" : "") +
                  (t.sharing ? " is-sharing" : "") +
                  (lift?.id === t.id ? " is-dragged" : "")
                }
                onClick={() => {
                  // The release of a drag is no click.
                  if (dragged.current) {
                    dragged.current = false;
                    return;
                  }
                  onSelect(t.id);
                }}
                onPointerDown={(e) => onTabPointerDown(e, t)}
                // The browser's own drag (a label's text, an icon) is never the
                // tab's: it would cancel the pointer.
                onDragStart={(e) => e.preventDefault()}
                onPointerMove={onTabPointerMove}
                onPointerUp={(e) => {
                  if (drag.current?.pointerId === e.pointerId) endDrag(true);
                }}
                onPointerCancel={() => endDrag(false)}
                onLostPointerCapture={(e) => {
                  if (drag.current?.pointerId === e.pointerId) endDrag(true);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!t.home) setMenu({ tab: t, x: e.clientX, y: e.clientY });
                }}
                onKeyDown={(e) => onKeyDown(e, t)}
                // Held at its width after a × close (above), till the pointer
                // leaves the bar.
                // …and, while a drag is on (which lets go of any hold), where it
                // has moved (`liftStyle`).
                style={held?.has(t.id) ? { maxWidth: held.get(t.id) } : liftStyle(t)}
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
                {/* A CALL'S NEW QUESTION (D1793): an accent dot in the notes
                    count's corner (the count wins when both). */}
                {t.attention && !t.notes ? <span className="ws-tab-attention" aria-hidden="true" /> : null}
                {/* IN USE (D1788): one mark on the icon's lower corner, out of
                    flow like the notes count, so it never costs the label a
                    letter and stays on an icon-only or pinned tab; the camera
                    when both, the caption says which. */}
                {t.camera || t.microphone ? (
                  <span className="ws-tab-capture" aria-hidden="true">
                    {t.camera ? <Video size={8} strokeWidth={2.5} /> : <Mic size={8} strokeWidth={2.5} />}
                  </span>
                ) : null}
                <span className="ws-tab-label">{t.label}</span>
                {t.closable && !t.home && (
                  <button
                    type="button"
                    className="ws-tab-close"
                    tabIndex={-1}
                    aria-label={`Close ${t.label}`}
                    data-hint="Close tab"
                    onPointerDown={(e) => {
                      closeBy.current = e.pointerType || "mouse";
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeByPointer(t.id);
                    }}
                  >
                    <X size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
      {/* Beside the strip, not in it: it is never clipped. */}
      {plus}
      {endGap && (
        <div className="ws-strip-end">
          {tail}
        </div>
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          // It opens over the tab: the tab's caption is not its rows' (D1688).
          hintStop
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
              onClick: () => {
                setHold(null);
                onMenuClose(menu.tab.id);
              },
            },
          ]}
        />
      )}
    </div>
  );
}
