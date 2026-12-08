// The two dropdowns the explorer's bars are built from, and the anchoring they
// share.
//
// ModeMenu is the ONE mode control: a bordered trigger showing the active
// mode's icon, the mode's name, and a caret; the dropdown lists every mode
// with radio semantics. It replaces three different surfaces that each said
// "which view is this?" in a different dialect — the topbar's icon strip, the
// preview pane's compact icon strip, and the pane bar's icon-only menu — so
// the same control now appears in all of them, identically.
//
// The icon is drawn in currentColor at the same 16px as every other .bar-ctl
// glyph. An earlier pass put it in a filled accent chip to mark "this is the
// active mode"; on screen that read as a coloured badge shouting for
// attention in a row of quiet chrome. The accent survives where it costs
// nothing — the wash on the dropdown's active row (.bar-menu-item.active).
//
// OverflowMenu is the `···` companion: low-frequency one-shot actions (reveal
// in the file manager, copy path, open in a new tab) that used to be welded
// into the crumb strip as bare glyphs.
//
// Both popups are position:fixed off the trigger's rect rather than absolutely
// positioned: the tab bar clips its overflow, and a menu that
// works in three of four bars is a menu that will be reported as broken in the
// fourth. And they are PORTALED TO <body> (see ContextMenu.tsx for the why): a
// fixed box left under the bar is pinned to whichever ancestor is a containing
// block for fixed descendants — on WebKit before Safari 18.4 that includes the
// explorer's `container-type` columns, and the kebab menu opened 500px off.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";
import { modeTitle } from "@platform/lib/mode-name";
import { measurePathRoom, pickModeView, type ModeView } from "@apps/explorer/listing/search-path-room";

// Exactly one of left/right is set: a left-anchored popup grows rightwards from
// the trigger's left edge; a right-anchored one hangs from its right edge so
// the two right edges line up — what a right-zone control wants. The mode
// dropdown sits mid-bar and is fine growing rightwards.
interface MenuPos {
  top: number;
  left?: number;
  right?: number;
  // The trigger's own width, so the popup can floor itself to it (a menu
  // noticeably wider than its trigger reads as belonging to something else).
  width: number;
}

// Open/close plumbing shared by both menus. Closes on outside pointerdown, on
// Escape, and on window blur — a click landing inside any iframe never reaches
// this document, but it does blur the shell window (the pane bars live above a
// grid of iframes, so this is the common case, not the exotic one).
function useMenuAnchor(align: "left" | "right" = "left") {
  const [pos, setPos] = useState<MenuPos | null>(null); // non-null = open
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The popup is portaled out of `rootRef`'s subtree, so "inside" is either.
  const popupRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pos) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      // A press on the scrim is the scrim's to answer, on the CLICK (below):
      // closing here would unmount it mid-press and let the release land on
      // whatever chrome sat under it (Bugbot on #1450).
      if (backdropRef.current?.contains(t)) return;
      if (!rootRef.current?.contains(t) && !popupRef.current?.contains(t)) setPos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPos(null);
    };
    const onBlur = () => setPos(null);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [pos]);

  const toggle = (e: MouseEvent) => {
    // The pane bar's trigger sits inside click-handling chrome (a tab button,
    // a bar that also owns click-to-edit), so the open click is ours alone.
    e.stopPropagation();
    if (pos) {
      setPos(null);
      return;
    }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // A right-anchored popup is content-width (see .bar-overflow in
    // explorer.css), so there is no width to subtract from a left coordinate —
    // pin the right edges together and let the box grow leftwards, clamped to
    // the viewport.
    setPos(
      align === "right"
        ? { top: r.bottom + 4, right: Math.max(4, window.innerWidth - r.right), width: r.width }
        : {
            top: r.bottom + 4,
            left: Math.max(4, Math.min(r.left, window.innerWidth - r.width - 4)),
            width: r.width,
          }
    );
  };

  const close = () => setPos(null);
  // THE SCRIM UNDER THE POPUP. The outside-pointerdown listener above never
  // hears a press that lands in an iframe — the preview's own content pane is
  // one, and so is every panel pane — and the window-blur fallback only fires
  // when focus actually MOVES: the trigger refuses focus on mouse-down (see
  // OverflowMenu), so a reader whose focus was already inside the frame could
  // click the preview all day and the menu stayed up (Akshil, 2026-10-06). A
  // transparent fixed layer under the popup catches that press in THIS
  // document instead, wherever it lands. It closes on the CLICK, not the
  // press, so it stays up for the whole of it: closing on pointerdown would
  // unmount the scrim before mouseup and hand the release to the tab, row or
  // control that sat beneath (Bugbot on #1450). A wheel over it closes too (a
  // menu pinned over a page that scrolled under it is a bug, same as
  // ContextMenu; the scroll itself goes through — React's wheel listener is
  // passive).
  const backdrop = pos
    ? createPortal(
        <div
          ref={backdropRef}
          className="bar-menu-backdrop"
          data-testid="bar-menu-backdrop"
          onClick={close}
          onWheel={close}
          onContextMenu={(e) => {
            e.preventDefault();
            close();
          }}
        />,
        document.body
      )
    : null;

  return { pos, rootRef, popupRef, toggle, close, backdrop };
}

function CaretIcon({ open }: { open: boolean }) {
  return (
    <svg
      className="bar-caret"
      viewBox="0 0 24 24"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points={open ? "18 15 12 9 6 15" : "6 9 12 15 18 9"} />
    </svg>
  );
}

