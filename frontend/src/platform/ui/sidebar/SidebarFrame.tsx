// Shared sidebar chassis: brand row (logo + owner-supplied title), draggable
// width, collapse strip, and the resize handle. Owns NO body — each
// sub-app (and the shell itself) renders its own sidebar by composing this
// frame with its own sections, so the platform stays ignorant of bookmarks,
// recents, and app lists. Width/collapsed state is shared across all owners
// (platform/lib/sidebarstate): switching sub-apps must not jump the layout.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import PanelIcon from "@platform/ui/PanelIcon";
import { PANE_SLIDE_MS } from "@platform/lib/pane-presence";
import { FusedMark } from "@platform/ui/FusedMark";
import { navigateUrl } from "@platform/lib/router";
import { takeNewTabClick } from "@platform/lib/workspace-bridge";
import {
  getSidebarState,
  saveSidebarState,
  setSidebarState,
  toggleSidebarCollapsed,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  type SidebarState,
} from "@platform/lib/sidebarstate";
import { reopenWidth, resizeWidth } from "@platform/lib/panel-drag";
import { useSidebarState } from "@platform/lib/hooks";
import { activateHow, sidebarDoorProps, useSidebarDoor, type SidebarRailDoor } from "./sidebar-doors";

export type { SidebarRailDoor } from "./sidebar-doors";

/** One icon on the collapsed rail, and it is always a DESTINATION: click
    navigates there and the rail STAYS collapsed — only the chevron expands.
    One dialect on purpose. The explorer's rail briefly spoke a second one
    (section icons that expanded the frame and revealed Recents/Bookmarks),
    so what a rail click did depended on the route; every owner's icons now
    behave like the shell's. The frame stays ignorant of what the icons
    mean — owners describe them here. */
export interface SidebarRailItem {
  key: string;
  /** Tooltip + accessible name; the rail shows only the icon. */
  label: string;
  icon: React.ReactNode;
  /** Navigate here on click. Highlights as active on exact pathname match,
      like NavItem. Still set even when `onClick` overrides the click, so
      middle-click/copy-link keeps working. Left out, the item is an ACTION
      (the Search row's launcher panel): a native <button> running `onClick`,
      no link semantics. */
  href?: string;
  /** Overrides the click instead of navigating to `href` — for a rail icon
      that opens a menu (e.g. Settings) rather than going straight to a page.
      Receives the anchor so the caller can anchor a popover off its rect. */
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
  /** Hairline above this item — a group boundary, mirroring the expanded
      sidebar's headings. */
  dividerBefore?: boolean;
  /** Set on the FIRST item of a bottom-pinned cluster (the shell's
      favourite doors, or its settings list) — pushes it and everything after
      to the rail's bottom edge. On a `scrolls` item it also starts a scroll
      box of its own, with the push (and divider) outside that box. */
  pinBottom?: boolean;
  /** Part of the rail's SCROLLING middle (the shell's project + pinned
      bookmark doors): consecutive `scrolls` items share one overflow box, so
      a long desk on a short window scrolls inside the rail instead of pushing
      the pinBottom cluster off screen. */
  scrolls?: boolean;
  /** Override the exact-pathname highlight, mirroring NavItem's `active` —
      for icons that are "home" to a family of routes. */
  active?: boolean;
  /** A mark ON the icon — the collapsed rail's only way to say anything about
      the page behind it, since there is no label to hang a count on (the
      shell's Tasks dot). Drawn inside the button, which is the positioned
      ancestor it resolves against; the frame never says what it means. */
  badge?: React.ReactNode;
  /** A HOVER CARD BEHIND THE ICON (the shell's "Left sidebar preview",
      shell/left-rail): the owner's pointer, focus and key handlers and
      attributes for the icon, run beside the frame's own. The frame stays
      ignorant of what the card is; left out, the icon is exactly what it
      always was. */
  door?: SidebarRailDoor;
  /** A right-click menu of the icon's own (the shell's canvas doors: the
      expanded row's menu). The door's own right-click runs first. */
  onContextMenu?: (e: React.MouseEvent<HTMLElement>) => void;
}

