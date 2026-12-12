// THE STRIP'S CHEVRON = CHROME'S TAB SEARCH (owner, 2026-12-04): a 24px
// button, the bar's first thing, left of every tab (the +'s look, lit while
// its popup is up). It opens a popup under it: a search field on top, then
// EVERY open tab in strip order — Home and the pinned ones too — each its
// icon, its label and, on its right, a × (not Home's, not a pinned tab's:
// where the strip draws one). The tab on screen is
// marked. Typing narrows the list (workspace-lib `searchTabs`: every word in
// the label, case aside); "No tabs match" when nothing is left. A row's click
// or Enter shows that tab and closes the popup; ↑/↓ from the field walk the
// rows; Esc closes it and the keyboard goes back to the chevron. A row's ×
// closes that tab by the strip's own path (`onClose`, as the strip's ×), and
// the popup stays, as Chrome's does — unless it was the tab on screen: the
// host hands the keyboard to the tab shown next, and a popover the keyboard
// leaves closes.
//
// The + menu's family (NewTabMenu: `.ws-newmenu`, its rows, its search
// field), but a POPOVER, not a Base UI menu: a menu's keys are built for its
// rows (NewTabMenu's field fights them key by key) and a row with a button of
// its own inside is not a menu item. Here the field keeps the keyboard
// throughout and the rows are a listbox it points into
// (`aria-activedescendant`), the combobox pattern.
//
// THE PRESS THAT CLOSES IT decides where the keyboard goes: a pick of another
// tab, to the tab it shows (the host focuses its frame; nothing here moves
// it); Esc, the chevron's second click or a pick of the tab already on
// screen, back to the chevron; a press outside, or the window
// losing focus (a press in a tab's frame is the window's blur, not a press
// this document hears), where the reader put it.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
// Types only: TabStrip draws this, and hands it the strip's own icons.
import type { StripTab } from "./TabStrip";
import { searchTabs } from "./workspace-lib";

const LUCIDE = { size: 14, strokeWidth: 2, "aria-hidden": true, className: "ws-tab-icon" } as const;