// VERTICAL `⋮`, not the horizontal `···` it was — in every bar that carries this
// menu, because there is one glyph for one meaning. It earns the rotation in the
// place it is most used: the crumb strip, immediately after the path's last
// segment (the panel pane bars, and the shell bar's own path menu before it
// became a right-click), where a horizontal triplet reads as a continuation of
// the path — three more
// dots in a row of `/`-joined segments, i.e. "the path goes on". Turned upright
// it reads as a control, and it is the same "more, about this thing" affordance
// every file manager puts beside a row.
// Exported so the folder listing's header `⋮` (Listing.tsx) is the SAME glyph
// as the bars' — it opens a menu of the same actions, and a second hand-rolled
// triplet would drift.
export function EllipsisIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="12" cy="19" r="1.7" />
    </svg>
  );
}

export interface ModeMenuEntry {
  mode: string;
  icon: ReactNode;
  // Condition.py gate not yet resolved (CT-12): listed as a disabled spinner
  // row until the background /api/fs/conditions verdict lands.
  pending?: boolean;
  // Listed, disabled, and SAYING WHY — the row keeps its icon and its name and
  // hands this string to the native tooltip. Used by the two COMPANION surfaces
  // (the file preview's sidebar, the folder listing's pane), whose mode list is
  // a closed set the user is entitled to see all of even where a member is
  // unavailable; the reasons themselves are canned in lib/mode-visibility, which
  // is also where the argument for showing them is written down.
  //
  // Not a second spelling of `pending`: pending says "we don't know yet" and
  // spins, this says "we know, and here is the answer".
  disabledReason?: string;
  // A status dot on the entry's icon (the `git` entry's repository state:
  // red > yellow > green, apps/explorer/lib/git-mode-dot), with its words —
  // the dot's title and aria-label ("Git: 2 to push").
  dot?: "red" | "yellow" | "green";
  dotLabel?: string;
}

// The dot's hue in the rail's own vocabulary (sidebar.css `.sidebar-rail-dot`):
// red = attention, yellow = running, green = unread — the same three hues the
// rail's Git door wears.
const DOT_HUE = { red: "is-attention", yellow: "is-running", green: "is-unread" } as const;

function ModeDot({ entry }: { entry: Pick<ModeMenuEntry, "dot" | "dotLabel"> | undefined }) {
  if (!entry?.dot) return null;
  return (
    <span
      className={"sidebar-rail-dot mode-dot " + DOT_HUE[entry.dot]}
      role="img"
      aria-label={entry.dotLabel}
      title={entry.dotLabel}
    />
  );
}

// The worst dot among `entries` (red > yellow > green): what a control that
// folds them away (the trigger, More) shows so the state is seen unopened.
function worstDot(entries: ModeMenuEntry[]): ModeMenuEntry | undefined {
  for (const hue of ["red", "yellow", "green"] as const) {
    const hit = entries.find((e) => e.dot === hue);
    if (hit) return hit;
  }
  return undefined;
}

// An accessible name that overrides the button's content also hides the
// dot's own label inside it, so the dot's words ride on the end of it.
function withDot(name: string, entry: ModeMenuEntry | undefined): string {
  return entry?.dot && entry.dotLabel ? `${name} (${entry.dotLabel})` : name;
}

interface ModeMenuProps {
  entries: ModeMenuEntry[];
  active: string;
  // The mode a click is currently switching TO, if any. The switch is async
  // (the preview asks the open editor to flush its buffer first) and clicks
  // landing mid-switch are dropped, so the trigger shows a spinner in place of
  // the mode icon until the swap starts — otherwise a slow switch reads as a
  // dead control.
  busy?: string | null;
  onSelect: (mode: string) => void;
  // TABS MODE (a workspace tab frame, `IS_WS_FRAME`): the modes stand in the
  // bar as segments while the path leaves them room, and fold back into this
  // dropdown when it does not (ModeTabs below). Unset, the control is the
  // dropdown and nothing else — the pane bars and the flag-off bar never pass it.
  tabs?: boolean;
  // Tabs mode only: the page the control switches (its file or folder path).
  // The segments' arrangement and the view last worn belong to it, and start
  // over on another page. The dropdown never reads it.
  page?: string;
}

export function ModeMenu(props: ModeMenuProps) {
  return props.tabs ? <ModeTabs {...props} /> : <ModeDropdown {...props} />;
}

function ModeDropdown({ entries, active, busy, onSelect }: ModeMenuProps) {
  const { pos, rootRef, popupRef, toggle, close, backdrop } = useMenuAnchor();
  const activeEntry = entries.find((e) => e.mode === active) ?? null;
  // One ROW is not a choice — the same rule the icon strips used — unless
  // nothing is active (a caller whose surface can show no mode at all, e.g. the
  // listing pane's self target), where that one entry is the only way to pick
  // anything and the trigger is what offers it.
  //
  // Counted over the ROWS, disabled ones included, and that is the rule rather
  // than an oversight. A companion surface passes its whole closed list — three
  // rows over every file, some of them disabled placeholders explaining
  // themselves (see `disabledReason`) — and the menu renders, because those rows
  // are the answer to "why is there only one thing here?". Hiding a menu whose
  // only ENABLED row is the active one is what made a file outside a git
  // repository open with no switcher at all.
  if (!modeMenuShown(entries, active)) return null;

  return (
    <div className="mode-menu" ref={rootRef}>
      <ModeMenuTrigger entries={entries} active={active} busy={busy} open={pos !== null} onClick={toggle} />
      {backdrop}
      {pos && (
        <ModeMenuPopup
          popupRef={popupRef}
          pos={pos}
          entries={entries}
          active={activeEntry?.mode}
          onPick={(mode) => {
            close();
            onSelect(mode);
          }}
        />
      )}
    </div>
  );
}