/** The rail's items as runs of equal `scrolls`, in order — a scrolling run
    becomes one overflow box, the rest render flat. */
export function railRuns(
  rail: SidebarRailItem[]
): { scrolls: boolean; items: SidebarRailItem[] }[] {
  const runs: { scrolls: boolean; items: SidebarRailItem[] }[] = [];
  for (const item of rail) {
    const scrolls = !!item.scrolls;
    const last = runs[runs.length - 1];
    if (last && last.scrolls === scrolls && !item.pinBottom) last.items.push(item);
    else runs.push({ scrolls, items: [item] });
  }
  return runs;
}

/** The rail's own tooltip (`.sidebar-rail-tip`): the label beside the icon,
    fixed-positioned so the scrolling middle's overflow box cannot clip it, and
    quick — the native `title` takes a second to appear, and a column of
    unlabelled icons is exactly where that second is felt. */
interface RailTip {
  show: (label: string, el: HTMLElement) => void;
  hide: () => void;
}

/** The push and hairline an item asks for above itself. */
function renderRailLead(item: SidebarRailItem) {
  return (
    <>
      {item.pinBottom && <span className="sidebar-rail-flex" aria-hidden="true" />}
      {item.dividerBefore && <span className="sidebar-rail-sep" aria-hidden="true" />}
    </>
  );
}

/** `bare`: the lead was already drawn outside this item's scroll box. */
function renderRailItem(item: SidebarRailItem, tip: RailTip, bare = false) {
  const door = item.door;
  // The tooltip, unless the icon's card speaks for it (`quietTip`).
  const showTip = (el: HTMLElement) => {
    if (!door?.quietTip) tip.show(item.label, el);
  };
  const onFocus = (e: React.FocusEvent<HTMLElement>) => {
    showTip(e.currentTarget);
    door?.onFocus?.(e);
  };
  const onBlur = (e: React.FocusEvent<HTMLElement>) => {
    tip.hide();
    door?.onBlur?.(e);
  };
  const railMenu = (e: React.MouseEvent<HTMLElement>) => {
    tip.hide();
    door?.onContextMenu?.(e);
    item.onContextMenu?.(e);
  };
  return (
    <React.Fragment key={item.key}>
      {!bare && renderRailLead(item)}
      {item.href === undefined ? (
        <button
          type="button"
          className={"sidebar-rail-btn" + (item.active ? " active" : "")}
          aria-label={item.label}
          {...sidebarDoorProps(door)}
          {...(item.onContextMenu ? { onContextMenu: railMenu } : {})}
          onMouseEnter={(e) => showTip(e.currentTarget)}
          onMouseLeave={tip.hide}
          onFocus={onFocus}
          onBlur={onBlur}
          onClick={(e) => {
            tip.hide();
            // The door took the click (its card came up instead).
            if (door?.onActivate?.(activateHow(e)) === true) return;
            item.onClick?.(e);
          }}
        >
          {item.icon}
          {item.badge}
        </button>
      ) : (
        <a
          href={item.href}
          className={
            "sidebar-rail-btn" +
            ((item.active ?? location.pathname === item.href) ? " active" : "")
          }
          aria-label={item.label}
          {...sidebarDoorProps(door)}
          {...(item.onContextMenu ? { onContextMenu: railMenu } : {})}
          onMouseEnter={(e) => showTip(e.currentTarget)}
          onMouseLeave={tip.hide}
          onFocus={onFocus}
          onBlur={onBlur}
          onClick={(e) => {
            tip.hide();
            // ⌘-click in a workspace: a new tab of the host (§56 WS-51).
            if (takeNewTabClick(e, item.href!)) return;
            e.preventDefault();
            if (door?.onActivate?.(activateHow(e)) === true) return;
            if (item.onClick) item.onClick(e);
            else navigateUrl(item.href!);
          }}
        >
          {item.icon}
          {item.badge}
        </a>
      )}
    </React.Fragment>
  );
}