export default function TabSearch({
  tabs,
  onSelect,
  onClose,
  icon,
  onOpen,
}: {
  /** The strip's own tabs, in its order. */
  tabs: StripTab[];
  /** A tab's icon as the strip draws it (TabStrip `TabIcon`). */
  icon: (t: StripTab) => ReactNode;
  /** Show the tab (the strip's click). */
  onSelect: (id: string) => void;
  /** A row's × (the strip's ×). */
  onClose: (id: string) => void;
  /** The popup came up (the strip lets go of what it held for the pointer). */
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The row the keyboard is on, by id: it stays on its tab while rows come
  // and go under it (a row's × closing another).
  const [sel, setSel] = useState<string | null>(null);
  const rows = searchTabs(tabs, query);
  const at = Math.max(
    0,
    rows.findIndex((t) => t.id === sel),
  );
  const current = rows.length ? rows[at] : null;

  const trigger = useRef<HTMLButtonElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  // State, not a ref: the popup mounts a beat after `open` (a portal), and
  // the row kept in view below has to run again once the list is there.
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const baseId = useId();
  const rowId = (id: string) => baseId + "-" + id;

  // Why it closed (header): the keyboard goes back to the chevron only when
  // nothing else took it.
  const picked = useRef(false);
  const away = useRef(false);
  const setOpenFrom = (next: boolean, reason?: string) => {
    if (next) {
      picked.current = false;
      away.current = false;
      setQuery("");
      // It opens on the tab on screen, so ↑/↓ walk from where the reader is.
      setSel(tabs.find((t) => t.active)?.id ?? null);
      onOpen?.();
    } else if (reason === "outside-press" || reason === "focus-out") {
      away.current = true;
    }
    setOpen(next);
  };
  useEffect(() => {
    if (!open) return;
    const blur = () => {
      away.current = true;
      setOpen(false);
    };
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [open]);

  // The keyboard's row stays in view (by hand: scrollIntoView may scroll an
  // ancestor too). By the two boxes' own rects, not `offsetTop`: the list is
  // not the rows' offset parent (the popup is), so a row's offset counted the
  // field above the list too (review, 2026-12-04).
  const currentId = current?.id ?? null;
  useEffect(() => {
    const box = list;
    if (!open || !box || currentId === null) return;
    const show = () => {
      const el = box.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(currentId)}"]`);
      if (!el) return;
      const b = box.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (r.top < b.top) box.scrollTop -= b.top - r.top;
      else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
    };
    show();
    // …and again whenever the list's box changes: the popup is placed after
    // it mounts, and its height — the room under the chevron — is known only
    // then (it opens on the tab on screen, which may be the list's last row).
    if (typeof ResizeObserver === "undefined") return;
    const placed = new ResizeObserver(show);
    placed.observe(box);
    return () => placed.disconnect();
  }, [open, currentId, list]);

  const pick = (id: string) => {
    // Another tab: the host hands the keyboard to its frame. The one already
    // on screen: nothing moves it, so it goes back to the chevron.
    picked.current = !tabs.find((t) => t.id === id)?.active;
    setOpen(false);
    onSelect(id);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setSel(rows[(at + step + rows.length) % rows.length].id);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (current) pick(current.id);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next, details) => setOpenFrom(next, details.reason)}>
      <PopoverTrigger
        render={
          // A pointer target like the +; the keyboard walks the tabs.
          <button
            ref={trigger}
            type="button"
            className={"ws-strip-search" + (open ? " is-open" : "")}
            tabIndex={-1}
            aria-label="Search tabs"
            title={open ? undefined : "Search tabs"}
          >
            <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        }
      />
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={4}
        aria-label="Search tabs"
        className="ws-newmenu ws-newmenu-searchable ws-tabsearch"
        initialFocus={field}
        // A chevron that goes with the list (the bar stopped being full while it stood: D1626) cannot take
        // focus back, so the current tab gets it (CodeRabbit on #2885).
        finalFocus={() => {
          if (picked.current || away.current) return false;
          const t = trigger.current;
          if (!t) return true;
          if (t.offsetParent !== null) return t;
          return t.parentElement?.querySelector<HTMLElement>('.ws-strip [role="tab"][aria-selected="true"]') ?? false;
        }}
      >
        <div className="ws-newmenu-search">
          <span className="ws-newtab-ico" aria-hidden="true">
            <Search {...LUCIDE} />
          </span>
          <input
            ref={field}
            className="ws-newmenu-field"
            type="text"
            role="combobox"
            aria-label="Search tabs"
            aria-expanded="true"
            aria-controls={baseId + "-list"}
            aria-autocomplete="list"
            aria-activedescendant={current ? rowId(current.id) : undefined}
            placeholder="Search tabs"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // A new query starts on its first match.
              setSel(searchTabs(tabs, e.target.value)[0]?.id ?? null);
            }}
            onKeyDown={onKeyDown}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <div className="ws-newmenu-sep" />
        <div className="ws-newmenu-list" ref={setList} role="listbox" id={baseId + "-list"} aria-label="Open tabs">
          {rows.length === 0 ? (
            <div className="ws-newmenu-empty">No tabs match</div>
          ) : (
            rows.map((t) => (
              <div
                key={t.id}
                id={rowId(t.id)}
                data-tab-id={t.id}
                role="option"
                aria-selected={t.id === current?.id}
                aria-current={t.active ? "page" : undefined}
                title={t.label}
                className={
                  "ws-newmenu-item ws-tabsearch-row" + (t.id === current?.id ? " is-sel" : "") + (t.active ? " is-current" : "")
                }
                // The field keeps the keyboard.
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={() => {
                  if (sel !== t.id) setSel(t.id);
                }}
                onClick={() => pick(t.id)}
              >
                <span className="ws-newtab-ico" aria-hidden="true">
                  {icon(t)}
                </span>
                <span className="ws-newmenu-name">{t.label}</span>
                {/* The tab on screen: the menus' own mark for the current one. */}
                {t.active && <Check className="ws-tabsearch-on" size={13} strokeWidth={2.5} aria-hidden="true" />}
                {/* Where the strip draws one: not Home's, not a pinned
                    tab's (its close asks twice, and by the keyboard's
                    Delete — the tab's own menu closes it at once). */}
                {t.closable && !t.home && (
                  <button
                    type="button"
                    className="ws-tabsearch-close"
                    tabIndex={-1}
                    aria-label={`Close ${t.label}`}
                    title="Close tab"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      // The row's own click would show the tab it closes.
                      e.stopPropagation();
                      // The keyboard's row closing: the keyboard stays where
                      // it was in the list, on the row that slides up.
                      if (t.id === current?.id) setSel((rows[at + 1] ?? rows[at - 1])?.id ?? null);
                      onClose(t.id);
                      field.current?.focus({ preventScroll: true });
                    }}
                  >
                    <X size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