// The hide rule above, as a predicate both forms of the control share.
function modeMenuShown(entries: ModeMenuEntry[], active: string): boolean {
  return entries.length > 0 && !(entries.length === 1 && entries.some((e) => e.mode === active));
}

function ModeMenuTrigger({
  entries,
  active,
  busy,
  open,
  onClick,
}: {
  entries: ModeMenuEntry[];
  active: string;
  busy?: string | null;
  open: boolean;
  onClick: (e: MouseEvent) => void;
}) {
  const activeEntry = entries.find((e) => e.mode === active) ?? null;
  const switching = busy !== null && busy !== undefined;
  // With no active entry the trigger names the ACTION rather than a mode: there
  // is no "current view" to report, and naming one would mis-report it.
  const label = switching
    ? modeTitle(busy as string)
    : activeEntry
      ? modeTitle(activeEntry.mode)
      : "Choose view";
  return (
    <button
      type="button"
      className="bar-ctl bar-ctl-bordered mode-menu-btn"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={withDot(activeEntry || switching ? "View mode: " + label : label, worstDot(entries))}
      title={switching ? label + " — switching…" : "Change view mode"}
      onClick={onClick}
    >
      {/* The spinner takes the icon's place for the length of the switch. */}
      <span className="mode-menu-icon">
        {switching ? <span className="mode-icon-spinner" /> : activeEntry?.icon}
        <ModeDot entry={worstDot(entries)} />
      </span>
      {/* The label slot is sized by EVERY mode name at once (hidden ghost
          rows stacked on one grid cell), so the trigger holds the widest
          name's width: switching modes doesn't resize the button, and the
          popup — floored to the trigger — stays the same width too. */}
      <span className="mode-menu-label">
        {entries.map((e) => (
          <span key={e.mode} className="mode-menu-label-ghost" aria-hidden="true">
            {modeTitle(e.mode)}
          </span>
        ))}
        <span>{label}</span>
      </span>
      <CaretIcon open={open} />
    </button>
  );
}

function ModeMenuPopup({
  popupRef,
  pos,
  entries,
  active,
  onPick,
}: {
  popupRef: MutableRefObject<HTMLDivElement | null>;
  pos: MenuPos;
  entries: ModeMenuEntry[];
  active: string | undefined;
  onPick: (mode: string) => void;
}) {
  return createPortal(
    <div
      ref={popupRef}
      className="bar-menu-popup"
      role="menu"
      aria-label="View mode"
      style={{ top: pos.top, left: pos.left, right: pos.right, minWidth: pos.width }}
    >
      {entries.map((e) => (
        <button
          key={e.mode}
          type="button"
          role="menuitemradio"
          aria-checked={e.mode === active}
          className={
            "bar-menu-item" +
            (e.mode === active ? " active" : "") +
            (e.pending ? " pending" : "")
          }
          /* Two ways to be unselectable, one mechanism: the native disabled
             button and its native tooltip (`.bar-menu-item:disabled` in
             explorer.css dims both alike). The spinner is the PENDING one's
             alone — an unavailable row keeps its own icon, because it is not
             waiting for anything and a spinner over a settled answer reads
             as a menu that never finishes loading. */
          disabled={e.pending || !!e.disabledReason}
          title={e.pending ? "Checking if this view applies…" : e.disabledReason}
          onClick={() => onPick(e.mode)}
        >
          <span className="bar-menu-item-icon">
            {e.pending ? <span className="mode-icon-spinner" /> : e.icon}
            <ModeDot entry={e} />
          </span>
          <span className="bar-menu-item-label">{modeTitle(e.mode)}</span>
        </button>
      ))}
    </div>,
    document.body
  );
}

// THE TABS-MODE SPLIT: which modes stand in the bar as segments, and which go
// behind "More". Up to three seats. Three modes fill them; a fourth turns the
// third seat into "More", holding the rest — so the strip never grows past
// three seats however long the list.
//
// Seat 1 is always the first mode. Seat 2 is the second unless `promoted`
// names a later one: a mode picked from More (or arriving active behind it,
// `promoteMode` below) takes seat 2, and the mode that sat there goes back
// into More. More lists what is left in list (registry) order, whatever was
// promoted.
export function splitModeEntries(
  entries: ModeMenuEntry[],
  promoted: string | null = null,
): {
  segments: ModeMenuEntry[];
  more: ModeMenuEntry[];
} {
  if (entries.length <= 3) return { segments: entries, more: [] };
  const [lead, ...rest] = entries;
  const second = rest.find((e) => e.mode === promoted) ?? rest[0];
  return { segments: [lead, second], more: rest.filter((e) => e !== second) };
}

// The promotion once `mode` is chosen — picked in the bar, or arriving as the
// active mode (a `_mode=` deep link): a mode behind More takes seat 2, so the
// active mode always stands as a segment and More is never the lit one. A mode
// already standing leaves the arrangement as it is: seat 2 KEEPS a promoted
// mode after the reader goes back to seat 1, so toggling between the two is
// one click each way and nothing moves under the cursor. Only another pick
// from More replaces it. Three modes or fewer: nothing to promote.
export function promoteMode(entries: ModeMenuEntry[], promoted: string | null, mode: string): string | null {
  return splitModeEntries(entries, promoted).more.some((e) => e.mode === mode) ? mode : promoted;
}

