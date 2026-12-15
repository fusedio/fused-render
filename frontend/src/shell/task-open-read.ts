// A task you have open is never unread (Workspace scope, exception 1).
//
// Read state used to be set only on a click-through, so a message that arrived
// while the task sat open in the peek (or in a page on its chat) stayed unread
// and the row, the sidebar badge and the notice all kept calling for a task the
// reader was looking at. The rule here: a task opened on screen while the
// reader is here (platform/lib/reader-here: the window visible and the app in
// front) is read, and so is what lands in it while it stays open. A hidden,
// backgrounded or unfocused window marks nothing, so what arrives while you
// are away is still news when you come back (D1631). The whole rule, every
// surface, is THE UNREAD RULE below (D1693).
//
// The decisions are pure (`openTaskKeys`, `autoReadKeys`); the hook at the
// foot only feeds them the peek store, the URL and the visibility state, and
// spends the answer on the one whole-task read call the List's Mark read button
// already makes.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { markTaskUnread, markWholeTaskRead } from "@platform/lib/api";
import type { TaskPulseTask } from "@platform/lib/api";
import { notify } from "@platform/lib/notifications";
import { useReaderHere } from "@platform/lib/reader-here";
import { peekedKeyNow, usePeekedKey } from "@shell/task-peek-store";
import { pokeTasks } from "@shell/tasksPulse";

export interface OpenContext {
  /** The task the side peek shows, if any (`usePeekedKey`). */
  peekedKey: string | null;
  /** `location.search` of this document: a page showing a file in its Claude
   *  mode (`_mode=claude`, an embed window) keeps that chat's params in its
   *  URL, the conversation as `session_id`. */
  search: string;
  /** The reader is here (`useDocumentVisible`): visible and in front. */
  visible: boolean;
  /** Keys a card holds open on screen (`useHoldOpenTask`): the rail's
   *  pressed card, a held favourite's card. */
  held?: readonly string[];
}

/** Keys of the tasks the reader has open and can see right now. */
export function openTaskKeys(tasks: readonly TaskPulseTask[], ctx: OpenContext): string[] {
  if (!ctx.visible) return [];
  let session = "";
  try {
    const q = new URLSearchParams(ctx.search);
    // Only where the page's own mode IS the chat. A `session_id` on any other
    // URL (an old link's, a canvas a task's door opened) is no chat on screen:
    // the window's chats are the right panel's, held open by their own cards.
    if (q.get("_mode") === "claude") session = q.get("session_id") ?? "";
  } catch {
    session = "";
  }
  const held = new Set(ctx.held ?? []);
  const out: string[] = [];
  for (const t of tasks) {
    const peeked = ctx.peekedKey != null && ctx.peekedKey === t.key;
    const onPage = session !== "" && t.session_id === session;
    if (peeked || onPage || held.has(t.key)) out.push(t.key);
  }
  return out;
}

/** Is the reader here (platform/lib/reader-here, D1631): the window visible,
 *  the app in front (focused), this document's tab the shown one? As state, so
 *  the reader coming back re-runs the effect that marks what arrived while
 *  they were away. The name is older than the rule: until D1631 this asked
 *  `document.visibilityState` alone, and a chat left open in a window behind
 *  another app was read as its replies landed. */
export function useDocumentVisible(): boolean {
  return useReaderHere();
}

// A CHAT A CARD HOLDS OPEN (2026-11-11: "status update and unread dot
// clearing from the canvas rail side"). The rail's card (RailPeek) shows a
// chat over any page — a canvas, a folder — that is neither the side peek nor
// the URL's `session_id`, so a reply landing while the reader watched it there
// lit the ring's dot (and raised a "Task finished" notice) for a chat on
// screen. A card that holds a chat open says so here, and the document's one
// open-task reader (`useTaskStatusNotify`) counts it like the peek: marked
// read as it arrives, no notice. Counted, so two holders of one key (the list
// card and the favourite's) let go independently.
const heldOpen = new Map<string, number>();
let heldSnapshot: readonly string[] = [];
// …AND THOSE A CARD OF THE BAR HOLDS, apart (D1648): the left bar's inbox
// keeps a read item's seat under the card it opened, not under a chat that
// merely sits in the right panel — that one would never leave.
const heldByCard = new Map<string, number>();
let cardSnapshot: readonly string[] = [];
const heldListeners = new Set<() => void>();

/** Who holds a chat open: a `card` the bar opened (the rail's window, a
 *  starred task's), or a `pane` (the right panel's chat). */
export type HoldBy = "card" | "pane";

function publishHeld(): void {
  heldSnapshot = Array.from(heldOpen.keys());
  cardSnapshot = Array.from(heldByCard.keys());
  for (const fn of heldListeners) fn();
}

function count(map: Map<string, number>, key: string, by: 1 | -1): void {
  const n = (map.get(key) ?? 0) + by;
  if (n > 0) map.set(key, n);
  else map.delete(key);
}