export interface SidebarFrameProps {
  /** Brand text next to the cube mark — names the owning context. */
  title: string;
  /** Where the brand click lands; the front door of the owning app. */
  homeHref?: string;
  /** Section icons for the collapsed rail. Optional — a sidebar without them
      collapses to just the expand control. */
  rail?: SidebarRailItem[];
  children: React.ReactNode;
  /**
   * Does a COLLAPSE tuck its contents away, or simply swap to the rail?
   *
   * The tuck arrived with the task side peek (which collapses this panel on the
   * reader's behalf) and is part of what that feature's flag turns off. Platform
   * may not read a shell pref, so the shell's own sidebar hands the answer down.
   */
  tuckOnCollapse?: boolean;
  /** The sidebar's element (`nav#sidebar`, collapsed to its rail or
      expanded — one node in both states) as it comes and goes. The shell's
      hover cards stand beside it (shell/left-rail). Pass a STABLE function:
      a new one each render is called with null and the element again. */
  onRailEl?: (el: HTMLElement | null) => void;
  /** RAIL ONLY (the shell's workspace host, owner 2026-12-03: "we cannot
      expand the sidebar, it will always be left rail"): the rail whatever
      the saved collapsed state says, with no expand control, no seam to drag
      and no tuck; `railHead` stands where the expand control stood, and the
      item column never scrolls — its owner fits it (`onRailSpace`) and
      anything past the bottom edge is clipped. */
  railOnly?: boolean;
  /** The rail's top item in `railOnly` (the shell's Fused mark: Home), on
      the expand control's line, above the item column's hairline. */
  railHead?: SidebarRailItem;
  /** The height (px) the rail's item column has to fill — its content box,
      measured before paint and again on every resize (only when the whole
      pixel changes) — so a `railOnly` owner can hand it only as many icons
      as fit. Called per frame of a resize drag: keep it cheap. */
  onRailSpace?: (px: number) => void;
}

// A plain sidebar nav row: highlights on exact pathname match, navigates
// in-shell, keeps href for middle-click/copy-link.
export function NavItem({
  href,
  label,
  icon,
  id,
  extra,
  trailing,
  active,
  title,
  onClick,
  doorKey,
}: {
  /** The row's key among the sidebar's hover cards (sidebar-doors): the
      owner's hooks for it, if it offers any. */
  doorKey?: string;
  /** Left out, the row is an ACTION: a native <button> running `onClick`. */
  href?: string;
  label: string;
  icon: React.ReactNode;
  id?: string;
  /** The row's tooltip — the sentence the rail's badge would carry, for a
      state that has words but no mark (the Bots row's "1 error"). */
  title?: string;
  /** A mark ON the icon (the Settings row's resident-model dot). */
  extra?: React.ReactNode;
  /** Content AFTER the label, pushed to the row's trailing edge — where a count
      or a status readout goes once there is a label for it to belong to. The
      expanded sidebar's answer to the rail's `badge`: same fact, stated in
      words rather than as a dot, because here there is room for words. */
  trailing?: React.ReactNode;
  /** Override the exact-pathname highlight — for entries that are "home" to a
      whole family of routes (the global sidebar's Explorer row is active on
      every fs-path/panel/tab route, not just /explorer itself). */
  active?: boolean;
  /** The rail item's `onClick`, for a row that summons something rather
      than going to a page (the Search row's launcher panel) — with no `href`
      it renders a <button>. */
  onClick?: () => void;
}) {
  const door = useSidebarDoor(doorKey);
  const tip = door?.quietTip ? undefined : title || undefined;
  if (href === undefined) {
    return (
      <button
        type="button"
        id={id}
        title={tip}
        className={"sidebar-item" + (active ? " active" : "")}
        {...sidebarDoorProps(door)}
        onClick={(e) => {
          if (door?.onActivate?.(activateHow(e)) === true) return;
          onClick?.();
        }}
      >
        <span className="icon">
          {icon}
          {extra}
        </span>{" "}
        {label}
        {trailing && <span className="sidebar-item-trail">{trailing}</span>}
      </button>
    );
  }
  return (
    <a
      href={href}
      id={id}
      title={tip}
      className={"sidebar-item" + ((active ?? location.pathname === href) ? " active" : "")}
      {...sidebarDoorProps(door)}
      onClick={(e) => {
        // ⌘-click in a workspace: a new tab of the host (§56 WS-51).
        if (takeNewTabClick(e, href)) return;
        e.preventDefault();
        if (door?.onActivate?.(activateHow(e)) === true) return;
        if (onClick) onClick();
        else navigateUrl(href);
      }}
    >
      <span className="icon">
        {icon}
        {extra}
      </span>{" "}
      {label}
      {trailing && <span className="sidebar-item-trail">{trailing}</span>}
    </a>
  );
}

