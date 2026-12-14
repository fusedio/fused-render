// A task you have open is never unread (Workspace scope, exception 1).
//
// Read state used to be set only on a click-through, so a message that arrived
// while the task sat open in the peek (or in a page on its chat) stayed unread
// and the row, the sidebar badge and the notice all kept calling for a task the
// reader was looking at. The rule here: while a task is open AND the reader is
// here (platform/lib/reader-here: the window visible and the app in front),
// every unread message on it is marked read as the poll reports it. A hidden,
// backgrounded or unfocused window marks nothing, so what arrives while you
// are away is still news when you come back (D1631).
//
// The decisions are pure (`openTaskKeys`, `unreadOpenKeys`); the hook at the
// foot only feeds them the peek store, the URL and the visibility state, and
// spends the answer on the one whole-task read call the List's Mark read button
// already makes.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { markWholeTaskRead } from "@platform/lib/api";
import type { TaskPulseTask } from "@platform/lib/api";
import { useReaderHere } from "@platform/lib/reader-here";
import { usePeekedKey } from "@shell/task-peek-store";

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

/** Of the open keys, those whose row still reports unread messages. */
export function unreadOpenKeys(tasks: readonly TaskPulseTask[], open: readonly string[]): string[] {
  const want = new Set(open);
  return tasks.filter((t) => want.has(t.key) && t.unread > 0).map((t) => t.key);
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

/** The open-and-visible keys, recomputed on every poll. */
export function useOpenTaskKeys(tasks: readonly TaskPulseTask[]): string[] {
  const peekedKey = usePeekedKey();
  const visible = useDocumentVisible();
  const held = useSyncExternalStore(subscribeHeld, readHeldOpenTasks, readHeldOpenTasks);
  const search = typeof location === "undefined" ? "" : location.search;
  return openTaskKeys(tasks, { peekedKey, search, visible, held });
}

// MARKED UNREAD BY HAND (D1640; owner, 2026-12-13: "give option to make tasks
// unread in kebab menu of tasks and on right"). An open chat reads its news
// as it lands (above), which would undo an unread mark put on it while it is
// on screen — so until D1640 the menus offered no such mark there. A key
// marked unread by hand is now left alone by the open-task reader until its
// chat leaves the screen: the mark stands while the reader looks at it, and
// the NEXT open reads it as any other.
const keptUnread = new Set<string>();
const keptListeners = new Set<(key: string) => void>();

/** `key` was marked unread by hand: the open-task reader leaves it be until
 *  it is no longer open, and whoever holds a local read mark for it (the
 *  rail's hollow ring) hears so. */
export function keepTaskUnread(key: string): void {
  keptUnread.add(key);
  for (const fn of keptListeners) fn(key);
}

/** `key` was marked read by hand: no longer kept. */
export function letTaskRead(key: string): void {
  keptUnread.delete(key);
}

/** Hears every hand-made unread mark; returns the unsubscribe. */
export function onTaskKeptUnread(fn: (key: string) => void): () => void {
  keptListeners.add(fn);
  return () => {
    keptListeners.delete(fn);
  };
}

/** The open keys the reader should mark read: unread, and not kept unread by
 *  hand. A kept key whose chat is no longer open is let go — only while the
 *  reader is `here`: away, nothing counts as open (`openTaskKeys`), and a
 *  chat still on screen must keep its mark for their return. */
export function autoReadKeys(tasks: readonly TaskPulseTask[], open: readonly string[], here = true): string[] {
  if (here) {
    const isOpen = new Set(open);
    for (const key of [...keptUnread]) if (!isOpen.has(key)) keptUnread.delete(key);
  }
  return unreadOpenKeys(tasks, open).filter((key) => !keptUnread.has(key));
}

/** Marks every unread message of an open, visible task read. One request per
 *  task at a time: the next poll reports the new count, and a still-unread
 *  answer after a failed write is simply asked again. */
export function useAutoReadOpenTasks(
  tasks: readonly TaskPulseTask[],
  open: readonly string[],
): void {
  const inFlight = useRef<Set<string>>(new Set());
  const here = useReaderHere();
  useEffect(() => {
    for (const key of autoReadKeys(tasks, open, here)) {
      if (inFlight.current.has(key)) continue;
      inFlight.current.add(key);
      void markWholeTaskRead(key)
        .catch(() => {})
        .finally(() => {
          inFlight.current.delete(key);
        });
    }
  }, [tasks, open.join("\u0000"), here]);
}