// The promotion as the control holds it: `mode` is seat 2's promoted mode;
// `pick` a mode picked from More whose switch has not landed yet, with
// `before` the promotion it displaced.
export interface ModePromotion {
  mode: string | null;
  pick: string | null;
  before: string | null;
}

export const NO_PROMOTION: ModePromotion = { mode: null, pick: null, before: null };

// A pick from More: it takes seat 2 AT ONCE — before the switch lands, so its
// segment carries the busy spinner — remembering what it displaced. Only a
// mode behind More that the switch will act on: a standing mode, or a pending
// or unavailable row, leaves the arrangement alone.
export function beginPromotion(entries: ModeMenuEntry[], p: ModePromotion, mode: string): ModePromotion {
  const entry = entries.find((e) => e.mode === mode);
  if (!entry || entry.pending || entry.disabledReason) return p;
  if (promoteMode(entries, p.mode, mode) === p.mode) return p;
  return { mode, pick: mode, before: p.mode };
}

// The promotion settled against this render's props:
//   * a promoted mode that has left the list is forgotten, so it cannot take
//     seat 2 again if it comes back later;
//   * a pick still switching (`busy` names it) holds seat 2, whatever the
//     still-active mode is — re-promoting that one would undo the pick;
//   * a pick that landed (it is the active mode now) simply stays;
//   * a pick whose switch went nowhere (refused, aborted: not busy, not
//     active) gives seat 2 back to what it displaced;
// and then, as always, an active mode behind More is promoted, so the active
// mode is a visible segment whenever no pick is in flight.
export function settlePromotion(
  entries: ModeMenuEntry[],
  p: ModePromotion,
  active: string,
  busy: string | null,
): ModePromotion {
  const listed = (m: string | null) => (m !== null && entries.some((e) => e.mode === m) ? m : null);
  const pick = listed(p.pick);
  const before = listed(p.before);
  if (pick !== null && active !== pick && busy === pick) return { mode: pick, pick, before };
  const mode = pick !== null && active !== pick ? before : listed(p.mode);
  return { mode: promoteMode(entries, mode, active), pick: null, before: null };
}

// WHICH WORDS A SEAT MAY WEAR — the worst case the view is picked against.
// In the roomy view seat 1 wears the first mode's name, seat 2 (four modes or
// more) any of the rest as promotion moves them in, seat 3 the third. In the
// compact view one seat wears a word, the active mode's, and that can be any
// seated mode's. Only the hidden ghosts (below) size their word slots by
// every candidate at once (names stacked in one grid cell,
// `.mode-menu-label`), so a pick never changes the VIEW; the visible
// segments hug their own word (owner, 2026-12-01: "make it fit the word and
// icon"), so the strip may narrow or widen by a word on a switch and the path
// box beside it takes up the difference.
export function modeSeatWords(entries: ModeMenuEntry[]): { seats: string[][]; compact: string[] } {
  const titles = entries.map((e) => modeTitle(e.mode));
  if (entries.length <= 3) return { seats: titles.map((t) => [t]), compact: titles };
  return { seats: [[titles[0]], titles.slice(1)], compact: titles };
}

// A ghost seat's word slot: every candidate name stacked in one grid cell, so
// it measures the widest.
function SeatWord({ words }: { words: string[] }) {
  return (
    <span className="mode-menu-label mode-tab-label">
      {words.map((w, i) => (
        <span key={i} className="mode-menu-label-ghost" aria-hidden="true">
          {w}
        </span>
      ))}
    </span>
  );
}

// THE VIEW LAST WORN, and on which page. A control that remounts on the same
// page (its bar rebuilt under it as the page's content swaps) comes back in
// it rather than stepping up from the dropdown again — a step up needs the
// hysteresis margin, so a fresh start could settle one view lower than the
// one it left, and the strip would change shape on a mode switch. One page,
// not a history: another page starts from the dropdown, as before. Memory
// only — nothing is stored.
let heldView: { page: string; view: ModeView } | null = null;

function heldModeView(page: string | undefined): ModeView {
  return page !== undefined && heldView?.page === page ? heldView.view : "menu";
}

