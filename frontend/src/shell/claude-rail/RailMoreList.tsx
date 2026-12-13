// THE COUNT ITEM'S LIST (owner, 2026-12-07: "+3 it shows a small list like we
// have in tooltip … instead of projects filtered … on click it opens chat in
// expanded sidebar"). A workspace rail's section past its slots ends in a count
// item (claude-rail-lib `capSections`); the tasks it does not draw are listed
// here with the rail ring's hover row's facts (hints.ts `renderRowHint`: the
// place pill, the title, the message count, the time) — in a plain list, not
// the hover row's dress ("can UI be not tooltip kind just same elements …
// normal list view"): the Tasks list's rows, hairlines between them, the
// columns lined up. A row's press opens that chat in the right panel
// (ClaudeRail `pickMore`).
//
// IT IS WINDOW A WITHOUT ITS HEAD ("this is like a window itself, just change
// is you don't have the header pin etc"): it stands in window A's box (the
// rail's `placeOf`: at the list's top, window A's size, clear of the
// favourite's card), wears its card, and its hover, press and close are window
// A's own machine's (ClaudeRail `moreOf`) — so moving from a task's ring to
// the count item swaps the window's content where it stands.
//
// It was a door to the Tasks page on its Project view, filtered to the
// section's folders (PR #2557): a whole page for three rows.
//
// ONE LINE A ROW: the title is the row's slack and ends in an ellipsis (its
// whole words then in the app's own hint — never the browser's late `title`),
// the pill keeps `.place-tag`'s 120px cap, the count and the time never
// shrink. More rows than the window holds scroll inside it.
//
// EVERY ROW LEADS WITH ITS STATUS RING (owner, 2026-12-10): the rail ring's
// own (ScheduleTaskViews `StatusIcon`, the same facts — ClaudeRail
// `ringFacts`), so a hidden task reads as its ring would.
//
// FOLDER AFTER THE TITLE (`placeEnd`, the Experimental "Folder after title in
// task rows"; owner, 2026-12-10): `ring · title … folder · count · time`.
//
// THE PILL IS THE ROW'S OWN, NEVER A COLUMN (owner, 2026-12-11: titles cut at
// half the width with empty space before the folder "because of another
// folder name being big, make sure you handle cases like this"): it rides in
// the title's cell, sized by its own name (`.place-tag`'s cap), and the title
// takes whatever that row leaves. Only the count and the time line up down
// the list. And NO WIDTH LADDER here (owner, 2026-12-11: the narrow-width
// drop "should be applied on tasks page actually, if applied anywhere else
// wrong"): the list is window A's width, and a long title just ellipsises.
//
// THE INBOX'S LIST (D1640; owner, 2026-12-13: "have a dropdown at bottom → on
// dropdown let's have a option of mark all as read → only for the dropdown
// tasks"): with the inbox on, the count item stands for the bots that do not
// fit too — their rows are the left +'s (`BotRowCells`), among the tasks in
// the one order — and the list opens on "Mark all as read", which reads the
// list's own items and nothing else (`onReadAll`; absent with nothing unread).
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { CheckCheck } from "lucide-react";
import { StatusIcon } from "@shell/ScheduleTaskViews";
import { relativeWhen } from "@shell/tasks-lib";
import { botHasUnread, type BotPulseRow } from "@platform/lib/botsPulse";
import { BotDot } from "@platform/ui/BotDot";
import { Face } from "@apps/bots/components/Face";
import type { FaceSubject } from "@apps/bots/lib/face";
import { botStatusWords } from "./claude-rail-lib";
import { botColumn, menuRank, mixMenuRows } from "./rail-menu-rows";
import type { Box } from "./rail-peek-lib";
import { railBackKey, railOpensTo } from "@platform/lib/rail-side";
import { fromKeyboard } from "@shell/rail-menu-lib";
import { isMac } from "@platform/lib/platform";

