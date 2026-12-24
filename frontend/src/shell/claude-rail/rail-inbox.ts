// THE LEFT BAR'S LIST AS AN INBOX (D1632; Akshil, 2026-12-13: "the left side
// below tasks, we show blocked, in progress and unread. And once you read
// those they disappear. Like an inbox … same for bots … tasks and bots
// together"). Always on since D1686 (platform/lib/
// tasks-inbox-flag), with the rail on the left.
//
// What is in it:
//   a task or a bot that CALLS FOR THE READER — blocked (a task needing
//   attention or blocked; a bot waiting or in error), in progress (from
//   anywhere, D1734), or unread;
//   plus one the reader HAS OPEN that was in the inbox a moment ago: reading
//   an item must not pull its ring from under the card it opened. It leaves
//   when the card closes. An in-progress or blocked item stays while it is
//   one, read or not.
//   plus a task with a pinned window: the pin's ring stands while the pin does.
//
// NOT OLDER THAN A WEEK, AND FIVE RINGS (D1640; owner, 2026-12-13: "left
// sidebar no more than a week, unread after a week shouldn't be shown … not
// more than 5 tasks shown +9 … have a dropdown at bottom"): an unread or
// blocked item nothing has moved on for a week has left the bar (it is still
// on the Tasks page; one in progress always stays), and the bar draws five
// rings at most, tasks and bots together — the rest are the count item's list
// (RailMoreList), which marks its own items read in one press.
//
// Pure: the rail (ClaudeRail) feeds it the pulse rows and what is open.
import { botHasUnread, type BotPulseRow } from "@platform/lib/botsPulse";
import type { TaskPulseTask } from "@platform/lib/api";
import { taskColumn } from "@shell/tasks-lib";
import { SECTION_SLOTS, type RailItem, type RailRow } from "./claude-rail-lib";
import { botColumn, menuRank, mixMenuRows } from "./rail-menu-rows";
import { isBlockedChat } from "./rail-peek-lib";

const taskAt = (t: TaskPulseTask): number => t.happened_at || t.last_active || 0;
const botAt = (b: BotPulseRow): number => b.last_ts || b.last_user_ts || b.created || 0;

/** A WEEK, in the feeds' seconds (D1640; owner, 2026-12-13: "left sidebar no
 *  more than a week, unread after a week shouldn't be shown"). */
export const INBOX_WEEK_S = 7 * 24 * 60 * 60;

/** Has nothing moved on it for a week? A row with no time is not old. */
const old = (at: number, nowMs: number): boolean => at > 0 && nowMs / 1000 - at > INBOX_WEEK_S;

/** UNREAD, FROM ANYWHERE (D1661; owner, 2026-12-14: "we show all tasks, and
 *  unread tasks from all tasks as well. unread independent of the tabs"): the
 *  list is the open tabs' tasks again, and this is what joins them from every
 *  other place — an unread task, or a blocked one (it waits on the reader, and
 *  the favourites do not hold it while the flag is on). A row with no chat (no
 *  session; a queued one aside) or an archived one never does. Unread is the
 *  server's count (`unread`), the same word every dot reads. One nothing has
 *  moved on for a week has left the bar (D1640).
 *  IN PROGRESS TOO, FROM ANYWHERE (D1734; owner, 2026-12-21: "all the in
 *  progress should always be visible (fav or no fav)"): a running or queued
 *  task joins the list wherever it lives, starred or not, with no week's
 *  limit — it was listed only once it had something to read, so a task
 *  running outside the open tabs could be followed only by starring it.
 *  A NEW TASK WAITING FOR ITS FOLDER TOO (D1831): a queued row has no session
 *  until it starts, so it is the one row listed with no chat. */
export function unreadAnywhere(t: TaskPulseTask, nowMs: number = Date.now()): boolean {
  if (t.status === "archived") return false;
  if (!t.session_id) return t.status === "queued";
  if (isRunningChat(t)) return true;
  return (isBlockedChat(t) || t.unread > 0) && !old(taskAt(t), nowMs);
}

/** Running or queued: the In Progress lane's yellow ring (D1734). */
const isRunningChat = (t: { status: string }): boolean => t.status === "in_progress" || t.status === "queued";

/** THE LIST UNDER THE FLAG (D1661): every task of the open tabs (`tabs`, the
 *  rail's own seats without the flag) bar the archived, then the unread from
 *  anywhere (`unread`) that no tab seats already. */
export function tabsAndUnread(tabs: readonly RailRow[], unread: readonly RailRow[]): RailRow[] {
  const out = tabs.filter((s) => s.pulse.status !== "archived");
  const seen = new Set(out.map((s) => s.pulse.key));
  for (const s of unread) {
    if (seen.has(s.pulse.key)) continue;
    seen.add(s.pulse.key);
    out.push(s);
  }
  return out;
}

/** Does this bot call for the reader? In progress (running; an expert at
 *  work), blocked (waiting on an answer, or its browser handed to the reader
 *  — `needs_you`, whatever its status word says; D1639), in error, or
 *  unread. Hidden bots never do. An expert is a bot here as on the Bots page
 *  and the left + (D1638), so its working run is listed like a running bot's
 *  (D1690). The week's rule is the task's: a running bot stays, a blocked,
 *  failed or unread one a week old does not. */