// THE MODE SWITCHER IN TABS MODE — three views of one control, the widest the
// row can afford (pickModeView, listing/search-path-room.ts):
//
//   roomy    every segment icon + word, then "More ⌄" when there is one;
//   compact  only the ACTIVE segment keeps its word, the rest are their icon
//            (named by tooltip and aria-label), and "More" is its caret alone;
//   menu     the dropdown above, unchanged.
//
// The width comes out of the PATH, and only out of the part of it nobody is
// using: the box's resting crumbs rarely fill it, and the switcher takes the
// widest view that still leaves the whole path showing. When even the compact
// strip would cut the path, the dropdown comes back and the row is today's.
//
// Measured, not guessed: both strips are drawn once more as hidden ghosts
// (.mode-tabs-ghosts), so each view's width is a number on screen whichever
// view is showing — its worst case over the page's modes (modeSeatWords), so
// neither the active mode nor a promotion changes it. The level starts at the
// dropdown (or the view last worn on this page, `heldView`) and is picked in a
// layout effect, so the first painted frame already wears the chosen view;
// later changes (a resize, a new path, the box opening and closing) are picked
// in the observers and flushed synchronously, before the next paint.
//
// The active segment wears a neutral grey fill, the segments cut the
// dropdown's own bordered plate edge to edge with hairline dividers — the
// Tasks page's view switcher's look. The active mode always stands as a segment (`promoteMode`),
// so "More" is never lit. The arrangement is this control's state, keyed by
// `page`: another file or folder starts from the list order again.
function ModeTabs({ entries, active, busy, onSelect, page }: ModeMenuProps) {
  // Two anchors: the dropdown's own, growing rightwards from its trigger as it
  // always has, and More's — right-anchored, because More is a narrow trigger
  // at the bar's right end and a menu grown rightwards from it would run off
  // the window.
  const { pos, rootRef, popupRef, toggle, close, backdrop } = useMenuAnchor();
  const moreMenu = useMenuAnchor("right");
  const [view, setView] = useState<ModeView>(() => heldModeView(page));
  const viewRef = useRef<ModeView>(view);
  const roomyRef = useRef<HTMLSpanElement | null>(null);
  const compactRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (page !== undefined) heldView = { page, view };
  }, [page, view]);

  // The promotion, settled against this render's props (settlePromotion)
  // during render — React's "adjusting state on a prop change" — so a mode
  // arriving active behind More is promoted before anything paints; a new
  // page starts over.
  const [promotion, setPromotion] = useState<ModePromotion & { page: string | undefined }>({
    page,
    ...NO_PROMOTION,
  });
  const settled = settlePromotion(entries, promotion.page === page ? promotion : NO_PROMOTION, active, busy ?? null);
  if (
    promotion.page !== page ||
    promotion.mode !== settled.mode ||
    promotion.pick !== settled.pick ||
    promotion.before !== settled.before
  ) {
    setPromotion({ page, ...settled });
  }
  const promoted = settled.mode;
  const { segments, more } = splitModeEntries(entries, promoted);
  const words = modeSeatWords(entries);

  // Re-picks against the row as laid out right now. `sync` for the observers:
  // their updates would otherwise land a frame late, after the old view painted.
  const evaluateRef = useRef<(sync: boolean) => void>(() => {});
  evaluateRef.current = (sync) => {
    const root = rootRef.current;
    const bar = root?.closest<HTMLElement>("#breadcrumb");
    if (!root || !bar || !roomyRef.current || !compactRef.current) return;
    // A HIDDEN TAB (its frame `display: none`) reads every width as 0: hold
    // the view it had, so it comes back wearing it rather than the dropdown.
    if (bar.clientWidth === 0) return;
    const room = measurePathRoom(bar);
    // No resting path to read (the box is open, or the path is being edited):
    // hold the current view rather than guess.
    if (room === null) return;
    const next = pickModeView(
      {
        roomy: roomyRef.current.getBoundingClientRect().width,
        compact: compactRef.current.getBoundingClientRect().width,
      },
      root.getBoundingClientRect().width + room,
      viewRef.current,
    );
    if (next === viewRef.current) return;
    viewRef.current = next;
    // A popup anchored to a trigger that is about to change shape would be
    // anchored to nothing.
    const apply = () => {
      close();
      moreMenu.close();
      setView(next);
    };
    if (sync) flushSync(apply);
    else apply();
  };

  const shown = modeMenuShown(entries, active);
  const entriesKey = entries
    .map((e) => e.mode + (e.pending ? "?" : "") + (e.disabledReason ? "!" : ""))
    .join(",");
  useLayoutEffect(() => {
    if (shown) evaluateRef.current(false);
  }, [shown, entriesKey, active, view]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const bar = root?.closest<HTMLElement>("#breadcrumb");
    if (!shown || !root || !bar) return;
    const run = () => evaluateRef.current(true);
    const ro = new ResizeObserver(run);
    ro.observe(bar);
    ro.observe(root);
    if (roomyRef.current) ro.observe(roomyRef.current);
    if (compactRef.current) ro.observe(compactRef.current);
    // The path itself: crumbs mount and unmount as the box rests and opens,
    // change with the path, and the box's own reservations ride inline style.
    const mo = new MutationObserver(run);
    mo.observe(bar, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [shown, rootRef]);

  if (!shown) return null;

  const busyMode = busy ?? null;
  const activeMode = entries.some((e) => e.mode === active) ? active : undefined;
  const moreWord = `${more.length} more`;
  const moreViews = `${more.length} more views`;
  const pick = (mode: string) => {
    close();
    moreMenu.close();
    // A pick from More takes seat 2 now, not when the page has switched: the
    // segment is there to carry the busy spinner meanwhile (beginPromotion:
    // never for a pending or unavailable row).
    const next = beginPromotion(entries, settled, mode);
    if (next !== settled) setPromotion({ page, ...next });
    onSelect(mode);
  };
  // ONE TAB STOP for the segments (roving tabindex, as the app's other radio
  // groups — ScheduleTaskViews `onRadioKey`): the checked one, else the first
  // that can be pressed (nothing is active); Tab then goes on to More.
  const usable = (e: ModeMenuEntry) => !e.pending && !e.disabledReason;
  const tabStop = segments.find((e) => e.mode === active && usable(e))?.mode ?? segments.find(usable)?.mode;
  // The arrows walk the segments and the walk wraps; Home/End jump. FOCUS
  // ONLY, as `onRadioKey`: every pick swaps the page's frame, so arrowing
  // across three modes would load three views nobody asked for — the pick
  // stays on Space/Enter, which a <button> gives for nothing.
  const onSegmentKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const group = e.currentTarget.parentElement;
    if (!group) return;
    const rows = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
    const at = rows.indexOf(e.currentTarget);
    if (at < 0) return;
    e.preventDefault();
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? rows.length - 1
          : e.key === "ArrowLeft" || e.key === "ArrowUp"
            ? (at - 1 + rows.length) % rows.length
            : (at + 1) % rows.length;
    rows[next]?.focus();
  };

  return (
    <div
      className="mode-menu"
      ref={(el) => {
        rootRef.current = el;
        moreMenu.rootRef.current = el;
      }}
    >
      {view === "menu" ? (
        <ModeMenuTrigger entries={entries} active={active} busy={busy} open={pos !== null} onClick={toggle} />
      ) : (
        <div className="mode-tabs">
          <div className="mode-tabs-group" role="radiogroup" aria-label="View mode">
            {segments.map((e, i) => {
              const isActive = e.mode === active;
              const word = view === "roomy" || isActive;
              const name = modeTitle(e.mode);
              return (
                <button
                  key={e.mode}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  aria-label={word ? undefined : withDot(name, e)}
                  className={"bar-ctl mode-tab" + (word ? "" : " bar-ctl-icon") + (isActive ? " active" : "")}
                  tabIndex={e.mode === tabStop ? 0 : -1}
                  onKeyDown={onSegmentKey}
                  disabled={e.pending || !!e.disabledReason}
                  title={e.pending ? "Checking if this view applies…" : (e.disabledReason ?? (word ? undefined : name))}
                  onClick={() => pick(e.mode)}
                >
                  <span className="mode-menu-icon">
                    {e.pending || e.mode === busyMode ? <span className="mode-icon-spinner" /> : e.icon}
                    <ModeDot entry={e} />
                  </span>
                  {/* The segment hugs its own icon and word (owner, 2026-12-01:
                      "make it fit the word and icon"); only the ghosts below
                      reserve the worst case, to pick the view. */}
                  {word && <span className="mode-tab-label">{name}</span>}
                </button>
              );
            })}
          </div>
          {more.length > 0 && (
            <button
              type="button"
              className={"bar-ctl mode-tab mode-tab-more" + (view === "compact" ? " bar-ctl-icon" : "")}
              aria-haspopup="menu"
              aria-expanded={moreMenu.pos !== null}
              aria-label={withDot(moreViews, worstDot(more))}
              title={view === "compact" ? moreViews : undefined}
              onClick={moreMenu.toggle}
            >
              {/* "<N> more": how many modes its menu holds — the same count
                  whatever is promoted, so the word never changes width. */}
              {view === "roomy" && <span className="mode-tab-label">{moreWord}</span>}
              {/* One slot for the caret and the busy spinner, the same width
                  in the ghost, so a switch to a mode behind More does not
                  widen the button past what was measured. */}
              <span className="mode-tab-caret">
                {busyMode !== null && more.some((e) => e.mode === busyMode) ? (
                  <span className="mode-icon-spinner" />
                ) : (
                  <CaretIcon open={moreMenu.pos !== null} />
                )}
                <ModeDot entry={worstDot(more)} />
              </span>
            </button>
          )}
        </div>
      )}
      {/* The two strips' widths, drawn where nobody sees them: hidden, out of
          flow, hanging leftwards from the control so they never widen the
          page. Spans in the segments' own classes and word slots, so they
          measure what the buttons would, worst case. */}
      <span className="mode-tabs-ghosts" aria-hidden="true">
        <ModeTabsGhost innerRef={roomyRef} words={words} moreWord={more.length > 0 ? moreWord : null} compact={false} />
        <ModeTabsGhost innerRef={compactRef} words={words} moreWord={more.length > 0 ? moreWord : null} compact />
      </span>
      {backdrop}
      {moreMenu.backdrop}
      {pos && (
        <ModeMenuPopup popupRef={popupRef} pos={pos} entries={entries} active={activeMode} onPick={pick} />
      )}
      {moreMenu.pos && (
        <ModeMenuPopup
          popupRef={moreMenu.popupRef}
          pos={moreMenu.pos}
          entries={more}
          active={activeMode}
          onPick={pick}
        />
      )}
    </div>
  );
}

