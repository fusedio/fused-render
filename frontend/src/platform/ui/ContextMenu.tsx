// Generic Finder-style right-click context menu. Rendered at the cursor coords
// via position:fixed and clamped into the viewport once its real size is known
// (a menu that spills off-screen is worse than none). Dismissed on any outside
// pointerdown, Escape, scroll, resize or window blur — a menu pinned to a stale
// point after the page moves under it is a bug, so it just closes.
//
// Items are a flat list; a bare "separator" string draws a divider. An item can
// be disabled, `dimmed` (a cut entry, still actionable but visually faded),
// `active` (radio semantics, for a menu of alternatives rather than actions), or
// carry a `submenu` — a lazy loader called when the row is hovered, or on
// Enter / Space / → from the keyboard (← returns to the row). One level only.
//
// It is also the app's ONE dropdown for a button-triggered menu of choices: open
// it at the trigger's rect (`{x: r.left, y: r.bottom + 4}`) and the clamp below
// keeps it on screen. The AI models page's task/sort menus are that (D426).
//
// Styling lives in shell.css (.context-menu*), matching the pane-mode-dropdown.
//
// NO TALLER THAN THE WINDOW (CodeRabbit on #2850: a rail task's menu, its head
// over eight rows, in a short window): a menu whose rows would run past the
// viewport keeps its head and scrolls its ROWS (`.context-menu-list`,
// `is-tall`). A scroller clips what is absolutely placed in it, so there a
// submenu stands `position: fixed` beside its row instead, and a scroll of the
// rows shuts it (its row moved).
//
// RENDERED THROUGH A PORTAL TO <body>, like every other overlay here (Modal,
// PathTip, the shadcn DropdownMenu/Popover via Base UI's Portal). A fixed
// menu left in place under its host inherits the host's ancestors, and any
// ancestor that is a containing block for `position: fixed` — a `transform`,
// a `filter`, `contain: layout`, and on WebKit before Safari 18.4 (macOS 14,
// macOS 15.0–15.3 native windows) a `container-type` as well — pins the menu
// to that box instead of the viewport: the explorer's kebab menu opened 500px
// left of its trigger because `.listing-main` is a size container. Under
// <body> there is no such ancestor. React events still bubble to the host's
// React tree, so a row's stopPropagation keeps working as before.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface MenuItem {
  label: string;
  // Optional 16px icon (see components/MenuIcons). The icon column is a fixed
  // width whether or not an item carries one, so labels line up Finder-style
  // even next to iconless rows.
  icon?: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  // A cut entry is shown dimmed until pasted (still clickable).
  dimmed?: boolean;
  // Destructive action (Delete): tinted with --error.
  danger?: boolean;
  // RADIO semantics: this row is the choice currently in force. For a menu that
  // is a set of alternatives rather than a list of actions — a sort, a filter —
  // where "which one am I looking at" is the first thing the reader asks of it.
  // The row keeps its own icon and gains an accent wash (.context-menu-item.
  // active), the same treatment and for the same reason as the explorer's mode
  // dropdown: a trailing checkmark said it in a second dialect, and it took the
  // icon column hostage on a menu whose icons ARE the vocabulary.
  active?: boolean;
  // Lazy submenu: invoked when the row is hovered. While the promise is
  // pending the submenu shows a "Loading…" placeholder; the resolved entries
  // are one level deep (no nested submenus) but may include separators —
  // Compress divides its plain zip from the git-repo-only formats.
  submenu?: () => Promise<MenuEntry[]>;
  // The native tooltip on the row — a disabled row's reason, an action's
  // longer explanation. The same carrier the bars' OverflowMenu rows use, so
  // one item list can be rendered by either menu without losing it.
  title?: string;
  // Something small after the label — a status dot, a spinner — in the row's
  // trailing slot. Also shared with OverflowMenu: the explorer's folder menu is
  // one list shown by a kebab AND by a right-click, and the App Doctor's dot
  // has to ride its row in both.
  trailing?: ReactNode;
}

// A separator is a bare sentinel so item arrays stay trivial to build inline.
export type MenuEntry = MenuItem | "separator";