/** One hidden task, in the hover row's words. */
export interface MoreListItem {
  key: string;
  title: string;
  /** The task's folder or canvas (claude-rail-lib `placeLabel`); "" none. */
  place: string;
  /** Its message count, "" when none. */
  count: string;
  /** Its time, "" when none (a draft). */
  when: string;
  /** Unread: the title in the Tasks list's unread weight. */
  unread: boolean;
  /** The chat the right panel shows: the open look its ring wears. */
  current: boolean;
  /** An inactive tab's task: faded, as its ring is (claude-rail-lib
   *  `flatRail`; owner, 2026-12-07). */
  off?: boolean;
  /** Its status ring, as its rail ring draws it (ClaudeRail `ringFacts`). */
  ring: RingFacts;
  /** Where the left +'s list seats it among the bots (rail-menu-rows;
   *  D1630): its status's rank, and when it last moved. */
  rank?: number;
  at?: number;
}

/** What a task's status ring is drawn from — `StatusIcon`'s own facts. */
export type RingFacts = Pick<
  Parameters<typeof StatusIcon>[0],
  "status" | "unread" | "background" | "draftHeld" | "failed" | "icon"
>;

/** The message glyph the count wears (hints.ts `ROW_COUNT_ICON`, the Tasks
 *  list's bubble). */
export function CountIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

/** ONE ROW'S CELLS — the status ring, the name (pill and title), the count,
 *  the time — for the list below and for the + menu's Tasks list (NewTabMenu;
 *  D1621), which draws the same rows. Every row draws all its cells, empty
 *  or not: the count and the time line up down the list (claude-rail.css, a
 *  subgrid). The pill and the title are ONE cell — the title right after its
 *  own pill, never after the widest pill in the list (owner, 2026-12-07: "it
 *  should be tag and name, why is there unnecessary padding") — or the title
 *  then its pill (`placeEnd`), the pill pushed against the count by the
 *  title's slack: either way the row's own width. */
export function MoreRowCells({ it, placeEnd = false }: { it: MoreListItem; placeEnd?: boolean }) {
  return (
    <>
      <span className="claude-rail-more-ring">
        <StatusIcon {...it.ring} quiet />
      </span>
      <span className="claude-rail-more-name">
        {it.place && !placeEnd ? <span className="place-tag">{it.place}</span> : null}
        <span className={"claude-rail-more-title" + (it.unread ? " is-unread" : "")}>{it.title}</span>
        {it.place && placeEnd ? <span className="place-tag">{it.place}</span> : null}
      </span>
      <span className="tasks-row-msgs">
        {it.count ? (
          <>
            {it.count}
            <span className="tasks-row-msgs-icon" aria-hidden="true">
              <CountIcon />
            </span>
          </>
        ) : null}
      </span>
      <span className="tasks-row-time">{it.when}</span>
    </>
  );
}

/** A BOT'S ROW'S CELLS (D1630): its face where a task wears its ring, with
 *  the one bot dot (D1639); then a task row's own cells (D1643) — its name in
 *  the pill a task's folder wears, the last thing said in its chat where a
 *  task's title is (bold while unread), the pill after it under `placeEnd`;
 *  how many messages; how long ago. No "Bot" / "Expert" tag. The left +'s
 *  list (NewTabMenu) and the count item's (below) draw the same row. */
export function BotRowCells({ b, placeEnd = false }: { b: BotPulseRow; placeEnd?: boolean }) {
  const name = b.name || b.id;
  const subject: FaceSubject = { id: b.id, name, face: (b.face ?? null) as FaceSubject["face"], status: b.status as FaceSubject["status"] };
  const unread = botHasUnread(b);
  return (
    <>
      <span className="claude-rail-more-ring ws-newmenu-botface" aria-hidden="true">
        <Face b={subject} />
        <BotDot status={b.status} unread={unread} blocked={b.needs_you === true} />
      </span>
      <span className="claude-rail-more-name">
        {placeEnd ? null : <span className="place-tag">{name}</span>}
        <span className={"claude-rail-more-title" + (unread ? " is-unread" : "")}>{b.last_text || ""}</span>
        {placeEnd ? <span className="place-tag">{name}</span> : null}
      </span>
      <span className="tasks-row-msgs">
        {b.msgs ? (
          <>
            {b.msgs}
            <span className="tasks-row-msgs-icon" aria-hidden="true">
              <CountIcon />
            </span>
          </>
        ) : null}
      </span>
      <span className="tasks-row-time">{relativeWhen(b.last_ts || 0)}</span>
    </>
  );
}