// One view's strip at its worst-case width: every seat's word slot sized by
// all its candidates (roomy), or ONE seat worded with every seated mode's name
// and the rest their icon (compact — which seat it is changes nothing, the
// icon seats are one width). The icon slot is a fixed 16px, so an empty one
// measures the same as a filled one.
function ModeTabsGhost({
  innerRef,
  words,
  moreWord,
  compact,
}: {
  innerRef: MutableRefObject<HTMLSpanElement | null>;
  words: { seats: string[][]; compact: string[] };
  moreWord: string | null;
  compact: boolean;
}) {
  return (
    <span className="mode-tabs" ref={innerRef} data-view={compact ? "compact" : "roomy"}>
      <span className="mode-tabs-group">
        {words.seats.map((seat, i) => {
          const word = !compact || i === 0;
          return (
            <span key={i} className={"bar-ctl mode-tab" + (word ? "" : " bar-ctl-icon")}>
              <span className="mode-menu-icon" />
              {word && <SeatWord words={compact ? words.compact : seat} />}
            </span>
          );
        })}
      </span>
      {moreWord !== null && (
        <span className={"bar-ctl mode-tab mode-tab-more" + (compact ? " bar-ctl-icon" : "")}>
          {!compact && <span className="mode-tab-label">{moreWord}</span>}
          <span className="mode-tab-caret">
            <CaretIcon open={false} />
          </span>
        </span>
      )}
    </span>
  );
}