/** How long the expanded panel is held while it tucks away — `--dur-panel`,
 *  the width transition it has to outlast (styles/sidebar.css). */
const SIDEBAR_TUCK_MS = PANE_SLIDE_MS;

export function SidebarFrame({
  title,
  homeHref = "/apps",
  rail,
  children,
  tuckOnCollapse = false,
  onRailEl,
  railOnly = false,
  railHead,
  onRailSpace,
}: SidebarFrameProps) {
  // Sidebar chrome: draggable width + collapsed flag, persisted once per
  // gesture (drag end / toggle), not per mousemove. The state lives in the
  // shared store (platform/lib/sidebarstate) rather than here so that a
  // remount — every sub-app composes its own frame — inherits the live layout
  // instead of re-reading the persisted one.
  const { width: sidebarWidth, collapsed: savedCollapsed } = useSidebarState();
  // Rail only: collapsed whatever is saved (the store reads a host's as
  // collapsed too — platform/lib/sidebarstate — this is the frame's own
  // guarantee of the same).
  const sidebarCollapsed = railOnly || savedCollapsed;
  // THE TUCK. Collapsing used to CLIP: the rail and the expanded panel are two
  // different subtrees (see the collapsed branch below), swapped the instant
  // the flag flips, so the 200ms the nav spends narrowing to 48px showed the
  // RAIL already in place with `overflow-x: hidden` cutting it — a width
  // animation with nothing animating inside it.
  //
  // So the panel HOLDS ITS EXPANDED CONTENTS for the length of that transition
  // and slides them out under a fade (`#sidebar.sidebar-tucking`, styles/
  // sidebar.css), then swaps. Notion's own collapse, and the reason it reads as
  // the panel going away rather than as the window eating it
  // (.claude-design/task-side-peek/design.md, Make-room rule 2 — the peek
  // collapses the sidebar on the reader's behalf, which is exactly when a clip
  // is most jarring because nobody asked for it).
  //
  // COLLAPSE ONLY. Expanding already animates: the panel widens while the
  // newly-mounted rows fade in on `sidebar-content-in`, which is the same
  // motion in reverse and needs no holding.
  //
  // BEHIND THE SIDE PEEK'S FLAG (`tuckOnCollapse`, handed down from the shell's
  // own sidebar): the tuck arrived with that feature — the peek collapses this
  // panel on the reader's behalf, which is when a clip is most jarring because
  // nobody asked for it — and a reader who has opted out gets the collapse they
  // have always had. Platform may not read a shell pref, so the answer is a
  // prop rather than an import.
  const [tucking, setTucking] = useState(false);
  const wasCollapsed = useRef(sidebarCollapsed);
  // A LAYOUT effect, so the tuck's start and the width transition land in the
  // same paint: a passive effect would show one frame of the panel still
  // expanded and the collapse would begin a frame behind the side peek that
  // asked for it.
  useLayoutEffect(() => {
    // (A rail-only frame never collapses: it is born collapsed.)
    const collapsing = tuckOnCollapse && sidebarCollapsed && !wasCollapsed.current && !railOnly;
    wasCollapsed.current = sidebarCollapsed;
    if (!collapsing) {
      setTucking(false);
      return;
    }
    setTucking(true);
    const t = setTimeout(() => setTucking(false), SIDEBAR_TUCK_MS);
    return () => clearTimeout(t);
  }, [sidebarCollapsed, tuckOnCollapse, railOnly]);
  // NO ENTRANCE AT BOOT (owner, 2026-12-03: "when I turn the flag on/off it
  // flickers"). `sidebar-content-in` (styles/sidebar.css) fades in whichever
  // subtree is newly mounted, which is what keeps the collapse/expand SWAP
  // from reading as a pop — but the first mount of the document is a mount
  // too, so every reload (the workspace switch reloads the window) showed an
  // empty column, then the rows dimmed, then the rows: a fade nobody asked
  // for, read as the window loading in stages. So the frame says `at-boot`
  // until the reader's first collapse or expand, and the stylesheet skips the
  // entrance under it. Cleared in the SAME render the swap happens in (a
  // derived state, set during render), so the first real swap's new subtree
  // fades exactly as before; a later toggle never sees the class again.
  const [bootCollapsed] = useState(sidebarCollapsed);
  const [swapped, setSwapped] = useState(false);
  if (!swapped && sidebarCollapsed !== bootCollapsed) setSwapped(true);
  const atBoot = !swapped && sidebarCollapsed === bootCollapsed;
  // True only while the handle is captured — used to suppress the collapse
  // transition and text selection mid-drag.
  const [resizing, setResizing] = useState(false);
  // The collapsed rail's tooltip: which label, at which y (the icon's centre).
  const [railTip, setRailTip] = useState<{ label: string; y: number } | null>(null);
  // Mouseleave/blur never fire for an item that unmounts under the pointer or
  // a rail that expands by shortcut: drop the tip on every collapse toggle.
  useEffect(() => setRailTip(null), [sidebarCollapsed]);
  // THE ITEM COLUMN'S HEIGHT, for an owner that fits its icons to it
  // (`onRailSpace`). The column is `flex: 1 1 auto; min-height: 0` in the
  // nav's column (styles/sidebar.css), so its height is the room left under
  // the head whatever it holds — measuring it never depends on the icons the
  // answer chooses, so it cannot feed back. A LAYOUT effect: the owner's
  // re-render lands before the first paint (no icons that appear and then
  // go), and the observer follows every resize after it.
  const railItemsRef = useRef<HTMLDivElement | null>(null);
  const onRailSpaceRef = useRef(onRailSpace);
  onRailSpaceRef.current = onRailSpace;
  const measuresRail = !!onRailSpace;
  const railShown = sidebarCollapsed && !!rail && rail.length > 0;
  useLayoutEffect(() => {
    const el = railItemsRef.current;
    if (!measuresRail || !railShown || !el) return;
    // CHEAP PER FRAME (a window-resize drag fires this every frame): the
    // observer's own content box — no style read, no forced layout — and
    // the owner hears only a whole-pixel change. The first read, before
    // paint, takes the padding off by hand (it is the content box too).
    let last = -1;
    const report = (h: number) => {
      const px = Math.max(0, Math.floor(h));
      if (px === last) return;
      last = px;
      onRailSpaceRef.current?.(px);
    };
    const cs = getComputedStyle(el);
    report(el.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0));
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries) => {
            const box = entries[entries.length - 1]?.contentRect;
            if (box) report(box.height);
          });
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [measuresRail, railShown]);
  const tip: RailTip = {
    show: (label, el) => {
      const r = el.getBoundingClientRect();
      setRailTip({ label, y: r.top + r.height / 2 });
    },
    hide: () => setRailTip(null),
  };
  // `fromCollapsed` fixes which RULE the whole gesture is read by — the seam of an
  // open panel (`resizeWidth`) or the edge of a shut one (`reopenWidth`) — decided
  // once at pointerdown rather than re-decided from the live collapsed flag on
  // every move. Re-deciding oscillates: the two thresholds sit at different
  // implied widths on purpose (platform/lib/panel-drag), so a gesture that switched
  // rules the instant the panel opened would find itself immediately past the
  // close threshold, shut, be past the open threshold again, and flap once per
  // pointermove across the whole band between them.
  //
  // `startEdge` and `restoreWidth` are TWO NUMBERS because they are two facts, and
  // one field holding both was a bug. `startEdge` is where the panel's outer edge
  // physically STOOD at pointerdown, which the implied width is measured from —
  // and on the collapsed rail that is 48px, not the width the panel remembers.
  // `restoreWidth` is the width the panel gets BACK if this drag shuts it.
  //
  // Conflated, a reopen drag measured its pull from the remembered width (≥180 by
  // definition, since that is the floor), so `implied` cleared the open threshold
  // at zero travel: the rail sprang to full width on a 2px twitch, and OPEN_PULL
  // guarded nothing at all.
  //
  // The restore half is its own rule: dragging a sidebar shut is not the same act
  // as making it narrow, and one gesture should not quietly do both. Shut it from
  // 320px and the button brings back 320px, not the floor the drag stuck at on the
  // way through.
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startEdge: number;
    restoreWidth: number;
    fromCollapsed: boolean;
  } | null>(null);

  // Double-press-to-collapse is detected manually here: preventDefault on
  // pointerdown (needed to stop a text selection starting before the
  // body:has(.resizing) rule commits) suppresses the compatibility mouse
  // events that produce dblclick in several engines, so onDoubleClick on the
  // handle can't be relied on.
  const lastHandlePressRef = useRef<{ time: number; x: number } | null>(null);

  const onHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    const last = lastHandlePressRef.current;
    if (last && e.timeStamp - last.time < 350 && Math.abs(e.clientX - last.x) < 5) {
      // Second press of a double-press: collapse instead of starting a drag.
      lastHandlePressRef.current = null;
      toggleSidebarCollapsed();
      return;
    }
    lastHandlePressRef.current = { time: e.timeStamp, x: e.clientX };
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      // Where the edge IS, which while collapsed is the rail — never the width
      // the panel is remembering behind it. See `dragRef`.
      startEdge: sidebarCollapsed ? SIDEBAR_RAIL_WIDTH : sidebarWidth,
      restoreWidth: sidebarWidth,
      fromCollapsed: sidebarCollapsed,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(true);
  };

  const onHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    // A real drag isn't the first half of a double-press.
    if (Math.abs(e.clientX - drag.startX) >= 5) lastHandlePressRef.current = null;
    // IMPLIED WIDTH — how wide the pointer is asking this panel to be, which for a
    // LEFT-hand panel grows with clientX. Measured from where the panel's outer
    // edge stood when the drag began (the rail's 48px when it began collapsed), so
    // the seam stays under the cursor rather than jumping to it.
    const implied = drag.startEdge + (e.clientX - drag.startX);
    const next = drag.fromCollapsed
      ? reopenWidth(implied, SIDEBAR_RAIL_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
      : resizeWidth(implied, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
    // `null` = the gesture wants the panel SHUT. The width it keeps while shut is
    // the one it had at pointerdown, not the floor it stuck at on the way down —
    // see `dragRef`.
    const value: SidebarState =
      next === null
        ? { width: drag.restoreWidth, collapsed: true }
        : { width: next, collapsed: false };
    // Not persisted per move — the settled state is written at drag end.
    setSidebarState(
      (s) => (s.width === value.width && s.collapsed === value.collapsed ? s : value),
      false
    );
  };

  const onHandlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    setResizing(false);
    // Persist the final width (functional read — the last pointermove's
    // store write may not be reflected in a stale closure).
    saveSidebarState(getSidebarState());
  };

  // THE SEAM, and it is ONE element in both states — rendered here, beside the
  // <nav> rather than inside it, and reconciled into the same DOM node whichever
  // subtree the nav is currently showing.
  //
  // That is a requirement and not a tidiness preference. The collapsed rail and
  // the expanded sidebar are different subtrees, so a handle rendered inside each
  // would be UNMOUNTED at the exact moment a reopen drag crosses its threshold —
  // and unmounting the element that holds the pointer capture ends the gesture
  // mid-stroke. The user would pull the rail out to 180px, let go of nothing, and
  // find the drag already over. Kept out here, one node holds the capture from
  // pointerdown to pointerup across any number of open/close flips.
  //
  // Position: fixed (styles/sidebar.css), so being a sibling of #sidebar rather
  // than a child costs it nothing in the flex row — and it is why the sidebar's
  // own overflow-y scroll cannot clip it.
  const handle = (
    <div
      className={"sidebar-resize-handle" + (resizing ? " resizing" : "")}
      style={{ left: (sidebarCollapsed ? SIDEBAR_RAIL_WIDTH : sidebarWidth) - 3 }}
      role="separator"
      aria-orientation="vertical"
      aria-label={sidebarCollapsed ? "Drag to show the sidebar" : "Drag to resize the sidebar"}
      onPointerDown={onHandlePointerDown}
      onPointerMove={onHandlePointerMove}
      onPointerUp={onHandlePointerUp}
      onPointerCancel={onHandlePointerUp}
    />
  );

  if (sidebarCollapsed && !tucking) {
    // Collapsed: an icon RAIL, not the old anonymous 20px strip (which read as
    // a full-height bar whose only content was an arrow). The expand control
    // stays on top — the ONE reopen control, on every route, pinned to the
    // same 24px line the sidebar header and the app bars stand on. Below it,
    // the owner's destination icons (SidebarRailItem): clicking one navigates
    // and the rail stays collapsed — the chevron alone expands.
    //
    // Still the same #sidebar node, so the <=700px media hide applies.
    //
    // The rail carries the SEAM too (`handle`, below the nav): the button is not
    // the only way back. Pulling the rail's outer edge is the exact reverse of the
    // drag that shut it, which is the whole point — a gesture that only works in
    // one direction teaches you not to trust it.
    return (
      <>
      <nav
        id="sidebar"
        className={
          "sidebar-collapsed" +
          (railOnly ? " sidebar-rail-only" : "") +
          (resizing ? " sidebar-no-transition" : "") +
          (atBoot ? " sidebar-at-boot" : "")
        }
        {...(onRailEl ? { ref: onRailEl } : {})}
      >
        {railOnly ? (
          // Rail only: no expand control — the owner's head item (the shell's
          // Fused mark, Home) stands on its line instead.
          railHead && renderRailItem(railHead, tip)
        ) : (
          <button
            type="button"
            className="sidebar-rail-btn sidebar-rail-expand"
            aria-label="Expand sidebar"
            title="Expand sidebar"
            onClick={toggleSidebarCollapsed}
          >
            {/* The SAME glyph the collapse button wears, not a mirrored one: this
                is one panel with one toggle, and the icon names the panel rather
                than the direction of travel (platform/ui/PanelIcon). Which state
                you are in is legible from the sidebar being there or not. */}
            <PanelIcon side="left" />
          </button>
        )}
        {rail && rail.length > 0 && (
          <div className="sidebar-rail-items" ref={railItemsRef}>
            {railRuns(rail).map((run) =>
              run.scrolls ? (
                // A bottom-pinned scroll run (the favourite doors) draws its
                // push and hairline outside the box: a spacer inside a
                // shrink-only scroll box would grow nothing.
                <React.Fragment key={run.items[0].key}>
                  {run.items[0].pinBottom && renderRailLead(run.items[0])}
                  <div className="sidebar-rail-scroll" onScroll={tip.hide}>
                    {run.items.map((item, i) =>
                      renderRailItem(item, tip, i === 0 && !!item.pinBottom)
                    )}
                  </div>
                </React.Fragment>
              ) : (
                run.items.map((item) => renderRailItem(item, tip))
              )
            )}
          </div>
        )}
      </nav>
      {/* No seam on a rail-only sidebar: there is nothing to pull it out to. */}
      {!railOnly && handle}
      {/* AFTER the handle, never before it: a conditional sibling ahead of it
          would shift the handle's slot and React would remount the node that
          holds pointer capture across a collapse (Bugbot, #1479). */}
      {railTip && (
        <div
          className="sidebar-rail-tip"
          role="tooltip"
          style={{ top: railTip.y, left: SIDEBAR_RAIL_WIDTH + 8 }}
        >
          {railTip.label}
        </div>
      )}
      </>
    );
  }

  return (
    <>
    {/* The collapse/expand width change glides (shell.css); a pointer DRAG must
        not, or every pointermove would chase a 200ms transition and the handle
        would lag the cursor. `sidebar-no-transition` is that suppression.

        MID-TUCK the nav is already `sidebar-collapsed` — it is narrowing to the
        rail's 48px — while still holding these expanded children, which is the
        whole trick (see `tucking` above). The inline width must go with it, or
        it would outrank the class and the panel would not narrow at all. */}
    <nav
      id="sidebar"
      {...(onRailEl ? { ref: onRailEl } : {})}
      className={
        [
          tucking ? "sidebar-collapsed sidebar-tucking" : "",
          resizing ? "sidebar-no-transition" : "",
          atBoot ? "sidebar-at-boot" : "",
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      style={
        tucking
          ? ({ ["--sidebar-tuck-w"]: `${sidebarWidth}px` } as React.CSSProperties)
          : { flexBasis: sidebarWidth, width: sidebarWidth }
      }
    >
      <div className="sidebar-brand">
        {/* Logo + name are one click target that goes to the owner's home —
            the front door is always one click away from anywhere. The collapse
            button stays its own control outside the link. */}
        <a
          href={homeHref}
          className="brand-home-link"
          title="Home"
          onClick={(e) => {
            // ⌘-click in a workspace: the Home tab (§56 WS-51).
            if (takeNewTabClick(e, homeHref)) return;
            e.preventDefault();
            navigateUrl(homeHref);
          }}
        >
          {/* Fused cube mark (brand asset logo-black-bg-transparent.svg), stroke
              follows .logo's color so it stays on the accent token. */}
          <span className="logo">
            <FusedMark size={20} />
          </span>{" "}
          <span className="brand-title">{title}</span>
        </a>
        <button
          type="button"
          className="sidebar-rail-btn sidebar-collapse-btn"
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
          onClick={toggleSidebarCollapsed}
        >
          {/* The panel glyph, the expand button's own (owner, 2026-11-09:
              "replace the X with the same icon as expand — both the same";
              was an X since 2026-11-05): one panel, one toggle, one icon
              (platform/ui/PanelIcon). */}
          <PanelIcon side="left" />
        </button>
      </div>

      {children}
    </nav>
    {/* Resize handle riding the right border: drag to resize, drag PAST the
        floor to collapse (platform/lib/panel-drag), double-press to collapse
        (detected in pointerdown — see lastHandlePressRef). Pointer capture keeps
        the gesture even when the cursor leaves the strip; rendered outside the
        nav so it also survives the collapse — see `handle` above. */}
    {handle}
    </>
  );
}

// The "Home" row shared by sub-app sidebars (explorer, builder) — same glyph
// everywhere so "back to my app's front page" reads identically.
export const HOME_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 10.5 12 3l9 7.5" />
    <path d="M5 9.5V21h14V9.5" />
  </svg>
);