/** Hold `key` open until the returned release is called (once). */
export function holdOpenTask(key: string, by: HoldBy = "pane"): () => void {
  count(heldOpen, key, 1);
  if (by === "card") count(heldByCard, key, 1);
  publishHeld();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    count(heldOpen, key, -1);
    if (by === "card") count(heldByCard, key, -1);
    publishHeld();
  };
}

/** The keys held open right now, by a card or a pane. */
export function readHeldOpenTasks(): readonly string[] {
  return heldSnapshot;
}

/** The keys a card of the bar holds open right now. */
export function readCardHeldTasks(): readonly string[] {
  return cardSnapshot;
}

function subscribeHeld(fn: () => void): () => void {
  heldListeners.add(fn);
  return () => {
    heldListeners.delete(fn);
  };
}

/** The keys a card of the bar holds open, as state: the left bar's inbox
 *  keeps a read item on the bar while the card it opened still shows its chat
 *  (claude-rail/rail-inbox, D1632), and no longer for a chat in the right
 *  panel (D1648). */
export function useCardHeldTasks(): readonly string[] {
  return useSyncExternalStore(subscribeHeld, readCardHeldTasks, readCardHeldTasks);
}

/** Holds `key` open while it is non-null (a card or a pane showing that chat
 *  to the reader); null holds nothing. */
export function useHoldOpenTask(key: string | null, by: HoldBy = "pane"): void {
  useEffect(() => (key ? holdOpenTask(key, by) : undefined), [key, by]);
}

/** The open-and-visible keys, recomputed on every poll: what raises no
 *  "finished" notice (useTaskStatusNotify). */
export function useOpenTaskKeys(tasks: readonly TaskPulseTask[]): string[] {
  const shown = useShownTaskKeys(tasks);
  const visible = useDocumentVisible();
  return visible ? shown : [];
}

/** The keys whose chat is on screen in this document, the reader here or
 *  not: what the open-chat reader (`useAutoReadOpenTasks`) is handed, so a
 *  chat that stays open while the reader is away is not "opened" again by
 *  their return (D1693). */
export function useShownTaskKeys(tasks: readonly TaskPulseTask[]): string[] {
  const peekedKey = usePeekedKey();
  const held = useSyncExternalStore(subscribeHeld, readHeldOpenTasks, readHeldOpenTasks);
  const search = typeof location === "undefined" ? "" : location.search;
  return openTaskKeys(tasks, { peekedKey, search, visible: true, held });
}

// THE UNREAD RULE (D1693; owner, 2026-12-15: "have a clear unread definition
// and follow it everywhere"). A task is unread while a message of it has
// happened that the reader has not seen. It turns read in three ways only:
//
//   1. OPENED: its chat comes on screen — a press on its ring, row or menu,
//      its window, the panel, its page, the Tasks page's panel — with the
//      reader here (platform/lib/reader-here). A press that CLOSES, keeps or
//      raises a chat already on screen opens nothing, so reads nothing
//      (`chatOnScreen`).
//   2. NEWS ON SCREEN: something new happens (`happened_count` moves: a
//      message typed, a scheduled one firing) in a chat that stays open, with
//      the reader here — or while they were away, on their return.
//   3. BY HAND: "Mark as read", "Mark all as read".
//
// Nothing else: not a close (by its ring, ×, Esc or an outside press), not a
// hover, not a scroll, not a chat that merely stays open. So "Mark as unread"
// (`readFromMenu`) holds until 1 or 2 — the next open AFTER the mark, or
// something new — in every tab: each tab's reader compares the pulse's own
// counter, never a mark held in one document (until D1693 a tab-local set,
// which another tab with the chat open overruled).

/** What says something new happened in a task: how many of its messages have
 *  happened (`happened_count`, D1693) — a hand-made unread mark never moves
 *  it, nor does a reply still streaming. An older server's row has no such
 *  field: the message count and the last happening stand in. */
export function newsMark(t: TaskPulseTask): string {
  if (typeof t.happened_count === "number") return `n${t.happened_count}`;
  return `${(t as { message_count?: number }).message_count ?? ""}:${t.happened_at ?? 0}`;
}

/** Per shown chat: the news mark as of the reader's last look at it while
 *  here, or `null` — opened (or opened while they were away) and not looked
 *  at yet. A chat that leaves the screen leaves this map: its next showing is
 *  a fresh open. */
export type SeenMarks = Map<string, string | null>;

/**
 * The shown keys the reader should mark read now (the rule above): unread,
 * and either opened since the last look (rule 1) or with news since it
 * (rule 2). `shown` is every chat on screen in this document, the reader here
 * or not; `here` gates the reads, never the showing — a chat that stays open
 * while the reader is away is not opened again by their return, so a hand
 * mark on it holds. Updates `seen` in place.
 */