// One vocabulary for every menu in the explorer: the bars' `⋮` rows are
// ContextMenu's MenuItem, so a list built once (the folder menu, bar-menus'
// entryMenu) renders in this dropdown and in a right-click <ContextMenu>
// without conversion. `icon` is the same 16px slot the mode rows use
// (.bar-menu-item-icon) — a menu is all-or-nothing about icons in practice, so
// a caller either gives every item one or none. `disabled` + `title` is a row
// listed but not clickable with the reason as the native tooltip: a row that
// vanishes while its precondition is unmet reads as a menu that changes shape,
// a dimmed row as the same menu with one thing unavailable right now.
// `submenu` opens a flyout to the row's LEFT (the kebab sits at the bar's
// right edge) on hover or click — the menus' one nested row, "Open in ▸",
// works in the kebab exactly as in the right-click.
export type OverflowItem = MenuItem;
export type OverflowEntry = MenuEntry;

// THE PATH `···`/`⋮` IS GONE from this module. It held the two low-frequency
// one-shots every view OF A PATH offers (reveal, copy path), and it had two
// homes: the crumb bar for a file/preview and the
// listing's own search row for a folder.
//
// Both callers took the items somewhere better. The folder's are in THE FOLDER
// MENU (lib/bar-menus' entryMenu) — one list that the listing's kebab, its
// background right-click and the crumb bar's right-click all open. The file's
// are in the CRUMB BAR'S RIGHT-CLICK MENU (Breadcrumb's onBarContextMenu, items
// from lib/bar-menus), which is where the hand goes first on a bar and where
// they cost no chrome at all — and which is also how Rename, missing from the
// four-item dropdown, joined them.
//
// `OverflowMenu` below stays: the file preview's crumb bar uses it as THE kebab for
// the file menu (bar-menus' entryMenu: the app-level rows with the file's
// own), and the folder listing's search row uses it for the folder menu.

// How long the pointer rests on a row before the flyout opens (or, leaving for
// a sibling, before the open one closes) — ContextMenu's HOVER_INTENT_MS, so a
// diagonal trip from the trigger into the flyout clips the rows in between
// without flickering it shut, exactly as in the right-click.
const FLYOUT_HOVER_MS = 120;

// Where the keyboard goes in the kebab's flyout ("Open in ▸", opened to the
// LEFT): toward it (←, Enter, Space) opens and enters it; away from it (→,
// Escape) closes the flyout ALONE and hands the focus back to its trigger.
// Pure, so the key map is testable without a DOM.
export function flyoutTriggerKey(key: string): "enter" | "close" | null {
  if (key === "ArrowLeft" || key === "Enter" || key === " ") return "enter";
  if (key === "ArrowRight") return "close";
  return null;
}
export function flyoutPopupKey(
  key: string,
  at: number,
  count: number,
): { focus: number } | "close" | null {
  if (key === "Escape" || key === "ArrowRight") return "close";
  if (count === 0) return null;
  if (key === "ArrowDown") return { focus: (at + 1) % count };
  if (key === "ArrowUp") return { focus: at <= 0 ? count - 1 : at - 1 };
  if (key === "Home") return { focus: 0 };
  if (key === "End") return { focus: count - 1 };
  return null;
}

