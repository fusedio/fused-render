// THE SIDEBAR RAIL'S RIGHT-CLICK on a Recent icon (owner, 2026-12-09): the
// explorer's own menu for the thing — bar-menus' `entryMenu` for an app or a
// canvas, from the same row builders. An app's is that and nothing more
// (owner, 2026-12-09); a canvas keeps the rail's own group after it — its
// Rename…, the task verbs, and Hide. No Open / Open in new tab: a click on the
// icon opens it. A folder that is gone keeps the explorer rows, disabled.
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { archiveCurrentAppTasks, archiveTask, markWholeTaskRead } from "@platform/lib/api";
import { announceBotsChanged, botHasUnread, botsRowsNow, publishBots, type BotPulseRow } from "@platform/lib/botsPulse";
import { api, expertApi, markBotSeen } from "@apps/bots/lib/api";
import { MI, STUCK_ROWS } from "@apps/bots/components/menuIcons";
import { notify } from "@platform/lib/notifications";
import { ignoreBot, retryBot, stuckNow } from "@apps/bots/state/stuck-actions";
import { botFailed } from "@platform/lib/bot-status";
import { entryMenu, type EntryMenuRows } from "@apps/explorer/lib/bar-menus";
import { pokeTasks, readTasksRows } from "@shell/tasksPulse";
import { BULK_CONCURRENCY, runPool } from "@shell/task-selection";

export interface RailRowActions {
  /** A canvas's own Rename… (the server and the clone together); absent, the
   *  row shows disabled. Not on an app: its Rename app… is the explorer's. */
  onRenameCanvas?: () => void;
  onRead: () => void;
  onArchive: () => void;
  onHide: () => void;
}

/** A GROUP OF TASKS' TWO ROWS — read them all, archive them all: a canvas's
 *  tasks here, and the right rail's count item's hidden tasks (ClaudeRail
 *  `openMoreMenu`; owner, 2026-12-10: its right-click "consistent with the
 *  left rail canvas menu extras"). One copy of the words and marks. */
export function railTasksRows(on: { onRead: () => void; onArchive: () => void }): MenuEntry[] {
  return [
    { label: "Mark all tasks as read", icon: MenuIcons.unread, onClick: on.onRead },
    { label: "Archive all tasks", icon: MenuIcons.compress, onClick: on.onArchive },
  ];
}

/** "ARCHIVE ALL TASKS", ONE DOOR for both rails (owner, 2026-12-10: the
 *  right rail's count item "consistent with the left rail canvas menu"): a
 *  canvas's folder in one call (`/api/current-apps/archive`), or the count
 *  item's hidden tasks one by one through `/api/tasks/archive` by task key
 *  (a never-run scheduled task has a key and no session; a few at a time,
 *  the Tasks page's bulk pace). The left rail's behaviour for both:
 *  everything asked for is archived, quietly, with NO teardown — no live
 *  session stopped, no worktree removed (`_archive_folder`'s
 *  `teardown=False`) — and the listing is read again. */
export function archiveAllTasks(what: { folder: string } | { keys: readonly string[] }): void {
  const run: Promise<unknown> =
    "folder" in what
      ? archiveCurrentAppTasks(what.folder)
      : runPool([...what.keys], BULK_CONCURRENCY, (key) => archiveTask(key, { teardown: false }));
  void run.catch(() => {}).finally(() => pokeTasks());
}

/** THE TASKS AND BOTS DOORS' RIGHT-CLICK (owner, 2026-12-11): "Open" — the
 *  door's own press — and "Mark all as read" over everything that door's
 *  dot counts. Nothing else; the rail's other doors keep no menu. */
export function railDoorRows(on: { onOpen: () => void; onRead: () => void }): MenuEntry[] {
  return [
    { label: "Open", icon: MenuIcons.open, onClick: on.onOpen },
    "separator",
    { label: "Mark all as read", icon: MenuIcons.unread, onClick: on.onRead },
  ];
}

/** A `contextmenu` the KEYBOARD raised (the ContextMenu key, Shift+F10):
 *  no pointer behind it — `pointerType` "" is Chromium's word for a
 *  key-made event. Its menu takes the focus, as the tab strip's does
 *  (CodeRabbit, PR #2850); a pointer's menu never does. */
export const fromKeyboard = (e: { nativeEvent: Event }): boolean =>
  (e.nativeEvent as Partial<PointerEvent>).pointerType === "";

/** EVERY UNREAD TASK READ (the Tasks door's "Mark all as read"): each task
 *  the pulse holds unread, whole (`markWholeTaskRead`, the ring's own read),
 *  a few at a time at the Tasks page's bulk pace. The door's "finished, not
 *  read" dot goes with the unread counts it is made of — no visit stamp, which
 *  would also dismiss a completion that landed mid-way and was never read
 *  (CodeRabbit on #2850). */
export function markAllTasksRead(): void {
  const keys = readTasksRows()
    .filter((t) => t.unread > 0 && t.status !== "archived")
    .map((t) => t.key);
  void runPool(keys, BULK_CONCURRENCY, (key) => markWholeTaskRead(key))
    .catch(() => {})
    .finally(() => pokeTasks());
}

/** BOTS' THREADS READ (the Bots door's "Mark all as read", a pinned bot's
 *  "Mark as read"): there is no bulk read, so each unread bot's own mark
 *  (`markBotSeen`, the thread's open) at its newest message — the dots
 *  cleared here at once, as the Bots page's own mark clears them. Experts
 *  carry no read mark. No ids: every bot. */