export function autoReadKeys(
  tasks: readonly TaskPulseTask[],
  shown: readonly string[],
  here: boolean,
  seen: SeenMarks,
): string[] {
  const isShown = new Set(shown);
  for (const key of [...seen.keys()]) if (!isShown.has(key)) seen.delete(key);
  const out: string[] = [];
  for (const t of tasks) {
    if (!isShown.has(t.key)) continue;
    if (!seen.has(t.key)) seen.set(t.key, null);
    if (!here) continue;
    const was = seen.get(t.key) ?? null;
    const now = newsMark(t);
    seen.set(t.key, now);
    if (t.unread > 0 && (was === null || was !== now)) out.push(t.key);
  }
  return out;
}

/** Marks read what the rule above says, for the chats this host shows (see
 *  `autoReadKeys`). One request per task at a time; a failed write forgets
 *  the look, so the next poll asks again. */
export function useAutoReadOpenTasks(
  tasks: readonly TaskPulseTask[],
  shown: readonly string[],
): void {
  const inFlight = useRef<Set<string>>(new Set());
  const seen = useRef<SeenMarks>(new Map());
  const here = useReaderHere();
  useEffect(() => {
    for (const key of autoReadKeys(tasks, shown, here, seen.current)) {
      if (inFlight.current.has(key)) continue;
      inFlight.current.add(key);
      void markWholeTaskRead(key)
        .catch(() => {
          if (seen.current.has(key)) seen.current.set(key, null);
        })
        .finally(() => {
          inFlight.current.delete(key);
        });
    }
  }, [tasks, shown.join("\u0000"), here]);
}

/** THE UNREAD A CHAT'S OWN HEAD SHOWS (D1693: one unread state, the ring's).
 *  An open chat is read (rule 1), so while the reader is here its head says
 *  read at once — not the pulse's count until the next poll — and so it does
 *  when news lands in it (rule 2, being read). But a "Mark as unread" made on
 *  it while it shows holds, and the head says so like every ring: once the
 *  pulse has said "read" for this showing, an unread count with no news
 *  since is a hand mark, and is shown. Away, the pulse's count stands. */
export function useHeadUnread(t: TaskPulseTask | null | undefined, open: boolean): number {
  const here = useReaderHere();
  const key = t?.key ?? null;
  const mark = t ? newsMark(t) : "";
  const unread = t?.unread ?? 0;
  const [settled, setSettled] = useState<{ key: string; mark: string } | null>(null);
  useEffect(() => {
    if (!open || !key) {
      setSettled(null);
      return;
    }
    if (unread === 0) setSettled((s) => (s && s.key === key && s.mark === mark ? s : { key, mark }));
  }, [open, key, mark, unread]);
  if (!t) return 0;
  if (!open || !here) return unread;
  return settled && settled.key === key && settled.mark === mark ? unread : 0;
}

/** Is `key`'s chat on screen in this document right now: held open by a card
 *  or the panel, or in the Tasks page's side peek? A press on such a chat's
 *  ring or row closes, keeps or raises it — it opens nothing, so it reads
 *  nothing (rule 1). */
export function chatOnScreen(key: string): boolean {
  return heldOpen.has(key) || peekedKeyNow() === key;
}

// WHO HEARS A HAND-MADE UNREAD MARK: whoever holds a local read mark for the
// task (the rail's hollow ring, ClaudeRail `marks`) lets it go, so the dot
// comes back with the pulse that says so.
const unreadListeners = new Set<(key: string) => void>();

/** Hears every hand-made unread mark; returns the unsubscribe. */
export function onTaskMarkedUnread(fn: (key: string) => void): () => void {
  unreadListeners.add(fn);
  return () => {
    unreadListeners.delete(fn);
  };
}

/** THE MENUS' READ MARK, both ways — every task ⋮ and right-click (rule 3,
 *  and its undo): the whole task read, or its newest message unread again
 *  (`/api/tasks/read` `unread`); the pulse poked to say so. An unread mark
 *  holds until the next open or something new (rule above), wherever its chat
 *  is shown. `after` runs once the server has answered. */
export function readFromMenu(key: string, unread: boolean, after?: () => void): void {
  if (!unread) {
    void markWholeTaskRead(key)
      .catch(() => {})
      .finally(() => {
        after?.();
        pokeTasks();
      });
    return;
  }
  for (const fn of unreadListeners) fn(key);
  // A task with nothing that has happened yet (a scheduled one still
  // pending) has no message to take back: the server changes nothing, and
  // says so with a count of zero — said here, not passed off as done
  // (CodeRabbit, PR #2850).
  void markTaskUnread(key)
    .then((res) => {
      if (res.unread === 0) notify({ title: "Nothing to mark unread yet — no message has arrived" });
    })
    .catch(() => {})
    .finally(() => {
      after?.();
      pokeTasks();
    });
}