// The kebab's one flyout. KEYED BY THE TRIGGER'S LABEL, not its row index:
// the caller rebuilds `items` every render and an async answer (the app rows)
// can land while the flyout is up, shifting every index under it — an
// index-keyed flyout then vanished or hung under the wrong row.
function useFlyout(menuOpen: boolean) {
  const [sub, setSub] = useState<{ label: string; items: MenuEntry[] | null } | null>(null);
  const seq = useRef(0);
  const timer = useRef<number | null>(null);
  // Set when the keyboard opened it: the first enabled row takes the focus as
  // soon as the loader answers.
  const focusFirst = useRef(false);
  const popupRef = useRef<HTMLDivElement | null>(null);

  const cancelHover = () => {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
  };
  const shut = () => {
    cancelHover();
    seq.current++;
    focusFirst.current = false;
    setSub(null);
  };
  const load = (item: MenuItem) => {
    const n = ++seq.current;
    setSub({ label: item.label, items: null });
    item.submenu!().then(
      (rows) => n === seq.current && setSub({ label: item.label, items: rows }),
      () => n === seq.current && setSub({ label: item.label, items: [{ label: "Failed to load", disabled: true }] }),
    );
  };

  // The kebab closed (or unmounted): no flyout, no late loader answer, no
  // pending hover open — refs and a setter only, so nothing to depend on.
  useEffect(() => {
    if (menuOpen) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    seq.current++;
    focusFirst.current = false;
    setSub(null);
  }, [menuOpen]);
  useEffect(
    () => () => {
      seq.current++;
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const rows = () =>
    Array.from(popupRef.current?.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)") ?? []);
  useEffect(() => {
    if (!focusFirst.current || !sub || sub.items === null) return;
    focusFirst.current = false;
    rows()[0]?.focus({ preventScroll: true });
  }, [sub]);

  const isOpen = (label: string) => sub?.label === label;
  return {
    items: sub?.items ?? null,
    popupRef,
    cancelHover,
    isOpen,
    hoverTrigger: (item: MenuItem) => {
      cancelHover();
      if (isOpen(item.label)) return;
      timer.current = window.setTimeout(() => {
        timer.current = null;
        load(item);
      }, FLYOUT_HOVER_MS);
    },
    // A plain row: the open flyout closes once the pointer rests here.
    hoverOther: () => {
      cancelHover();
      if (!sub) return;
      timer.current = window.setTimeout(() => {
        timer.current = null;
        shut();
      }, FLYOUT_HOVER_MS);
    },
    // A click on the trigger toggles: it opens at once (not waiting out the
    // hover window) and a second click shuts it.
    clickTrigger: (item: MenuItem) => {
      if (isOpen(item.label)) shut();
      else {
        cancelHover();
        load(item);
      }
    },
    triggerKey: (e: ReactKeyboardEvent<HTMLButtonElement>, item: MenuItem) => {
      const act = flyoutTriggerKey(e.key);
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      if (act === "close") {
        if (isOpen(item.label)) shut();
        return;
      }
      cancelHover();
      if (isOpen(item.label) && sub?.items !== null) {
        rows()[0]?.focus({ preventScroll: true });
        return;
      }
      focusFirst.current = true;
      if (!isOpen(item.label)) load(item);
    },
    // Inside the flyout. Escape stops here — the menu's own Escape (document
    // listener, useMenuAnchor) would close the whole kebab.
    popupKey: (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const list = rows();
      const act = flyoutPopupKey(e.key, list.indexOf(document.activeElement as HTMLButtonElement), list.length);
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      if (act === "close") {
        const trigger = popupRef.current?.previousElementSibling as HTMLElement | null;
        shut();
        trigger?.focus({ preventScroll: true });
        return;
      }
      list[act.focus]?.focus({ preventScroll: true });
    },
  };
}

// `⋮` menu for the bars. Renders nothing when it has no items, so a caller can
// pass a conditional list without guarding the control itself.
export function OverflowMenu({
  items,
  title = "More actions",
  badge,
}: {
  items: OverflowEntry[];
  title?: string;
  // Something pinned to the trigger's corner — the App Doctor's status dot,
  // whose whole job is to be seen without a click. A dot that only shows on a
  // row inside a closed menu is a dot nobody sees.
  badge?: ReactNode;
}) {
  const { pos, rootRef, popupRef, toggle, close, backdrop } = useMenuAnchor("right");
  const open = pos !== null;
  const flyout = useFlyout(open);
  if (items.length === 0) return null;
  return (
    <div className="bar-overflow" ref={rootRef}>
      <button
        type="button"
        className="bar-ctl bar-ctl-icon"
        aria-haspopup="menu"
        aria-expanded={pos !== null}
        aria-label={title}
        title={title}
        // Don't take focus on mouse-down. In the crumb bar this menu sits
        // beside a path field that closes on blur: stealing focus would close
        // it, reflow the strip under the pointer, and the mouse-up would land
        // somewhere else — the button would be unclickable for as long as the
        // field is open. Keyboard focus is unaffected.
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
      >
        <EllipsisIcon />
        {badge && <span className="bar-overflow-badge">{badge}</span>}
      </button>
      {backdrop}
      {pos &&
        createPortal(
        <div
          ref={popupRef}
          className="bar-menu-popup bar-overflow-popup"
          role="menu"
          aria-label={title}
          style={{ top: pos.top, left: pos.left, right: pos.right }}
        >
          {items.map((item, i) =>
            item === "separator" ? (
              <div key={"sep" + i} className="bar-menu-sep" role="separator" />
            ) : (
              item.submenu ? (
                <div key={item.label} className="bar-menu-subrow">
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={flyout.isOpen(item.label)}
                    className={"bar-menu-item" + (flyout.isOpen(item.label) ? " open" : "")}
                    disabled={item.disabled}
                    title={item.title}
                    onMouseEnter={() => flyout.hoverTrigger(item)}
                    onClick={() => flyout.clickTrigger(item)}
                    onKeyDown={(e) => flyout.triggerKey(e, item)}
                  >
                    {item.icon && <span className="bar-menu-item-icon">{item.icon}</span>}
                    <span className="bar-menu-item-label">{item.label}</span>
                    <span className="context-menu-arrow">›</span>
                  </button>
                  {flyout.isOpen(item.label) && (
                    <div
                      ref={flyout.popupRef}
                      className="bar-menu-popup bar-menu-subpopup"
                      role="menu"
                      aria-label={item.label}
                      onMouseEnter={flyout.cancelHover}
                      onKeyDown={flyout.popupKey}
                    >
                      {flyout.items === null ? (
                        <button type="button" className="bar-menu-item" disabled>
                          Loading…
                        </button>
                      ) : (
                        flyout.items.map((s, j) =>
                          s === "separator" ? (
                            <div key={"sep" + j} className="bar-menu-sep" role="separator" />
                          ) : (
                            <button
                              key={s.label}
                              type="button"
                              role="menuitem"
                              className="bar-menu-item"
                              disabled={s.disabled}
                              title={s.title}
                              onClick={() => {
                                close();
                                s.onClick?.();
                              }}
                            >
                              {s.icon && <span className="bar-menu-item-icon">{s.icon}</span>}
                              <span className="bar-menu-item-label">{s.label}</span>
                            </button>
                          )
                        )
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className="bar-menu-item"
                  disabled={item.disabled}
                  title={item.title}
                  onMouseEnter={flyout.hoverOther}
                  onClick={() => {
                    close();
                    item.onClick?.();
                  }}
                >
                  {item.icon && <span className="bar-menu-item-icon">{item.icon}</span>}
                  <span className="bar-menu-item-label">{item.label}</span>
                  {item.trailing && <span className="bar-menu-item-trailing">{item.trailing}</span>}
                </button>
              )
            )
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