export function markBotsRead(ids?: readonly string[]): void {
  const rows = botsRowsNow();
  const newest = (b: BotPulseRow) => (typeof b.news_seq === "number" ? b.news_seq : b.seq || 0);
  // A hidden bot is not on the door's count (botsPulse): not on its read.
  const unread = rows.filter((b) => !b.expert && botHasUnread(b) && (ids ? ids.includes(b.id) : !b.hidden));
  if (unread.length === 0) return;
  const marks = unread.map((b) =>
    markBotSeen(b.id, newest(b)).catch(() => {
      // A REFUSED MARK PUTS ITS DOT BACK (CodeRabbit, PR #2850), unless a
      // pulse has already replaced the row with the server's word.
      publishBots(botsRowsNow().map((r) => (r.id === b.id && r.seen_seq === newest(b) ? { ...r, seen_seq: b.seen_seq } : r)));
    }),
  );
  // EVERY OTHER WINDOW HEARS IT (D1690): their left bars read the pulse on
  // a 30 s clock, so their rings, the count item's list and its count kept
  // the read bots that long. Once the marks are on the server, the signal
  // (botsPulse `announceBotsChanged`) has each ask now.
  void Promise.allSettled(marks).then(() => announceBotsChanged());
  const seen = new Set(unread.map((b) => b.id));
  publishBots(rows.map((b) => (seen.has(b.id) ? { ...b, seen_seq: newest(b) } : b)));
}
export const markAllBotsRead = (): void => markBotsRead();

const refused = (e: unknown): void => void notify({ title: String((e as Error | null)?.message || e), tone: "error" });

/** A PINNED BOT'S RIGHT-CLICK (owner, 2026-12-11: "consistent with the task
 *  menu"), the Bots page menu's own rows a rail ring can act on with no Bots
 *  page behind it (apps/bots menuIcons `menuItems`, BotMenu
 *  `runMenuAction`): Open (the ring's press) and Open in Bots (its page),
 *  then Retry and Ignore (only in `error`, D1699), then Mark as read (when
 *  there is news past the mark), then Unpin — the
 *  bots backend's flag, or an expert's own pin — which takes it off the
 *  rail. The page's dialogs (Settings, Skills, Routines, Export, Clone,
 *  Delete) stay the page's. */
export function botRingRows(
  b: BotPulseRow,
  on: { onOpen: () => void; onOpenPage: () => void },
  /** The text Retry sends, or null for no Retry row. An open menu passes what
   *  it opened with, so a poll that lands late adds no row under the pointer. */
  retry: string | null = stuckNow(b.id, b.status)?.retry ?? null,
): MenuEntry[] {
  const rows: MenuEntry[] = [
    { label: "Open", icon: MenuIcons.open, onClick: on.onOpen },
    { label: "Open in Bots", icon: MI.live, onClick: on.onOpenPage },
  ];
  // A RED BOT'S RETRY AND IGNORE (D1699; owner, 2026-12-15: "only add bots
  // right click Ignore / Retry if it is in that state. If not then we don't
  // show those options"): the banner above its composer, as rows — Ignore
  // while it is in `error`, Retry only when the banner would offer it (its
  // failed task's text known: apps/bots state/stuck-actions `stuckNow`, the
  // store's events, which the right-click loaded). The presses are the
  // banner's; a refusal leaves the face red and says why.
  if (!b.expert && botFailed(b.status)) {
    rows.push("separator");
    if (retry) rows.push({ ...STUCK_ROWS.retry, icon: MI.retry, onClick: () => void retryBot(b, retry).catch(refused) });
    rows.push({ ...STUCK_ROWS.ignore, icon: MI.ignore, onClick: () => void ignoreBot(b).catch(refused) });
  }
  if (!b.expert && botHasUnread(b)) {
    rows.push("separator", { label: "Mark as read", icon: MI.read, onClick: () => markBotsRead([b.id]) });
  }
  // PIN, OR UNPIN, whichever it is not (D1640; owner, 2026-12-13: "allow pin
  // options to be shown in right click"): an inbox bot's ring (D1632) is
  // there for its news, and Pin seats it at the bar's foot for good.
  rows.push(
    "separator",
    b.pinned === true
      ? { label: "Unpin", icon: MI.unpin, onClick: () => pinBot(b, false) }
      : { label: "Pin", icon: MI.pin, onClick: () => pinBot(b, true) },
  );
  return rows;
}

/** On or off the rail's foot: the pin flag (the Bots page's "Pin to top" /
 *  "Unpin"), the ring moved at once, the server's answer read back on the
 *  next poll. */
function pinBot(b: BotPulseRow, pinned: boolean): void {
  const call = b.expert ? expertApi.pin(b.id, pinned) : api.flag(b.id, { pinned });
  void call.catch(() => {});
  publishBots(botsRowsNow().map((x) => (x.id === b.id ? { ...x, pinned } : x)));
}

export function railRowMenu(
  row: { canvas: boolean; exists: boolean },
  rows: EntryMenuRows,
  on: RailRowActions,
): MenuEntry[] {
  const explorer = entryMenu(row.canvas ? "canvas" : "app", rows).map((r) =>
    r === "separator" || row.exists ? r : { ...r, disabled: true },
  );
  if (!row.canvas) return explorer;
  const rail: MenuEntry[] = [
    { label: "Rename…", icon: MenuIcons.rename, disabled: !on.onRenameCanvas, onClick: () => on.onRenameCanvas?.() },
    "separator",
    ...railTasksRows(on),
    "separator",
    { label: "Hide from canvases", icon: MenuIcons.trash, onClick: on.onHide },
  ];
  return explorer.length ? [...explorer, "separator", ...rail] : rail;
}
