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
