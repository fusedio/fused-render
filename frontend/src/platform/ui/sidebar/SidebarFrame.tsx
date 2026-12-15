// Shared sidebar chassis: the left ICON RAIL (owner, 2026-12-03: "we cannot
// expand the sidebar, it will always be left rail"). Owns NO items — the
// shell's sidebar hands it its icons (`rail`) and its head (`railHead`, the
// Fused mark), so the platform stays ignorant of what they mean.
import React, { useLayoutEffect, useRef } from "react";
import { hideHint } from "@platform/lib/hints";
import { navigateUrl } from "@platform/lib/router";
import { takeNewTabClick } from "@platform/lib/workspace-bridge";
import { RAIL_SEAT_ATTR } from "@platform/lib/rail-seat";

/** One icon on the rail, and it is always a DESTINATION or an action: click
    navigates there (or runs `onClick`). The frame stays ignorant of what the
    icons mean — owners describe them here. */
export interface SidebarRailItem {
  key: string;
  /** Tooltip + accessible name; the rail shows only the icon. */
  label: string;
  icon: React.ReactNode;
  /** Navigate here on click. Highlights as active on exact pathname match
      unless `active` says otherwise. Still set even when `onClick` overrides
      the click, so middle-click/copy-link keeps working. Left out, the item
      is an ACTION (the favourites' "more" button): a native <button> running
      `onClick`, no link semantics. */
  href?: string;
  /** Overrides the click instead of navigating to `href` — for a rail icon
      that opens a menu (e.g. Settings) rather than going straight to a page.
      Receives the anchor so the caller can anchor a popover off its rect. */
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
  /** Hairline above this item — a group boundary. */
  dividerBefore?: boolean;
  /** Set on the FIRST item of a bottom-pinned cluster (the shell's
      favourite doors, or its settings list) — pushes it and everything after
      to the rail's bottom edge. */
  pinBottom?: boolean;
  /** Override the exact-pathname highlight — for icons that are "home" to a
      family of routes. */
  active?: boolean;
  /** A mark ON the icon — the rail's only way to say anything about
      the page behind it, since there is no label to hang a count on (the
      shell's Tasks dot). Drawn inside the button, which is the positioned
      ancestor it resolves against; the frame never says what it means. */
  badge?: React.ReactNode;
  /** A right-click menu of the icon's own (the shell's canvas doors). */
  onContextMenu?: (e: React.MouseEvent<HTMLElement>) => void;
  /** Set (open or not) on an ACTION icon whose click opens a menu of the
      owner's (the shell's favourites "more" button): the button says it has
      one (`aria-haspopup`) and whether it is up (`aria-expanded`). On a LINK
      icon whose click opens a menu (the shell's Settings), true marks it
      `data-menu-open` while the menu is up, for the owner's styles. */
  menuOpen?: boolean;
}

/** `seat`: the box drawn where the bottom push would be (`SidebarFrameProps.railSeat`).
 *  `flush`: no hairline over it (`SidebarFrameProps.railTop`). */