/** A bot row's hover words: its name, its state, the last thing said. */
export function botRowTitle(b: BotPulseRow): string {
  return `${b.name || b.id} — ${botStatusWords(b.status)}${b.last_text ? " — " + b.last_text : ""}`;
}

const NO_BOTS: readonly BotPulseRow[] = [];

const sameBox = (a: Box | null, b: Box | null) =>
  a === b || (!!a && !!b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height);

export default function RailMoreList({
  id,
  label,
  items,
  placeOf,
  onPick,
  onPointerEnter,
  onPointerLeave,
  onPressInside,
  onClose,
  placeEnd = false,
  onRowMenu,
  bots = NO_BOTS,
  onPickBot,
  onBotMenu,
  onReadAll,
}: {
  id: string;
  label: string;
  items: readonly MoreListItem[];
  /** Window A's box now, or null with no room for it — no taller than
   *  `natural` (the rows' own height) when given. */
  placeOf: (natural?: number) => Box | null;
  onPick: (key: string) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** A press inside: window A's (it is no outside press). `button`: the
   *  pointer's — a right-click's is a menu, not a press on the window. */
  onPressInside: (button: number) => void;
  /** Escape, the arrow towards the rail (rail-side `railBackKey`), Tab: the
   *  window goes, the keyboard back to its ring. */
  onClose: () => void;
  /** The folder pill after the title, beside the count (see the header). */
  placeEnd?: boolean;
  /** A row's right-click: its task's menu at the pointer (ClaudeRail
   *  `openTaskMenuAt`, the ⋮'s own rows). */
  onRowMenu?: (key: string, x: number, y: number, at: Element, kbd: boolean) => void;
  /** The inbox's hidden bots (D1640), rowed among the tasks in the one order
   *  (rail-menu-rows `mixMenuRows`). */
  bots?: readonly BotPulseRow[];
  /** A bot row's press. */
  onPickBot?: (id: string) => void;
  /** A bot row's right-click: its ring's own menu. */
  onBotMenu?: (id: string, x: number, y: number, at: Element, kbd: boolean) => void;
  /** "Mark all as read", the list's first row: THIS list's items read, no
   *  others. Absent: no such row (nothing here is unread). */
  onReadAll?: (() => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const placeRef = useRef(placeOf);
  placeRef.current = placeOf;
  // What the rows say, as one value: the rail hands a new array each render
  // (every pulse); the cut-title check below runs only when this moves.
  const rowsSig = items
    .map((i) => `${i.key}\u0000${i.title}\u0000${i.place}\u0000${i.count}\u0000${i.when}\u0000${i.unread ? 1 : 0}${i.current ? 1 : 0}`)
    .join("\u0001");
  // Tasks and bots in the one order: status first, newest first.
  const rows = mixMenuRows<{ rank: number; at: number; task?: MoreListItem; bot?: BotPulseRow }>([
    ...items.map((task) => ({ task, rank: task.rank ?? 0, at: task.at ?? 0 })),
    ...bots.map((bot) => ({ bot, rank: menuRank(botColumn(bot.status)), at: bot.last_ts || bot.last_user_ts || bot.created || 0 })),
  ]);

  // WHERE WINDOW A STANDS, read before the paint on every render (the rail
  // re-renders as its rings move) and on a resize or a scroll of the rail's
  // list (the window follows its top, as RailPeek's does). Drawn hidden until
  // placed, so it never shows where it does not stand.
  // AS TALL AS ITS ROWS, window A's size at most (owner, 2026-12-07: "it
  // should be max window a size, but if there is less items it should be
  // reduced height, let's not have empty space, and open it next to +9"):
  // the rows' own height, read off the drawn rows (box padding and border
  // included), handed to the placement.
  const natural = (): number | undefined => {
    const el = ref.current;
    if (!el || el.children.length === 0) return undefined;
    const cs = getComputedStyle(el);
    const px = (v: string) => parseFloat(v) || 0;
    let h = px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
    for (const c of Array.from(el.children)) h += (c as HTMLElement).offsetHeight;
    return Math.ceil(h);
  };
  useLayoutEffect(() => {
    const next = placeRef.current(natural());
    setBox((was) => (sameBox(was, next) ? was : next));
  });
  useEffect(() => {
    const re = (e: Event) => {
      if (e.type === "scroll" && ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      const next = placeRef.current(natural());
      setBox((was) => (sameBox(was, next) ? was : next));
    };
    window.addEventListener("resize", re);
    window.addEventListener("scroll", re, true);
    return () => {
      window.removeEventListener("resize", re);
      window.removeEventListener("scroll", re, true);
    };
  }, []);

  // A CUT TITLE SAYS ITSELF WHOLE in the app's hint (platform/lib/hints),
  // beside the row; a title that fits says nothing more. A task's row only:
  // a bot's row says its last line whole in its own `title` (`botRowTitle`),
  // and a hint beside that would be the same words twice (D1643).
  useLayoutEffect(() => {
    if (!box) return;
    for (const row of Array.from(ref.current?.querySelectorAll<HTMLElement>("[role='menuitem']:not([data-bot-id])") ?? [])) {
      const t = row.querySelector<HTMLElement>(".claude-rail-more-title");
      if (t && t.scrollWidth > t.clientWidth + 1) {
        row.setAttribute("data-hint", t.textContent ?? "");
        row.setAttribute("data-hint-side", railOpensTo());
      } else {
        row.removeAttribute("data-hint");
        row.removeAttribute("data-hint-side");
      }
    }
  }, [box, rowsSig, placeEnd]);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const rows = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? []);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      e.preventDefault();
      rows[(i + rows.length) % rows.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? rows.length - 1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(rows.length - 1);
    else if (e.key === "Escape" || e.key === railBackKey() || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return createPortal(
    <div
      ref={ref}
      id={id}
      role="menu"
      aria-label={label}
      className={"claude-rail-more-list" + (box ? " is-on" : "")}
      style={box ? { left: box.left, top: box.top, width: box.width, height: box.height } : { left: 0, top: 0, visibility: "hidden" }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDownCapture={(e) => onPressInside(isMac && e.button === 0 && e.ctrlKey ? 2 : e.button)}
      onKeyDown={onKey}
    >
      {onReadAll ? (
        <button type="button" role="menuitem" tabIndex={-1} className="claude-rail-more-row" data-more-act="read-all" onClick={onReadAll}>
          <span className="claude-rail-more-ring" aria-hidden="true">
            <CheckCheck size={16} strokeWidth={1.6} />
          </span>
          <span className="claude-rail-more-name">
            <span className="claude-rail-more-title">Mark all as read</span>
          </span>
          <span className="tasks-row-msgs" />
          <span className="tasks-row-time" />
        </button>
      ) : null}
      {rows.map(({ task: it, bot: b }) =>
        b ? (
          <button
            key={"bot:" + b.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="claude-rail-more-row ws-newmenu-botrow"
            data-bot-id={b.id}
            title={botRowTitle(b)}
            onClick={() => onPickBot?.(b.id)}
            {...(onBotMenu
              ? {
                  onContextMenu: (e: ReactMouseEvent<HTMLButtonElement>) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onBotMenu(b.id, e.clientX, e.clientY, e.currentTarget, fromKeyboard(e));
                  },
                }
              : {})}
          >
            <BotRowCells b={b} placeEnd={placeEnd} />
          </button>
        ) : it ? (
        <button
          key={it.key}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={"claude-rail-more-row" + (it.current ? " is-current" : "") + (it.off ? " is-off" : "")}
          {...(it.current ? { "aria-current": "true" as const } : {})}
          data-task-key={it.key}
          onClick={() => onPick(it.key)}
          {...(onRowMenu
            ? {
                onContextMenu: (e: ReactMouseEvent<HTMLButtonElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onRowMenu(it.key, e.clientX, e.clientY, e.currentTarget, fromKeyboard(e));
                },
              }
            : {})}
        >
          <MoreRowCells it={it} placeEnd={placeEnd} />
        </button>
        ) : null,
      )}
    </div>,
    document.body,
  );
}