export function inboxWantsBot(b: BotPulseRow, nowMs: number = Date.now()): boolean {
  if (b.hidden) return false;
  if (b.status === "running") return true;
  const blocked = b.status === "waiting" || b.needs_you === true;
  return (blocked || b.status === "error" || botHasUnread(b)) && !old(botAt(b), nowMs);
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

/** THE BOTS TABS (D1673): the bot each of the workspace's open Bots tabs
 *  names (`/bots/<id>`). */
export interface BotsTabs {
  ids: readonly string[];
}

export const NO_BOTS_TABS: BotsTabs = { ids: [] };

/** The bots the Bots tabs name, among the tabs' URLs (`/bots/<id>`, query
 *  and hash aside). A sub-page's word (`/bots/apps`) is read as an id too: it
 *  names no bot, so it keeps none. */
export function botsTabsOf(urls: readonly string[]): BotsTabs {
  const ids: string[] = [];
  for (const url of urls) {
    const path = url.split(/[?#]/, 1)[0] ?? "";
    if (!path.startsWith("/bots/")) continue;
    const seg = path.slice("/bots/".length).split("/", 1)[0] ?? "";
    if (!seg) continue;
    let id = seg;
    try {
      id = decodeURIComponent(seg);
    } catch {
      /* a malformed escape names no bot */
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids };
}

/** A BOTS TAB LISTS ITS OWN BOT, NO OTHER (D1719; owner, 2026-12-19: "it
 *  should only show the selected bot or the ones that have not been read"):
 *  the bot a Bots tab shows is listed whatever it says, as a pinned window's
 *  is. An open Bots tab keeps no other read bot and lists no bot that does
 *  not call for the reader: bots are not a tab's tasks, they cannot be
 *  archived, so listing them all filled the bar for good. With the bot whose
 *  card is open, what `inboxKeep` reads as open and as always kept. */
export function inboxBotKeep(
  tabs: BotsTabs,
  cardKey: string | null,
  pinned: readonly string[],
): { open: Set<string>; pinned: Set<string> } {
  return { open: new Set(cardKey === null ? [] : [cardKey]), pinned: new Set([...pinned, ...tabs.ids]) };
}

/** One slot of the inbox's list: a task's ring, a bot's face, or the count
 *  item for what does not fit — tasks (`seats`) and bots (`bots`). */
export type InboxItem = RailItem | { kind: "bot"; bot: BotPulseRow };

/** THE BOTS A CARD CAN SHOW while the inbox is on: every bot the reader can
 *  see, not only the foot's pinned ones — an inbox bot's ring opens the same
 *  card (BotCardHost), and a bot read under its open card is still its bot
 *  (CodeRabbit on #2902: the host knew the foot's bots alone, so an inbox
 *  bot's press opened nothing). Experts aside: their chat is not a bot's. */
export function inboxCardBots<B extends Pick<BotPulseRow, "hidden" | "expert">>(rows: readonly B[]): B[] {
  return rows.filter((b) => !b.hidden && !b.expert);
}

/** THE BOTS THE INBOX'S LIST MAY DRAW (D1690): every bot the Bots page and
 *  the left + list (D1638), experts too — hidden ones are off every list. A
 *  pinned one included, beside its foot seat (D1673). Until 2026-12-15 the
 *  list knew `inboxCardBots` alone, so an expert at work was on the Bots
 *  page and the + and nowhere on the bar. A listed expert's ring and row
 *  open its Bots tab, as a listed bot's do. */
export function inboxListBots<B extends Pick<BotPulseRow, "hidden">>(rows: readonly B[]): B[] {
  return rows.filter((b) => !b.hidden);
}

/** The inbox's tasks in ITS order — the left +'s (rail-menu-rows): status
 *  first, newest first within it. One order with or without a bot in the
 *  list, so a bot arriving never reshuffles the tasks, and the tasks behind
 *  the count item are that order's tail (Bugbot on #2902). */
export function inboxSeatOrder(seats: readonly RailRow[]): RailRow[] {
  return mixMenuRows(seats.map((seat) => ({ seat, rank: menuRank(taskColumn(seat.pulse)), at: taskAt(seat.pulse) }))).map(
    (x) => x.seat,
  );
}

/** How many rings the inbox draws at most, tasks and bots together (D1640;
 *  owner, 2026-12-13: "not more than 5 tasks shown +9"). */
export const INBOX_MAX = 5;

/** THE LIST, CAPPED: `seats` (in `inboxSeatOrder`) and `bots` mixed in the
 *  one order, `INBOX_MAX` of them at most — fewer where the bar has no room
 *  for that many and the count item (never fewer than `SECTION_SLOTS` seats
 *  in all, `capList`'s floor). The order's tail, tasks and bots alike, goes
 *  behind ONE count item at the list's foot. */
export function inboxItems(seats: readonly RailRow[], bots: readonly BotPulseRow[], slots: number): InboxItem[] {
  const mixed = mixMenuRows<{ rank: number; at: number; item: InboxItem }>([
    ...seats.map((seat) => ({
      item: { kind: "seat" as const, seat },
      rank: menuRank(taskColumn(seat.pulse)),
      at: taskAt(seat.pulse),
    })),
    ...bots.map((bot) => ({ item: { kind: "bot" as const, bot }, rank: menuRank(botColumn(bot.status)), at: botAt(bot) })),
  ]).map((x) => x.item);
  const room = Math.max(slots, SECTION_SLOTS);
  if (mixed.length <= Math.min(INBOX_MAX, room)) return mixed;
  // One seat is the count item's.
  const drawn = Math.min(INBOX_MAX, room - 1);
  const rest = mixed.slice(drawn);
  const hiddenSeats: RailRow[] = [];
  const hiddenBots: BotPulseRow[] = [];
  for (const x of rest) {
    if (x.kind === "seat") hiddenSeats.push(x.seat);
    else if (x.kind === "bot") hiddenBots.push(x.bot);
  }
  return [...mixed.slice(0, drawn), { kind: "more", section: "active", hidden: rest.length, seats: hiddenSeats, bots: hiddenBots }];
}