function renderRailItem(item: SidebarRailItem, seat?: (el: HTMLDivElement | null) => void, flush = false) {
  // THE RIGHT RAIL'S TOOLTIP (owner, 2026-12-04: "left rail tooltip don't
  // match right rail tooltip, follow right rail tooltip"): the app's instant
  // hint (platform/lib/hints), beside the icon — to its right, as the right
  // rail's opens to its left. The right rail's door says its name in the task
  // rings' row panel (`data-hint-row`, ClaudeRail `doorHint`), a window dimmed
  // by none: the same panel here.
  // An item holding its own menu up says nothing: the menu stands beside it
  // (an empty hint is the opt-out, platform/lib/hints `hintOf`), as the + does.
  const hintProps = {
    "data-hint": item.menuOpen ? "" : item.label,
    "data-hint-side": "right",
    "data-hint-row": "",
    "data-hint-title": item.label,
    "data-hint-window": "none",
  };
  const railMenu = (e: React.MouseEvent<HTMLElement>) => {
    hideHint();
    item.onContextMenu?.(e);
  };
  return (
    <React.Fragment key={item.key}>
      {/* The push and hairline the item asks for above itself. */}
      {item.pinBottom &&
        (seat ? (
          // THE SEAT (`railSeat`): the push itself, made a box — it takes the
          // room between the icons above and the bottom cluster, and another
          // column's items are drawn in it. Its hairline is the group
          // boundary under the icons above.
          <>
            {!flush && <span className="sidebar-rail-sep" aria-hidden="true" />}
            <div className="sidebar-rail-seat" {...{ [RAIL_SEAT_ATTR]: "" }} ref={seat} />
          </>
        ) : (
          <span className="sidebar-rail-flex" aria-hidden="true" />
        ))}
      {item.dividerBefore && <span className="sidebar-rail-sep" aria-hidden="true" />}
      {item.href === undefined ? (
        <button
          type="button"
          className={"sidebar-rail-btn" + (item.active ? " active" : "")}
          aria-label={item.label}
          {...(item.menuOpen === undefined ? {} : { "aria-haspopup": "menu" as const, "aria-expanded": item.menuOpen })}
          {...hintProps}
          {...(item.onContextMenu ? { onContextMenu: railMenu } : {})}
          onClick={(e) => {
            hideHint();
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
          {...(item.menuOpen ? { "data-menu-open": "" } : {})}
          {...hintProps}
          {...(item.onContextMenu ? { onContextMenu: railMenu } : {})}
          onClick={(e) => {
            hideHint();
            // ⌘-click in a workspace: a new tab of the host (§56 WS-51).
            if (takeNewTabClick(e, item.href!)) return;
            e.preventDefault();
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
  /** The rail's icons, top to bottom. */
  rail: SidebarRailItem[];
  /** The rail's top item (the shell's Fused mark: Home), above the item
      column's hairline. */
  railHead: SidebarRailItem;
  /** The height (px) the rail's item column has to fill — its content box,
      measured before paint and again on every resize (only when the whole
      pixel changes) — so the owner can hand it only as many icons as fit:
      the item column never scrolls, and anything past the bottom edge is
      clipped. Called per frame of a resize drag: keep it cheap. */
  onRailSpace?: (px: number) => void;
  /** A SEAT FOR ANOTHER COLUMN'S ITEMS (platform/lib/rail-seat; the shell's
      task rail while "Tasks on the left" is on): given, the push above the
      bottom-pinned cluster is drawn as a box filling that room, behind a
      hairline, and its element is handed here (null when it goes). The frame
      draws nothing in it and stays ignorant of what does. Needs a
      `pinBottom` item to stand above. */
  railSeat?: (el: HTMLDivElement | null) => void;
  /** A SECOND, SMALL BOX ABOVE THE FIRST ICON (D1619): one door of another
      owner's stands in it (the workspace host's +, platform/lib/rail-seat
      `setRailTopSeat`), so the column reads that door, the icons, then the
      seat — with no hairline over the seat: the icons and the seat's first
      door are one run. */
  railTop?: (el: HTMLDivElement | null) => void;
}

export function SidebarFrame({ rail, railHead, onRailSpace, railSeat, railTop }: SidebarFrameProps) {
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
  const railShown = rail.length > 0;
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
  // An icon RAIL pinned to the same 24px line the app bars stand on: the
  // owner's head item (the shell's Fused mark, Home) on top, then the
  // owner's destination icons (SidebarRailItem). The #sidebar node, so the
  // <=700px media hide applies.
  return (
    <>
      <nav id="sidebar" className="sidebar-collapsed sidebar-rail-only">
        {renderRailItem(railHead)}
        {rail.length > 0 && (
          <div className="sidebar-rail-items" ref={railItemsRef}>
            {railTop && <div className="sidebar-rail-top-seat" ref={railTop} />}
            {rail.map((item) => renderRailItem(item, railSeat, !!railTop))}
          </div>
        )}
      </nav>
    </>
  );
}
