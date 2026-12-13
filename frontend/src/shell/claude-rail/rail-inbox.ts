// THE LEFT BAR'S LIST AS AN INBOX (D1632; Akshil, 2026-12-13: "the left side
// below tasks, we show blocked, in progress and unread. And once you read
// those they disappear. Like an inbox … same for bots … tasks and bots
// together"). Behind the `tasks_inbox_enabled` flag (platform/lib/
// tasks-inbox-flag), with "Tasks on the left".
//
// What is in it:
//   a task or a bot that CALLS FOR THE READER — blocked (a task needing
//   attention or blocked; a bot waiting or in error), in progress, or unread;
//   plus one the reader HAS OPEN that was in the inbox a moment ago: reading
//   an item must not pull its ring from under the card it opened. It leaves
//   when the card closes. An in-progress or blocked item stays while it is
//   one, read or not.
//   plus a task with a pinned window: the pin's ring stands while the pin does.
//
// Pure: the rail (ClaudeRail) feeds it the pulse rows and what is open.
import { botHasUnread, type BotPulseRow } from "@platform/lib/botsPulse";
import type { TaskPulseTask } from "@platform/lib/api";
import { taskColumn } from "@shell/tasks-lib";
import { SECTION_SLOTS, type RailItem, type RailRow } from "./claude-rail-lib";
import { botColumn, menuRank, mixMenuRows } from "./rail-menu-rows";
import { isBlockedChat } from "./rail-peek-lib";

/** Does this task call for the reader? A row with no chat (no session) or an
 *  archived one never does. Unread is the server's count (`unread`), the same
 *  word every dot reads. */
export function inboxWantsTask(t: TaskPulseTask): boolean {
  if (t.status === "archived" || !t.session_id) return false;
  return isBlockedChat(t) || taskColumn(t) === "in_progress" || t.unread > 0;
}

/** Does this bot call for the reader? Hidden bots and experts never do. */
export function inboxWantsBot(b: BotPulseRow): boolean {
  if (b.hidden || b.expert) return false;
  return b.status === "waiting" || b.status === "error" || b.status === "running" || botHasUnread(b);
}

export interface InboxOpen {
  /** Keys in the inbox as of the last render. */
  was: ReadonlySet<string>;
  /** Keys the reader has open on screen right now. */
  open: ReadonlySet<string>;
  /** Keys with a pinned window: kept whether or not they were here. */
  pinned?: ReadonlySet<string>;
}

/** The inbox's members among `items`, in the order given. */
export function inboxKeep<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  wants: (item: T) => boolean,
  o: InboxOpen,
): T[] {
  return items.filter((item) => {
    if (wants(item)) return true;
    const key = keyOf(item);
    return !!o.pinned?.has(key) || (o.was.has(key) && o.open.has(key));
  });
}

/** One slot of the inbox's list: a task's ring, a bot's face, or the count
 *  item for the tasks that do not fit. */
export type InboxItem = RailItem | { kind: "bot"; bot: BotPulseRow };

/** THE BOTS A CARD CAN SHOW while the inbox is on: every bot the reader can
 *  see, not only the foot's pinned ones — an inbox bot's ring opens the same
 *  card (BotCardHost), and a bot read under its open card is still its bot
 *  (CodeRabbit on #2902: the host knew the foot's bots alone, so an inbox
 *  bot's press opened nothing). */
export function inboxCardBots<B extends Pick<BotPulseRow, "hidden" | "expert">>(rows: readonly B[]): B[] {
  return rows.filter((b) => !b.hidden && !b.expert);
}

const taskAt = (t: TaskPulseTask): number => t.happened_at || t.last_active || 0;
const botAt = (b: BotPulseRow): number => b.last_ts || b.last_user_ts || b.created || 0;

/** The inbox's tasks in ITS order — the left +'s (rail-menu-rows): status
 *  first, newest first within it. One order with or without a bot in the
 *  list, so a bot arriving never reshuffles the tasks, and the tasks behind
 *  the count item are that order's tail (Bugbot on #2902). */
export function inboxSeatOrder(seats: readonly RailRow[]): RailRow[] {
  return mixMenuRows(seats.map((seat) => ({ seat, rank: menuRank(taskColumn(seat.pulse)), at: taskAt(seat.pulse) }))).map(
    (x) => x.seat,
  );
}

/** THE LIST, CAPPED: `seats` (in `inboxSeatOrder`) and `bots` mixed in the
 *  one order, in `slots` seats. A bot is never hidden — the count item's list
 *  rows tasks — so the bots take their seats first and the tasks the rest:
 *  all of them when they fit, else all but the last seat's worth and one
 *  count item for the others. More bots than seats: every task goes behind
 *  the count item and the list scrolls. Never fewer than `SECTION_SLOTS`
 *  seats (`capList`'s floor). */
export function inboxItems(seats: readonly RailRow[], bots: readonly BotPulseRow[], slots: number): InboxItem[] {
  const n = Math.max(slots, SECTION_SLOTS);
  const room = n - bots.length;
  const drawn = seats.length <= room ? seats.length : Math.max(room - 1, 0);
  const rest = seats.slice(drawn);
  const mixed = mixMenuRows<{ rank: number; at: number; item: InboxItem }>([
    ...seats.slice(0, drawn).map((seat) => ({
      item: { kind: "seat" as const, seat },
      rank: menuRank(taskColumn(seat.pulse)),
      at: taskAt(seat.pulse),
    })),
    ...bots.map((bot) => ({ item: { kind: "bot" as const, bot }, rank: menuRank(botColumn(bot.status)), at: botAt(bot) })),
  ]).map((x) => x.item);
  if (rest.length > 0) mixed.push({ kind: "more", section: "active", hidden: rest.length, seats: [...rest] });
  return mixed;
}