interface ContextMenuProps {
  x: number;
  y: number;
  items: MenuEntry[];
  onClose: () => void;
  /** Opened from the keyboard (the ContextMenu key, Shift+F10): the first
   *  row takes the focus, and ↑ / ↓ / Home / End / Enter / Space walk it. A
   *  menu opened by the pointer leaves the focus where it was. */
  autoFocus?: boolean;
  /** "right": `x` is the menu's RIGHT edge (a kebab's menu hangs under it). */
  anchor?: "left" | "right";
  /** A press inside this element is its owner's to answer (the kebab's scrim). */
  ownerRef?: RefObject<HTMLElement | null>;
  /** The element the menu was opened on. Given, only a scroll that MOVES it
   *  — of the document or of a scroller holding it — closes the menu: the
   *  point is stale only once its anchor has moved. A chat streaming in some
   *  other scroller (a rail window beside the right rail's rings) leaves the
   *  menu standing (2026-12-10). Absent, every scroll outside the menu
   *  closes it, as ever. */
  anchorEl?: Element | null;
  /** NO HINT THROUGH THE MENU (platform/lib/hints `hintAt` walks every
   *  element under the pointer): for a menu opened over the control it came
   *  from — the right rail's rings, at the window's right edge, where the
   *  clamp pulls the menu back over them (2026-12-10) — whose caption would
   *  otherwise show on top of the menu's own rows. */
  hintStop?: boolean;
  /** A HEAD OVER THE ROWS (owner, 2026-12-11: a rail task's right-click,
   *  "first line show the same things we show in tooltip, then the
   *  options"): what the menu is about, never a row — no hover, no press,
   *  no keyboard stop — set off from the rows by a divider. */
  header?: ReactNode;
  /** NEAR THE BOTTOM, FLIP UP (owner, 2026-12-11: a rail menu "opens
   *  wherever the pointer is … flip up near bottom"): a menu that would
   *  run off the bottom stands ABOVE `y`, its bottom corner at the pointer,
   *  rather than slid up over it. Absent: slid up, as ever. */
  flipUp?: boolean;
  /** The widest the menu may grow (a head that would run wider wraps):
   *  the room beside what it opened from. */
  maxWidth?: number;
}

// One flat row (used for both the top menu and a submenu). Submenu items never
// carry their own submenu, so `hasSubmenu`/`open` are top-level only.
// `showIcon` reserves the fixed icon column; when NO sibling in the group has
// an icon (e.g. a submenu of pure-text placeholders) the column is dropped so
// labels sit flush instead of behind an empty 20px gutter.
function Row({
  item,
  open,
  showIcon,
  onEnter,
  onActivate,
  onOpenKey,
}: {
  item: MenuItem;
  open: boolean;
  showIcon: boolean;
  onEnter: () => void;
  onActivate: () => void;
  // The keyboard's way into a submenu row (Enter / Space / →), which the
  // pointer opens by hovering.
  onOpenKey?: () => void;
}) {
  return (
    <div
      className={
        "context-menu-item" +
        (item.disabled ? " disabled" : "") +
        (item.dimmed ? " dimmed" : "") +
        (item.danger ? " danger" : "") +
        (item.active ? " active" : "") +
        (item.submenu ? " has-submenu" : "") +
        (open ? " open" : "")
      }
      /* Radio semantics are announced as well as drawn, and only where the
         caller asked for them — an ordinary action row is not an unchecked
         anything, so a role it never opted into would mis-describe it. */
      role={item.active === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={item.active === undefined ? undefined : item.active}
      aria-disabled={item.disabled ? true : undefined}
      // Focusable, never a tab stop: the menu's own arrows walk the rows.
      tabIndex={-1}
      title={item.title}
      onMouseEnter={onEnter}
      onClick={(e) => {
        e.stopPropagation();
        onActivate();
      }}
      onKeyDown={(e) => {
        if (item.submenu && onOpenKey && (e.key === "Enter" || e.key === " " || e.key === "ArrowRight")) {
          e.preventDefault();
          e.stopPropagation();
          onOpenKey();
          return;
        }
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        onActivate();
      }}
    >
      {showIcon && (
        <span className="context-menu-icon" aria-hidden="true">
          {item.icon}
        </span>
      )}
      <span className="context-menu-label">{item.label}</span>
      {item.trailing && <span className="context-menu-trailing">{item.trailing}</span>}
      {item.submenu && <span className="context-menu-arrow">›</span>}
    </div>
  );
}

// Whether a group of entries reserves the icon column: true if any real item
// carries an icon.
function groupHasIcon(entries: MenuEntry[]): boolean {
  return entries.some((e) => e !== "separator" && e.icon != null);
}

// How long the pointer has to rest on a row before its submenu opens (or, when
// it leaves for a sibling, before the open one closes). Diagonal travel across a
// menu clips the rows between source and target, and without this window each of
// those flickered a submenu open/shut on the way past.
const HOVER_INTENT_MS = 120;

export default function ContextMenu({
  x,
  y,
  items,
  onClose,
  autoFocus = false,
  anchor = "left",
  ownerRef,
  anchorEl,
  hintStop = false,
  header,
  flipUp = false,
  maxWidth,
}: ContextMenuProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Taller than the window: the rows scroll (header comment).
  const [tall, setTall] = useState(false);
  // null until the clamp below has run: the menu is rendered hidden for that
  // first (pre-paint) pass, because its final position isn't known until its own
  // size is measurable, and painting at the raw cursor coords first is what made
  // an edge-of-screen menu appear to jump into place.
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // Index of the top-level item whose submenu is open (null = none), plus its
  // resolved items (null while the loader is still in flight).
  const [openSub, setOpenSub] = useState<number | null>(null);
  const [subItems, setSubItems] = useState<MenuEntry[] | null>(null);
  // Guards against a stale loader resolving after the user moved to another row.
  const loadToken = useRef(0);

  // Clamp into the viewport before the first paint, when the real size is known
  // (getBoundingClientRect reads correctly through `visibility: hidden`).
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    // Its LAYOUT size, not its painted box: a re-run while the grow-in
    // (`.placed`'s 0.96 scale) is still playing read the box shrunk, and the
    // clamp let a right-anchored menu over its anchor and off the bottom.
    // …and its NATURAL height, whether or not its rows already scroll: the
    // box less what the list shows, plus all the list holds.
    const list = listRef.current;
    const natural = el.offsetHeight + (list ? list.scrollHeight - list.clientHeight : 0);
    const room = window.innerHeight - 8;
    setTall(natural > room);
    const r = { width: el.offsetWidth, height: Math.min(natural, room) };
    let left = anchor === "right" ? Math.max(4, x - r.width) : x;
    let top = y;
    if (left + r.width > window.innerWidth) left = Math.max(4, window.innerWidth - r.width - 4);
    if (flipUp && top + r.height > window.innerHeight - 4) top = y - r.height;
    if (top + r.height > window.innerHeight) top = Math.max(4, window.innerHeight - r.height - 4);
    if (top < 4) top = 4;
    setPos({ left, top });
  }, [x, y, items, anchor, flipUp]);

  // Dismiss on outside pointerdown / Escape / scroll / resize / blur. Scroll is
  // captured (the .listing-scroll scroller doesn't bubble scroll to window).
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!rootRef.current?.contains(t) && !ownerRef?.current?.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      // A SHORTCUT (⌘K, ⌘T, ⌘W…) acts somewhere else: the menu goes, as a
      // native one does, and the chord carries on to whoever owns it.
      if ((e.metaKey || e.ctrlKey) && !["Meta", "Control", "Shift", "Alt"].includes(e.key)) onClose();
    };
    // Captured so a scroll of the .listing-scroll pane (which doesn't bubble to
    // window) still dismisses. But ignore scrolls originating inside the menu
    // itself — a scrollable submenu shouldn't close the menu it lives in.
    const onScroll = (e: Event) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      if (anchorEl && e.target instanceof Element && !e.target.contains(anchorEl)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, ownerRef, anchorEl]);

  // THE KEYBOARD (`autoFocus`): the first enabled top-level row takes the
  // focus once the menu is placed; the arrows move it among the enabled rows.
  const rows = () =>
    Array.from(
      rootRef.current?.querySelectorAll<HTMLElement>(":scope > .context-menu-list > .context-menu-row > .context-menu-item:not(.disabled)") ?? [],
    );
  const placed = pos !== null;
  useEffect(() => {
    if (autoFocus && placed) rows()[0]?.focus({ preventScroll: true });
  }, [autoFocus, placed]);
  // Focus inside the open submenu walks ITS rows; ← hands it back to the parent.
  const subRows = () =>
    Array.from(rootRef.current?.querySelectorAll<HTMLElement>(".context-submenu > .context-menu-item:not(.disabled)") ?? []);
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const inSub = (document.activeElement as HTMLElement | null)?.closest(".context-submenu") != null;
    if (inSub && e.key === "ArrowLeft") {
      e.preventDefault();
      const parent = rows().find((r) => r.classList.contains("open"));
      loadToken.current++;
      setOpenSub(null);
      setSubItems(null);
      parent?.focus({ preventScroll: true });
      return;
    }
    const list = inSub ? subRows() : rows();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === "ArrowDown" ? (at + 1) % list.length
      : e.key === "ArrowUp" ? (at <= 0 ? list.length - 1 : at - 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? list.length - 1
      : -1;
    if (to < 0) return;
    e.preventDefault();
    list[to]?.focus({ preventScroll: true });
    // Rows that scroll (`tall`) bring the focused one into view.
    if (tall && !inSub) list[to]?.scrollIntoView({ block: "nearest" });
  };

  // A SUBMENU BESIDE A SCROLLING LIST (`tall`): fixed, at its row's box —
  // read when it opens — and kept inside the window once its size is known.
  const [subAt, setSubAt] = useState<{ top: number; left?: number; right?: number } | null>(null);
  const subRef = useRef<HTMLDivElement | null>(null);
  const placeSub = (idx: number) => {
    if (!tall) return setSubAt(null);
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-menu-row="${idx}"]`);
    if (!row) return setSubAt(null);
    const rr = row.getBoundingClientRect();
    setSubAt(
      (rr.left > window.innerWidth * 0.6)
        ? { top: rr.top - 5, right: window.innerWidth - rr.left + 2 }
        : { top: rr.top - 5, left: rr.right + 2 },
    );
  };
  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el || !subAt) return;
    const over = el.getBoundingClientRect().bottom - (window.innerHeight - 4);
    if (over > 0) el.style.top = `${Math.max(4, subAt.top - over)}px`;
  }, [subAt, subItems]);

  // Pending hover-intent open/close (see HOVER_INTENT_MS).
  const hoverTimer = useRef<number | null>(null);
  const cancelHover = () => {
    if (hoverTimer.current === null) return;
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };

  // Invalidate any in-flight submenu load on unmount so a late resolve can't
  // setState on a closed menu, and drop a pending hover-intent timer with it.
  useEffect(() => {
    return () => {
      loadToken.current++;
      cancelHover();
    };
  }, []);

  const openSubmenu = (idx: number, item: MenuItem) => {
    const token = ++loadToken.current;
    placeSub(idx);
    setOpenSub(idx);
    setSubItems(null);
    item.submenu!().then(
      (r) => {
        if (loadToken.current === token) setSubItems(r);
      },
      () => {
        if (loadToken.current === token) setSubItems([{ label: "Failed to load", disabled: true }]);
      }
    );
  };

  // Opened from the keyboard: its first enabled row takes the focus once the
  // loader has resolved.
  const focusSub = useRef(false);
  useEffect(() => {
    if (subItems === null || !focusSub.current) return;
    focusSub.current = false;
    subRows()[0]?.focus({ preventScroll: true });
  }, [subItems]);
  const openSubKey = (idx: number, item: MenuItem) => {
    if (item.disabled) return;
    cancelHover();
    focusSub.current = true;
    if (openSub === idx && subItems !== null) {
      focusSub.current = false;
      subRows()[0]?.focus({ preventScroll: true });
      return;
    }
    openSubmenu(idx, item);
  };

  const enterItem = (idx: number, item: MenuItem) => {
    cancelHover();
    if (!item.submenu) {
      if (openSub === null) return;
      // The close waits out the same window as the open: travelling diagonally
      // from a submenu row back into the submenu clips the siblings in between,
      // and closing on those would shut the submenu the pointer is heading for.
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = null;
        setOpenSub(null);
        setSubItems(null);
      }, HOVER_INTENT_MS);
      return;
    }
    if (openSub === idx) return;
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      openSubmenu(idx, item);
    }, HOVER_INTENT_MS);
  };

  const activate = (item: MenuItem) => {
    if (item.disabled || item.submenu) return; // submenus open on hover, not click
    cancelHover();
    onClose();
    item.onClick?.();
  };

  // Open the submenu to the left when the menu sits in the right portion of the
  // viewport, so a right-edge right-click doesn't push it off-screen.
  // Measured at the viewport's left edge when right-anchored, so no width is squeezed.
  const left = pos?.left ?? (anchor === "right" ? 0 : x);
  const top = pos?.top ?? y;
  const subLeft = left > window.innerWidth * 0.6;
  // Grow from whichever corner is anchored at the cursor: a menu clamped
  // upwards/leftwards was pushed away from the click, and scaling it from its
  // top-left then reads as the menu sliding off the pointer.
  const origin = `${left < x ? "right" : "left"} ${top < y ? "bottom" : "top"}`;

  // Reserve the icon column only when some item in the group actually has one.
  const topHasIcon = groupHasIcon(items);
  const subHasIcon = subItems !== null && groupHasIcon(subItems);

  return createPortal(
    <div
      ref={rootRef}
      className={"context-menu" + (pos ? " placed" : " measuring") + (tall ? " is-tall" : "")}
      style={{ left, top, transformOrigin: origin, ...(maxWidth ? { maxWidth } : {}) }}
      role="menu"
      {...(hintStop ? { "data-hint-stop": "" } : {})}
      onKeyDown={onMenuKey}
    >
      {header ? (
        <>
          <div className="context-menu-head" role="presentation">
            {header}
          </div>
          <div className="context-menu-sep" />
        </>
      ) : null}
      <div
        ref={listRef}
        className="context-menu-list"
        // The rows scrolled under an open submenu: it shuts (header comment).
        onScroll={() => {
          if (openSub === null) return;
          cancelHover();
          loadToken.current++;
          setOpenSub(null);
          setSubItems(null);
        }}
      >
        {items.map((it, i) =>
          it === "separator" ? (
            <div key={i} className="context-menu-sep" />
          ) : (
            <div key={i} className="context-menu-row" data-menu-row={i}>
              <Row
                item={it}
                open={openSub === i}
                showIcon={topHasIcon}
                onEnter={() => enterItem(i, it)}
                onActivate={() => activate(it)}
                onOpenKey={() => openSubKey(i, it)}
              />
              {it.submenu && openSub === i && (
                <div
                  ref={subRef}
                  className={"context-menu context-submenu placed" + (subLeft ? " left" : "")}
                  style={
                    tall && subAt
                      ? { position: "fixed", top: subAt.top, left: subAt.left ?? "auto", right: subAt.right ?? "auto", margin: 0 }
                      : undefined
                  }
                  /* Moving into the submenu must cancel a close that a sibling
                     row queued on the way here. */
                  onMouseEnter={cancelHover}
                >
                  {subItems === null ? (
                    <div className="context-menu-item disabled">Loading…</div>
                  ) : (
                    subItems.map((s, j) =>
                      s === "separator" ? (
                        <div key={j} className="context-menu-sep" />
                      ) : (
                        <Row
                          key={j}
                          item={s}
                          open={false}
                          showIcon={subHasIcon}
                          onEnter={() => {}}
                          onActivate={() => activate(s)}
                        />
                      )
                    )
                  )}
                </div>
              )}
            </div>
          )
        )}
      </div>
    </div>,
    document.body
  );
}
