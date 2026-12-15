// More options (⋮) — the chat's one menu (T:4003-4032 markup,
// T:13120-13470 behaviour, inventory 04 §F).
//
// THREE items, exactly the template's: the terminal hand-off, Archive/Unarchive
// and Delete task (words: platform/lib/task-actions). "What was sent" was a fourth here for one revision and
// is gone (Akshil, 2026-09-08): T opens that panel from a RECEIPT ROW under the
// bubble it belongs to, where "what was sent" names one turn — in a menu that
// hangs off the whole conversation the same three words name nothing in
// particular, and the reader has to guess which turn they would get.
//
// ON THE LANDING PAGE the menu is REAL and has one item — "New session in
// terminal" (T's `#kebabpop` home state, T:13415). It was drawn inert here,
// which is the one thing a control must never be: the item that does exist
// there needs no session, it hands the FOLDER to a terminal.
//
// Every label is decided at OPEN time because each names
// something that changes without a reload: the session param (the terminal
// item's verb), and the task behind this chat (whether the archive item exists
// at all, and which way it reads). `applyArchiveOpt` draws from what the page
// already knows, SYNCHRONOUSLY, so the item is in the menu's first paint;
// `refreshArchiveOpt` then re-reads the listing and corrects a WORD rather than
// the menu's height (T:13130-13140, 2026-08-24).
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCheck, MessagesSquare, PanelRight, Star } from "lucide-react";
import { MenuIcons } from "@platform/ui/MenuIcons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";
import {
  RUN_BLOCKED_HINT,
  TASK_ACTION_LABELS,
  blockedActionLabel,
  terminalActionLabel,
} from "@platform/lib/task-actions";
import {
  TASK_ICON_ARCHIVE,
  TASK_ICON_COPY,
  TASK_ICON_DOWNLOAD,
  TASK_ICON_TERMINAL,
  TASK_ICON_TRASH,
  TASK_ICON_UNARCHIVE,
} from "@platform/ui/TaskActionIcons";
import {
  archiveTask,
  downloadTaskTranscript,
  unarchiveTask,
  type Task,
} from "@platform/lib/api";
import { EraseTaskModal } from "@platform/ui/EraseTaskModal";
import { CHAT_ACTIVITY_KEY, TASKS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { PENDING_KEY_PREFIX } from "@platform/lib/queue";
import { canRunInTerminal, useCanRunInTerminal, openTerminal } from "@platform/lib/terminalDockStore";
import { copyPendingText } from "@platform/lib/clipboard";
import { notify } from "@platform/lib/notifications";
import { fetchTerminalCommand as fetchAgentTerminalCommand } from "../protocol/agent";
import { forgetSessionSeed } from "./useRecentTasks";
import { useAgent } from "./agent-context";
import ContextMenu, { type MenuItem } from "@platform/ui/ContextMenu";
import { archiveNeedsConfirm, useArchiveConfirm, type ArchiveFacts } from "@shell/archive-confirm";
import { readListingOnce, readTasksRows, useTasksPulseRows } from "@shell/tasksPulse";
import { readFromMenu } from "@shell/task-open-read";
import { agentNamed, isBackendOff, useAgentBackends } from "@platform/lib/agent-backends";

/** Live by the listing's own clock (T:13166-13169). `needs_attention` is NOT
 *  here (Akshil, 2026-10-19): a run parked on a permission card is one the
 *  server stops itself on delete, and archive never minded a run at all. */
const RUNNING_STATES = new Set<Task["status"]>([
  "in_progress",
]);

/** Page-level, like T's `archiveStates` / `taskIds` / `taskRunning`: the answer
 *  outlives one open, and `undefined` ("not asked") is NOT `null` ("there is no
 *  task") — unknown keeps the items hidden, because inventing a verb for a task
 *  we have not confirmed is how a menu offers to archive something that is not
 *  there (T:13141-13160). */
const archiveStates = new Map<string, boolean | null>();
const taskIds = new Map<string, string>();
const taskRunning = new Map<string, boolean>();

/** These outlive one chat and one mount, so they are CAPPED: a shell left open
 *  for a day visits a great many sessions, and three entries each for all of
 *  them is a leak with no upper bound. Oldest first — the answer for the session
 *  on screen is the one just written. */
const TASK_CACHE_MAX = 200;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.set(key, value);
  while (map.size > TASK_CACHE_MAX) {
    const oldest = map.keys().next().value as string;
    map.delete(oldest);
  }
}

/** Test/host seam: the caches are keyed by session id and a deleted session
 *  must not leave a stale answer behind (T:13348-13351). */
export function forgetTaskCaches(sessionId: string): void {
  archiveStates.delete(sessionId);
  taskIds.delete(sessionId);
  taskRunning.delete(sessionId);
}

/** One `/api/tasks` read per session id ONCE THE NUMBER HAS LANDED: a task
 *  number does not change after it is allocated, so a poll would buy nothing
 *  (T:12660-12672). Before it lands is the opposite case — see `ASK_AGAIN_MS`.
 *
 *  A SET OF WAITERS, not a bare "in flight" flag. A session really does get
 *  read by two mounts at once — a card and its own TaskPeek are exactly that —
 *  and a flag made the second mount skip the read AND the `bump` that follows
 *  it, so that one sat on the session hash until something unrelated
 *  re-rendered it. The read is still one read; every mount waiting on it is
 *  woken when it lands. */
const inflight = new Map<string, Set<() => void>>();

/**
 * WHEN TO ASK AGAIN, and it is not "never" (R2-9).
 *
 * "One read, ever" was right about a number that exists and wrong about the
 * moment this hook is most often called: a chat that has just started has a
 * session id seconds before `/api/tasks` has a row for it, so the one read came
 * back with nothing, nothing was cached, and the header printed a truncated
 * session hash until the reader reloaded the page (Akshil, 2026-09-08 — "shows
 * the session id instead of TASK-xxx, and only updates after reload").
 *
 * So the read repeats, on a DECAYING schedule and only while the answer is
 * still missing — four asks over about fifteen seconds, which covers the
 * scheduler allocating the row, and then it stops. It is not a poll: the moment
 * a number lands the schedule is torn down and never runs again for that
 * session, and every other source of an answer (the tasks-changed event, this
 * document's own chat-activity stamp) short-circuits the wait.
 */
export const ASK_AGAIN_MS = [900, 2500, 5000, 8000];

/**
 * T:12696 `showSession` + T:12705 `loadTaskId` — THE TASK NUMBER FOR THIS CHAT,
 * read on entering a session rather than on opening the menu.
 *
 * The number is what the header prints (`#session`) and what the delete confirm
 * names, and the same listing read answers the kebab's "is there a task behind
 * this chat, and which way is it filed" — which is why T does one read here and
 * has the menu paint from what it already knows (T:12681-12684).
 *
 * FAILS OPEN to the session hash, like everything else that reads this listing:
 * an unreadable `/api/tasks`, or a session so new the listing has not seen it,
 * costs the better name and never the cell. Nothing is cached on that path, so
 * the next session change tries again.
 */
export function useTaskId(sessionId: string): string {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!sessionId || taskIds.has(sessionId)) return;
    let live = true;
    const timers: number[] = [];
    const wake = () => {
      if (live) bump((n) => n + 1);
    };

    /** One read, shared with any other mount asking for the same session in the
     *  same window. Resolves when the answer (or the failure) has landed.
     *
     *  THE DOCUMENT'S HELD LISTING when it has the answer (tasksPulse
     *  `readListingOnce`): a number never changes once allocated, so any
     *  listing that has it is right. Held rows WITHOUT this session's number —
     *  a chat that has only just started — are no answer, and the first ask
     *  waits for a read that starts now, as the old direct read did. Asking
     *  AGAIN means the rows did not have it, so the retries and the pushes ask
     *  for a read that starts now too. */
    const ask = (fresh: boolean): Promise<void> => {
      // Someone else is already asking: join their wake-up list rather than
      // firing a second identical read (and rather than silently going without
      // an answer, which is what a bare flag did).
      const joined = inflight.get(sessionId);
      if (joined) {
        joined.add(wake);
        return Promise.resolve();
      }
      const waiters = new Set<() => void>([wake]);
      inflight.set(sessionId, waiters);
      return readListingOnce({
        fresh,
        needs: (rows) => rows.some((t) => t && t.key === sessionId && !!t.task_id),
      })
        .then((tasks) => {
          const task = tasks.find((t) => t && t.key === sessionId);
          // Recorded BEFORE the number check, and the order matters: a task with
          // no number allocated yet is still a task the kebab can archive, and
          // `null` is the real answer "this chat is not a task" (T:12712-12718).
          remember(archiveStates, sessionId, task ? task.status === "archived" : null);
          remember(taskRunning, sessionId, !!task && RUNNING_STATES.has(task.status));
          if (task?.task_id) remember(taskIds, sessionId, String(task.task_id));
        })
        .catch(() => {
          // The hash stands.
        })
        .finally(() => {
          inflight.delete(sessionId);
          // Every mount that was waiting, not just the one that asked.
          for (const waiter of [...waiters]) waiter();
        });
    };

    /** Ask, and — while the answer is still missing — arrange to ask again.
     *  `at` is the index into `ASK_AGAIN_MS`, so the schedule decays and ENDS;
     *  a session that never becomes a task stops costing reads. */
    const askThen = (at: number) => {
      void ask(at > 0).then(() => {
        if (!live || taskIds.has(sessionId)) return;
        const wait = ASK_AGAIN_MS[at];
        if (wait === undefined) return;
        timers.push(window.setTimeout(() => askThen(at + 1), wait));
      });
    };
    askThen(0);

    // THE TWO PUSHES, either of which beats the timer above. `tasks-changed` is
    // announced by this document's own run controller the moment a turn starts
    // (protocol/run-controller.ts), which is the same moment the row is created;
    // the storage stamp is every OTHER document's chat saying the same thing
    // (CHAT_ACTIVITY_KEY, which ClaudeChat stamps). Both are pokes, not payloads, so both
    // land on one handler.
    const poke = () => {
      if (!live || taskIds.has(sessionId)) return;
      void ask(true);
    };
    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key === CHAT_ACTIVITY_KEY) poke();
    };
    window.addEventListener(TASKS_CHANGED_EVENT, poke);
    window.addEventListener("storage", onStorage);
    return () => {
      live = false;
      for (const id of timers) window.clearTimeout(id);
      window.removeEventListener(TASKS_CHANGED_EVENT, poke);
      window.removeEventListener("storage", onStorage);
      inflight.get(sessionId)?.delete(wake);
    };
  }, [sessionId]);
  if (!sessionId) return "";
  const known = taskIds.get(sessionId);
  if (known) return known;
  // A `pending:<entry>` KEY IS NOT A HASH, and the fail-open below would print
  // it as one: `"pending:8f2…".slice(0, 8)` is the literal word "pending:", which
  // is what the header of a queued new chat showed until the listing caught up
  // (Akshil, 2026-09-12). There is nothing to fall back TO for this kind of key —
  // the conversation has no session id yet — so the honest answer is nothing, and
  // the caller's own next source (`sched/waiting.headerTaskId`) supplies the
  // number the admission already minted.
  if (sessionId.startsWith(PENDING_KEY_PREFIX)) return "";
  // The hash paints first and stays up until the number lands, so the answer to
  // a slow listing is the old label rather than a gap (T:12698).
  return sessionId.slice(0, 8);
}

/** What the listing knows about this chat, for the caller's own reads (the
 *  erase dialog wants the number). */
export function knownTaskId(sessionId: string): string | undefined {
  return taskIds.get(sessionId);
}

export interface KebabProps {
  file: string | null;
  sessionId: string;
  /** The trigger, so the erase dialog can put focus back where it came from on
   *  every close path (T:13293, 13319-13321). */
  btnRef?: React.MutableRefObject<HTMLElement | null>;
  /** The landing page's menu: ONE item, "New session in terminal", which is
   *  all T offers there (T:13415) and all that can mean anything without a
   *  session. The ⋮ rides the same seat in both views (T's `#kebab` is on the
   *  `#anntools` strip both keep) so it never appears out of nowhere on
   *  entering a chat. */
  landing?: boolean;
  /** This page's own turn: `body.running`'s replacement. Live by EITHER clock
   *  — the listing's word or ours (T:13166). */
  running: boolean;
  /** A permission or question card is OPEN on this chat (`openCardIds`). The
   *  page's own `running` stays true while the turn waits on it, and that is
   *  not the kind of live Archive and Delete step back from: the run is going
   *  nowhere until someone answers, and deleting is an answer (the server
   *  denies the card and ends the run). So an open card lifts `running`'s
   *  hold on the two items; the listing's `in_progress` still holds. */
  asking?: boolean;
  /** The task's archive facts, where the caller has them (the rail's rings and
   *  windows): a Done task still holding a live background job asks before
   *  Archive stops it, as the rail head's archive button does
   *  (`archiveNeedsConfirm`). Absent: only an open card asks. */
  archiveFacts?: ArchiveFacts;
  /** The session is GONE. Every cache keyed by it is dropped here (this menu
   *  owns them), so the caller only has to leave the transcript — "Back to
   *  chats" IS the way out (T:13352-13366). */
  onErased?(sessionId: string): void;
  /** The task is FILED. Archive is the other item here that carries the reader
   *  off this chat, and it leaves the same way Delete does — back to the
   *  landing (Akshil, 2026-10-14: "when archiving a task, it should go back to
   *  main new claude page"). Fired on a successful ARCHIVE only: an unarchive
   *  is the reader choosing to keep reading what they are on, and a failure
   *  keeps them here with the error on the item. */
  onArchived?(sessionId: string): void;
  /**
   * A COMMENT ROUND OR A WALKTHROUGH OWNS THE PAGE — `useAnnotations().locked`,
   * which is T's `annNavLocked()` (T:6888, and its refusals at T:18181/18779).
   *
   * The nav lock exists because the notes are about the app beside this chat, so
   * anything that carries the reader off it has to wait; Archive and Delete are
   * the two items in this menu that do exactly that, and the same lock that
   * greys ← Chats and every recent row (`.chat-root.annlock`, `ann.css`) has to
   * reach them too. Archiving the task a mode is armed against files the
   * conversation out from under a round with unsent notes in it, and deleting it
   * takes the round's destination away entirely (owner, 2026-09-10, P3R1-5).
   *
   * DISABLED with a reason, not hidden: unlike "there is no task behind this
   * chat", this is a state the reader put the page into and can take it out of
   * again in one gesture — so the item stays where it was and the tooltip names
   * the gesture (`NAV_LOCKED_REASON`, "Finish or discard the notes first").
   */
  locked?: boolean;
  /** Why, for the item's `title` — `NAV_LOCKED_REASON`. A prop rather than an
   *  import so this menu owns no vocabulary of the annotation subsystem's. */
  lockedReason?: string;
  /**
   * THIS CHAT'S WORK IS STILL IN ITS FOLDER'S LINE — the task row says `queued`,
   * or this conversation is a message that has never run (Akshil, 2026-09-12).
   *
   * Two items go, and for the same reason: there is no session behind this chat
   * yet. "Open in terminal" would hand the reader a `claude --resume` for a
   * conversation that does not exist, and Archive would file work that has not
   * happened — which this page spells Delete, and Delete STAYS.
   *
   * HIDDEN, not disabled, like everything else in this menu whose precondition
   * the reader cannot act on from inside it (T:13100-13108).
   */
  queued?: boolean;
  /** BREAKOUT PICK MODE's door (the bar's old button). Passed only where a
   *  breakout can start; absent, no item is drawn. */
  breakout?: { picking: boolean; onToggle: () => void };
  /**
   * THE HOST'S OWN DOORS, in the first group after Breakout
   * (shell/TaskHead; design.md "One task head, everywhere"). The shared task
   * head folds its ↗ Open into this menu when the row runs out of width, and a
   * task whose folder is gone shows the same door greyed with why — the host
   * knows both facts, this menu only seats them. Absent or empty: the menu it
   * always was.
   */
  extraItems?: KebabExtraItem[];
  /**
   * THE RAIL'S OWN ROWS, in the first group (owner, 2026-12-11: the task's
   * right-click had "no option to add to fav or mark unread … first line
   * show the same things we show in tooltip, then the options"). Most-used
   * first, then the hand-offs, then filing — the one order of both faces
   * (rail-task-menu `railTaskMenu` hands them to the ring's right-click and
   * the rail window's ⋮ alike). Each absent: no row.
   *   * `openChat`: the chat into the right panel — only where it is not on
   *     screen already (a right-clicked ring, never the ⋮ of its own head);
   *   * `favourite`: the head's star, as words;
   *   * `unread`: read or unread, whichever the task is not. Absent, the
   *     menu finds the task by `sessionId` in the pulse and offers the same
   *     row (D1693: every task menu has it).
   */
  openChat?: (() => void) | undefined;
  favourite?: { on: boolean; onToggle: () => void } | undefined;
  unread?: { on: boolean; onToggle: () => void } | undefined;
}

/** One host row (`KebabProps.extraItems`): a label, its mark, the press. */
export interface KebabExtraItem {
  label: string;
  icon?: React.ReactNode;
  onClick(): void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
}


/** One row of the task menu as both of its faces draw it — the ⋮ (`Kebab`)
 *  and the right-click (`TaskContextMenu`): the app's menu row
 *  (`@platform/ui/ContextMenu`'s `MenuItem`) plus a stable `id` and
 *  `keepOpen`, a row whose press reports back INSIDE the row (the terminal
 *  hand-offs, the download's failure) before the menu goes. */
export type TaskMenuRow = (MenuItem & { id: string; keepOpen?: boolean }) | "separator";

/** Seed the page's answer for a chat the menu has not read yet — a host that
 *  already holds the task's row (a rail ring right-clicked) — so Archive and
 *  Delete are in the menu's first paint rather than arriving with the listing
 *  read. Never over an answer already held: that one may be an optimistic
 *  flip whose call is still out. */
export function primeTaskMenu(
  sessionId: string,
  facts: { archived: boolean; running: boolean; taskId?: string | null },
): void {
  if (!sessionId || archiveStates.has(sessionId)) return;
  remember(archiveStates, sessionId, facts.archived);
  remember(taskRunning, sessionId, facts.running);
  if (facts.taskId && !taskIds.has(sessionId)) remember(taskIds, sessionId, String(facts.taskId));
}

/**
 * THE TASK MENU, ONE BUILDER (owner, 2026-12-10: "same menu on kebab and
 * right-click … never a second list"). Everything the ⋮ knows and does — its
 * labels decided at open time, the listing re-reads, the in-row reports, the
 * archive confirm and the erase dialog — and the ROWS it draws, in the one
 * order (platform/lib/task-actions). `Kebab` draws them in its dropdown,
 * `TaskContextMenu` at the pointer.
 *
 * `idle`: the menu is shut and nothing of its own is still on screen or in
 * flight (a dialog, an archive or a download call) — when a right-click's
 * host may let it go.
 */
export function useTaskMenu(
  {
    file,
    sessionId,
    btnRef,
    landing,
    running,
    onErased,
    onArchived,
    locked = false,
    lockedReason,
    queued = false,
    breakout,
    asking = false,
    archiveFacts,
    extraItems,
    openChat,
    favourite,
    unread: unreadProp,
  }: KebabProps,
  startOpen: boolean,
) {
  const [open, setOpen] = useState(startOpen);
  // MARK AS READ / UNREAD ON EVERY TASK MENU (D1693; owner, 2026-12-15:
  // "in kebab menu everywhere for tasks let's have mark as unread options").
  // A host that knows the task's read state better (the rail, whose press
  // hollows a ring before the pulse agrees) hands it in; every other ⋮ — the
  // panel's chat, a chat page, the Tasks page's panel, a card's — finds the
  // task by its session in the shared pulse, read while the menu is open.
  useTasksPulseRows(open && !unreadProp && !!sessionId);
  const pulseRow = open && !unreadProp && sessionId
    ? readTasksRows().find((r) => r.session_id === sessionId) ?? null
    : null;
  const unread = unreadProp ?? (pulseRow
    ? { on: pulseRow.unread > 0, onToggle: () => readFromMenu(pulseRow.key, !(pulseRow.unread > 0)) }
    : undefined);
  const [erasing, setErasing] = useState(false);
  /** Archive and download calls still out (`idle`). */
  const [working, setWorking] = useState(0);
  /** Bumped whenever a cache write should repaint the items. */
  const [rev, setRev] = useState(0);
  const [terminalLabel, setTerminalLabel] = useState("");
  const [copyLabel, setCopyLabel] = useState("");
  const [archiveLabel, setArchiveLabel] = useState("");
  const [downloadLabel, setDownloadLabel] = useState("");
  /** A press in flight, or its confirmation still on screen, OWNS its item:
   *  a listing read landing in that window must not overwrite the words
   *  (T:13143-13150). */
  const busy = useRef(false);
  const timers = useRef<number[]>([]);
  const canRun = useCanRunInTerminal();
  // "Open Copilot in terminal" (D18): the agent's own word, since the
  // command this hands over is that agent's `--resume`. ONE helper for the
  // item's resting label and the two places that put it back, and gated like
  // TaskPeek's item (`agentNamed`): with only Claude to name, the words are the
  // ones this menu always said, handed in as `claudeWords`.
  const agent = useAgent();
  useAgentBackends();
  const agentOff = isBackendOff(agent.backend);
  // The words come from platform/lib/task-actions, the Tasks peek's source too.
  const restingTerminal = useCallback(
    () => terminalActionLabel(agentNamed(agent.backend) ? agent.label : null, !!sessionId),
    [agent.backend, agent.label, sessionId],
  );

  // Whether this menu is still in the tree: a press whose answer lands after
  // it has gone (a rail right-click's host is replaced by the next task's
  // menu) reports somewhere that is (`onDownload`).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const id of timers.current) window.clearTimeout(id);
    };
  }, []);
  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      // Spliced on the way out, so the list is what is still PENDING rather
      // than everything this mount has ever scheduled.
      const i = timers.current.indexOf(id);
      if (i >= 0) timers.current.splice(i, 1);
      fn();
    }, ms);
    timers.current.push(id);
  }, []);

  const filed = sessionId ? archiveStates.get(sessionId) : undefined;
  const hasTask = !!sessionId && filed !== undefined && filed !== null;
  const live = (!!sessionId && !!taskRunning.get(sessionId)) || (running && !asking);

  /** Re-read the listing and correct the item. FAILS CLOSED, unlike the task
   *  number read: an item offered on a listing we could not read is an item
   *  whose verb we are guessing at — and nothing is written on that path, so a
   *  previously confirmed reading STANDS (T:13181-13211). */
  // The LIVE session id, for the in-flight guard below: comparing the captured
  // value with a copy of itself can never fire.
  const liveSession = useRef(sessionId);
  liveSession.current = sessionId;
  // Bumped by every Archive/Unarchive press: the hop out after an archive
  // belongs to the LATEST press only, so a reader who reopens the menu and
  // unarchives while the archive is still in flight stays on the chat.
  const archiveSeq = useRef(0);
  // …AND A SESSION CHANGE IS A PRESS TOO. Leaving session A and coming back to
  // it while A's archive is still in flight left both guards true (the live id
  // matches again, no later press), so the old request's answer hopped the
  // reader out of a chat they had just reopened (CodeRabbit, PR #1655).
  // Spending the counter on every change of `sessionId` — away AND back —
  // makes the pending hop belong to the conversation it was pressed in.
  useEffect(() => {
    archiveSeq.current += 1;
  }, [sessionId]);

  /** `fresh`: this re-read answers something that just moved — a turn
   *  boundary, an announcement, the menu opening, a failed press — so it waits
   *  for a listing read that starts now rather than taking the document's held
   *  rows (tasksPulse `readListingOnce`), which may not have heard yet. Entering
   *  a session takes the held rows when they have this session's row; a chat
   *  so new that they do not waits for a read that starts now, or its Archive
   *  and Delete would stay hidden for the whole first turn. */
  const refresh = useCallback(async (fresh = true) => {
    if (!sessionId) return;
    const id = sessionId;
    try {
      const tasks = await readListingOnce({
        fresh,
        needs: (rows) => rows.some((t) => t && t.key === id),
      });
      const task = tasks.find((t) => t && t.key === id);
      // The session can change while this is in flight (the reader clicked a
      // recent chat as the menu opened); a stale answer must not label the item
      // for a conversation nobody is looking at any more (T:13195).
      if (liveSession.current !== id) return;
      remember(archiveStates, id, task ? task.status === "archived" : null);
      remember(taskRunning, id, !!task && RUNNING_STATES.has(task.status));
      if (task?.task_id) remember(taskIds, id, task.task_id);
      if (!busy.current) setRev((n) => n + 1);
    } catch {
      // Fails closed; see the note above.
    }
  }, [sessionId]);

  /** The session this effect last read for: a re-run on the SAME session is
   *  `running` moving, which is news the held listing may not have yet. */
  const readFor = useRef("");

  /**
   * THE ROW BEHIND THIS CHAT, RE-READ WHENEVER IT MOVES (R3-2).
   *
   * `refresh` used to run only on OPEN, and a menu corrected that late argues
   * with itself: `taskRunning` is cached TRUE for the whole of a turn, the popup
   * reads `disabled` as it mounts its items, and a listing read landing 200 ms
   * into the open does not lift it — so Archive and Delete stayed greyed out
   * after the run had finished and only came back on a SECOND open (owner, R3-2:
   * "kebab Archive/Delete stayed disabled after done").
   *
   * So the cache is corrected BEFORE the menu can be opened, on every signal
   * that says the row moved:
   *   * `running` in the deps — our own turn starting and ending, which this
   *     page knows one render before any listing does;
   *   * `tasks-changed` — this document's run controller, which announces at
   *     both ends of every turn (`noteChatActivity`);
   *   * `storage` — every OTHER document's chat saying the same (T:16435).
   *
   * `useTaskId` cannot do this job and is not asked to: it stops asking the
   * moment the NUMBER lands, which is precisely when the STATUS starts
   * mattering. This is also what makes the two items APPEAR at all for a chat
   * whose task row was created after that hook went quiet — `hasTask` is read
   * off the same map.
   *
   * One listing read per turn boundary (the feed's, see `refresh`), and it
   * FAILS CLOSED exactly as `refresh` does everywhere else: a listing we could
   * not read leaves the previously confirmed reading standing rather than
   * guessing a new one.
   */
  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    const poke = () => {
      if (live) void refresh();
    };
    const turned = readFor.current === sessionId;
    readFor.current = sessionId;
    void refresh(turned);
    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key === CHAT_ACTIVITY_KEY) poke();
    };
    window.addEventListener(TASKS_CHANGED_EVENT, poke);
    window.addEventListener("storage", onStorage);
    return () => {
      live = false;
      window.removeEventListener(TASKS_CHANGED_EVENT, poke);
      window.removeEventListener("storage", onStorage);
    };
  }, [sessionId, running, refresh]);

  const onOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!next) return;
      // Named at open time: the session param changes without a reload
      // (T:13415).
      setTerminalLabel(
        restingTerminal(),
      );
      setCopyLabel(TASK_ACTION_LABELS.copyCommand);
      setArchiveLabel("");
      setDownloadLabel("");
      void refresh();
    },
    [sessionId, refresh, restingTerminal],
  );
  // A menu that mounts open (the right-click) opens as the ⋮ does — once,
  // at the mount: the open is the mount's.
  const openedAtMount = useRef(false);
  useEffect(() => {
    if (!startOpen || openedAtMount.current) return;
    openedAtMount.current = true;
    onOpenChange(true);
  }, [startOpen, onOpenChange]);

  const restingArchive = filed ? TASK_ACTION_LABELS.unarchive : TASK_ACTION_LABELS.archive;
  // The refusal Archive and Delete share, said IN the label (task-actions):
  // the run first, because it is the one the reader cannot end from here.
  const refusal = live ? RUN_BLOCKED_HINT : locked ? lockedReason || null : null;

  const fetchTerminalCommand = useCallback(
    (): Promise<string> => fetchAgentTerminalCommand(file ?? "", sessionId, agent.backend),
    [file, sessionId, agent.backend],
  );

  /** THE PRIMARY ITEM. Where the status-bar drawer exists (canRunInTerminal()),
   *  this runs the command there instead of putting it on the clipboard — the
   *  point of a managed terminal is that "continue in terminal" can mean
   *  ACTUALLY continuing, not "go find a terminal and paste". Falls back to the
   *  old copy behaviour everywhere the drawer does not exist (an embed), which
   *  is also the fallback path if the fetch fails after the
   *  drawer already opened for a different item elsewhere — the row still has
   *  to tell the reader something happened. */
  const onTerminal = useCallback(async () => {
    busy.current = true;
    try {
      if (canRunInTerminal()) {
        openTerminal({ command: await fetchTerminalCommand() });
        setTerminalLabel("Opened in terminal");
      } else {
        // The write starts before any await: WebKit drops the click's
        // activation across the fetch and rejects a later writeText
        // (platform/lib/clipboard.ts).
        if (!(await copyPendingText(fetchTerminalCommand()))) throw new Error("clipboard refused");
        setTerminalLabel("Copied — paste in your terminal");
      }
      // The result shows INSIDE the item, then the menu goes away on its own:
      // the click's whole job was handing the command off (T:13454).
      later(() => {
        busy.current = false;
        setOpen(false);
      }, 900);
    } catch (err) {
      setTerminalLabel(
        `${canRunInTerminal() ? "Couldn't open a terminal" : "Copy failed"} — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      later(() => {
        busy.current = false;
        setTerminalLabel(
          restingTerminal(),
        );
      }, 2500);
    }
  }, [fetchTerminalCommand, sessionId, later, restingTerminal]);

  /** THE SECONDARY ITEM, only offered where the primary one no longer copies —
   *  a reader with their own terminal should not have to fight the drawer for
   *  the string. Hidden (not shown at all) where canRunInTerminal() is false,
   *  because there the primary item already does exactly this. */
  const onCopyTerminalCommand = useCallback(async () => {
    busy.current = true;
    try {
      if (!(await copyPendingText(fetchTerminalCommand()))) throw new Error("clipboard refused");
      setCopyLabel("Copied — paste in your terminal");
      later(() => {
        busy.current = false;
        setOpen(false);
      }, 900);
    } catch (err) {
      setCopyLabel(
        `Copy failed — ${err instanceof Error ? err.message : String(err)}`,
      );
      later(() => {
        busy.current = false;
        setCopyLabel(TASK_ACTION_LABELS.copyCommand);
      }, 2500);
    }
  }, [fetchTerminalCommand, later]);

  /** THE CONVERSATION AS A FILE (D1390): the same route and the same Markdown
   *  the Tasks page's kebab downloads. The menu closes on the press like
   *  Archive (R2-8); a failure reopens it with the reason on the item.
   *  …UNLESS THE MENU HAS GONE: a rail right-click's menu is replaced when
   *  another task's opens (ClaudeRail `openTaskMenuAt`), or the reader left
   *  the chat; the failure is then a notice instead of nothing (CodeRabbit
   *  on #2850). */
  const onDownload = useCallback(async () => {
    if (!sessionId || busy.current) return;
    busy.current = true;
    setOpen(false);
    setWorking((n) => n + 1);
    try {
      await downloadTaskTranscript(sessionId, "md");
      busy.current = false;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (!mounted.current || liveSession.current !== sessionId) {
        busy.current = false;
        notify({ title: "Couldn't download the transcript", detail: why, tone: "error" });
        return;
      }
      setDownloadLabel(`Couldn't download — ${why}`);
      setOpen(true);
      later(() => {
        busy.current = false;
        setDownloadLabel("");
      }, 2500);
    } finally {
      setWorking((n) => n - 1);
    }
  }, [sessionId, later]);

  /**
   * THE MENU GOES FIRST (R2-8). This used to hold the dropdown open through the
   * whole round trip so the item could report back inside itself — "Archived —
   * 2 pending runs cancelled", then close on a 1.1s timer. Pressing a menu item
   * and having the menu STAY reads as the press not having registered (Akshil,
   * 2026-09-08); a reader who clicks Archive has finished with the menu, and
   * every millisecond it lingers is the app arguing about that.
   *
   * So: close, flip the cached verb OPTIMISTICALLY (the next open reads
   * `archiveStates`, and the answer that matters is the one the reader just
   * chose), then run the call. The confirmation the item used to carry is not
   * lost — it is now redundant, because the Tasks page's own row moves.
   *
   * A FAILURE STILL HAS TO LAND SOMEWHERE. The flip is put back and the menu
   * REOPENS with the error on the item that earned it: silently reverting would
   * leave the reader believing a task is filed when it is not, which is the one
   * outcome worse than a menu that came back.
   */
  const onArchive = useCallback(async () => {
    if (!sessionId || !hasTask) return;
    const wasFiled = !!filed;
    const seq = ++archiveSeq.current;
    // Optimistic, and before the await: `hasTask`/`restingArchive` are read off
    // this map, so the reopened menu — or the next one — says the new word.
    remember(archiveStates, sessionId, !wasFiled);
    setArchiveLabel("");
    setOpen(false);
    setRev((n) => n + 1);
    busy.current = false;
    setWorking((n) => n + 1);
    try {
      if (wasFiled) await unarchiveTask(sessionId);
      else await archiveTask(sessionId);
    } catch (err) {
      // Put the world back before saying anything about it.
      remember(archiveStates, sessionId, wasFiled);
      if (liveSession.current !== sessionId) return;
      busy.current = true;
      setArchiveLabel(
        `Could not ${wasFiled ? "unarchive" : "archive"} — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      setOpen(true);
      // `busy` stays UP until the message has had its 2.5s: it is what keeps a
      // listing read from wiping the failure off the item (T:13268).
      later(() => {
        busy.current = false;
        setArchiveLabel("");
        void refresh();
      }, 2500);
      return;
    } finally {
      setWorking((n) => n - 1);
    }
    // OUTSIDE THE TRY: the server has the task, and a throw from the hop must
    // not be dressed as "Could not archive" with the flip put back. Only once
    // the call is home, and only if this menu still belongs to the conversation
    // that was filed: a chat the reader already left during the await must not
    // be hopped out of twice. And only if no later press (an Unarchive made
    // while this call was out) has overtaken it.
    if (
      !wasFiled &&
      liveSession.current === sessionId &&
      archiveSeq.current === seq
    )
      onArchived?.(sessionId);
  }, [sessionId, hasTask, filed, later, refresh, onArchived]);
  // A chat parked on a permission or question card is not `live` (its Archive
  // stays on), but archiving ends that run, so filing it asks first, like the
  // Tasks page's own doors. Unarchive never asks.
  const archiveAsk = useArchiveConfirm();
  // THE ASK HOLDS THE MENU'S HOST (`idle`): from the press until its dialog
  // has stood and gone — a right-click's menu shuts before the ask draws, and
  // must not be let go in between.
  const [guarding, setGuarding] = useState(false);
  const askSeen = useRef(false);
  // THE RUN AS IT IS AT THE CONFIRM, not at the press: a parked chat that
  // resumed while the ask stood is live again, and Archive would stop it.
  const liveNow = useRef(live);
  liveNow.current = live;
  const askArchive = useCallback(async (): Promise<void> => {
    const askFirst = asking || (!!archiveFacts && archiveNeedsConfirm(archiveFacts));
    if (!filed && askFirst) {
      setGuarding(true);
      archiveAsk.guard({ status: "needs_attention" }, () => {
        if (!liveNow.current) void onArchive();
      });
    } else await onArchive();
  }, [filed, asking, archiveFacts, archiveAsk, onArchive]);
  const askUp = !!archiveAsk.node;
  useEffect(() => {
    if (!guarding) return;
    if (askUp) askSeen.current = true;
    else if (askSeen.current) {
      askSeen.current = false;
      setGuarding(false);
    }
  }, [guarding, askUp]);

  // `rev` is read so a cache write repaints the items it decides.
  void rev;
  // Which groups this open draws, so a separator never sits at an edge.
  // Needs a task behind the chat, like Archive: the export reads the task
  // listing, so a session it does not know would 404 (CodeRabbit, #1815).
  const canDownload = !landing && !!sessionId && hasTask && !queued;
  const showHandoffs = (!agentOff && !queued) || canDownload;
  const showFiling = !landing && hasTask;

  /** A row that reports back inside itself: the menu stands for the report.
   *  The ⋮ keeps itself open (`closeOnClick={false}`); the right-click's
   *  menu shuts on any press, so the press opens it again in the same event
   *  — one render, the menu never leaves the screen. */
  const keep = (fn: () => void) => () => {
    setOpen(true);
    fn();
  };

  // ONE ORDER, both task menus (platform/lib/task-actions): this surface's own
  // door, then the hand-offs, then filing — a separator between groups, an
  // icon on every row.
  const rows: TaskMenuRow[] = [];
  if (openChat) {
    rows.push({
      id: "open-chat",
      label: TASK_ACTION_LABELS.openChat,
      icon: <PanelRight size={16} strokeWidth={1.6} aria-hidden="true" />,
      onClick: () => openChat(),
    });
  }
  const own: TaskMenuRow[] = [];
  if (favourite) {
    own.push({
      id: "favourite",
      label: favourite.on ? TASK_ACTION_LABELS.unfavourite : TASK_ACTION_LABELS.favourite,
      icon: <Star size={16} strokeWidth={1.6} fill={favourite.on ? "currentColor" : "none"} aria-hidden="true" />,
      onClick: () => favourite.onToggle(),
    });
  }
  if (unread) {
    own.push({
      id: "read",
      label: unread.on ? TASK_ACTION_LABELS.markRead : TASK_ACTION_LABELS.markUnread,
      // The Tasks row's own "seen" double tick; the unread ring's mark back.
      icon: unread.on ? <CheckCheck size={16} strokeWidth={1.6} aria-hidden="true" /> : MenuIcons.unread,
      onClick: () => unread.onToggle(),
    });
  }
  if (breakout || extraItems?.length || rows.length || own.length) {
    if (breakout) {
      rows.push({
        id: "breakout",
        label: breakout.picking ? "Cancel breakout pick" : "Breakout…",
        icon: <MessagesSquare size={16} aria-hidden="true" />,
        onClick: () => breakout.onToggle(),
      });
    }
    extraItems?.forEach((item, i) =>
      rows.push({
        id: `extra:${i}`,
        label: item.label,
        icon: item.icon,
        disabled: !!item.disabled,
        title: item.title,
        danger: !!item.danger,
        onClick: () => item.onClick(),
      }),
    );
    rows.push(...own);
    if (showHandoffs || showFiling) rows.push("separator");
  }
  // NOT FOR AN AGENT SWITCHED OFF IN PREFERENCES (D17): the command hands the
  // chat to that agent's CLI, which is exactly what the switch said not to do
  // — the Explorer's item follows the same rule.
  // NOT WHILE THIS CHAT IS WAITING (`queued`): there is no session to
  // continue, so the command this copies would open a conversation that does
  // not exist yet.
  if (!agentOff && !queued) {
    rows.push({
      id: "terminal",
      label: terminalLabel || restingTerminal(),
      icon: TASK_ICON_TERMINAL,
      keepOpen: true,
      onClick: keep(() => void onTerminal()),
    });
    // The primary item above now RUNS the command where it can — this is the
    // clipboard fallback for a reader who would rather paste it into a
    // terminal of their own.
    if (canRun) {
      rows.push({
        id: "copy",
        label: copyLabel || TASK_ACTION_LABELS.copyCommand,
        icon: TASK_ICON_COPY,
        keepOpen: true,
        onClick: keep(() => void onCopyTerminalCommand()),
      });
    }
  }
  // A chat with a task behind it has a transcript to save; the landing page
  // and a queued chat have none yet.
  if (canDownload) {
    rows.push({
      id: "download",
      label: downloadLabel || TASK_ACTION_LABELS.download,
      icon: TASK_ICON_DOWNLOAD,
      keepOpen: true,
      onClick: keep(() => void onDownload()),
    });
  }
  if (showHandoffs && showFiling) rows.push("separator");
  // HIDDEN, not disabled, when there is no task behind the chat: a disabled
  // row invites the reader to work out what would enable it, and the answer
  // is not something they can act on from this menu (T:13100-13108).
  if (!landing && hasTask && !queued) {
    rows.push({
      id: "archive",
      // THE RUN FIRST, THEN THE MODE: two refusals on one item, and the run
      // is named first because it is the one the reader cannot end from
      // here. Said in the label, as the Tasks peek says it.
      label: archiveLabel || blockedActionLabel(restingArchive, refusal),
      icon: filed ? TASK_ICON_UNARCHIVE : TASK_ICON_ARCHIVE,
      disabled: live || locked,
      title: refusal ?? undefined,
      onClick: () => void askArchive(),
    });
  }
  if (!landing && hasTask) {
    rows.push({
      id: "delete",
      label: blockedActionLabel(TASK_ACTION_LABELS.delete, refusal),
      icon: TASK_ICON_TRASH,
      danger: true,
      disabled: live || locked,
      title: refusal ?? undefined,
      onClick: () => setErasing(true),
    });
  }

  const dialogs = (
    <>
      {/* THE TASKS PAGE'S OWN DIALOG (Akshil, 2026-09-08). The chat had a
          confirm of its own with the same two sentences re-typed into it — one
          irreversible action, two designs, and the copy free to drift. What was
          in the way was the layering rule (an app may not import from `shell`),
          so the component moved to `platform/ui` and both surfaces now share
          it: the title names the task, the body says what goes and that it
          cannot come back, and the 409 lands verbatim inside the dialog on the
          button that earned it. */}
      {erasing ? (
        <EraseTaskModal
          task={{ key: sessionId, task_id: taskIds.get(sessionId) || "this task" }}
          // THE CHAT'S TOKENS, ON A DIALOG THAT PORTALS OUT OF THE CHAT
          // (FIX-17). This is the same component the Tasks page renders, so it
          // paints from the SHELL's `--error`/`--fg`/`--fg-muted` — and outside
          // `.chat-root` there is nothing to say the chat's values instead: the
          // danger ink read `rgb(255,107,107)` where the template reads
          // `rgb(242,109,109)`, from tokens that are byte-identical on both
          // sides. `.c-tokens` publishes the chat's block plus a three-token
          // bridge (`styles/chat.css`); the Tasks page's copy passes nothing
          // and is untouched.
          dialogClassName="c-tokens"
          onClose={() => {
            setErasing(false);
            // Opened from a menu item rather than a trigger, so nothing gives
            // focus back on its own (T:13293, 13319-13321).
            btnRef?.current?.focus();
          }}
          onDone={() => {
            setErasing(false);
            // Every cache keyed by this session is now a lie (T:13348-13366).
            forgetTaskCaches(sessionId);
            forgetSessionSeed(sessionId);
            onErased?.(sessionId);
          }}
        />
      ) : null}
      {archiveAsk.node}
    </>
  );

  const idle = !open && !erasing && !guarding && !archiveAsk.node && working === 0;
  return { open, onOpenChange, rows, dialogs, idle };
}

export function Kebab(props: KebabProps) {
  const { btnRef } = props;
  const menu = useTaskMenu(props, false);
  // The trigger, kept here too (`btnRef` is the caller's and optional): the
  // menu asks at open time whether it hangs off a shared task head.
  const ownBtn = useRef<HTMLElement | null>(null);
  const [inHead, setInHead] = useState(false);
  const menuOpenChange = menu.onOpenChange;
  const onOpenChange = useCallback(
    (next: boolean) => {
      // A SHARED TASK HEAD IS CHROME (shell/TaskHead, task-head.css): its menu
      // does not follow the chat text zoom either. Anywhere else the menu is
      // drawn exactly as before.
      if (next) setInHead(!!ownBtn.current?.closest?.(".task-head"));
      menuOpenChange(next);
    },
    [menuOpenChange],
  );

  return (
    <div className="c-kebab">
      <DropdownMenu open={menu.open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="c-kebabbtn"
              aria-label="More options"
              // The app's instant caption (platform/lib/hints), as the head's
              // other seats have it — not the browser's slow `title` (owner,
              // 2026-11-18).
              data-hint="More options"
              ref={(el) => {
                ownBtn.current = el;
                if (btnRef) btnRef.current = el;
              }}
            >
              ⋮
            </button>
          }
        />
        <DropdownMenuContent
          side="bottom"
          align="end"
          sideOffset={6}
          aria-label="More options"
          className={
            "c-overlay c-kebabpop w-auto min-w-[196px] rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0" +
            (inHead ? " c-kebabpop--head" : "")
          }
        >
          {menu.rows.map((row, i) =>
            row === "separator" ? (
              <DropdownMenuSeparator key={`sep:${i}`} className="c-kebab-sep" />
            ) : (
              <DropdownMenuItem
                key={row.id}
                className={"c-kebab-opt" + (row.danger ? " is-danger" : "")}
                /* `destructive` opts the row out of the shadcn item's "every
                   child takes the accent ink on focus" rule, which painted the
                   bin grey on hover while its label stayed red. */
                {...(row.danger ? { variant: "destructive" as const } : {})}
                {...(row.keepOpen ? { closeOnClick: false } : {})}
                disabled={!!row.disabled}
                title={row.title}
                onClick={() => row.onClick?.()}
              >
                <span className="c-kebab-icon">{row.icon}</span>
                {row.label}
              </DropdownMenuItem>
            ),
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {menu.dialogs}
    </div>
  );
}

/**
 * THE ⋮'S ROWS AT THE POINTER (owner, 2026-12-10: a right-click on a rail
 * task's ring, or on a row of the count item's list, shows "the SAME items as
 * that task's ⋮ kebab"). The same hook, so the same rows, words, refusals and
 * dialogs — drawn by the app's right-click menu (`@platform/ui/ContextMenu`),
 * the left rail's own: its look, its keyboard, shut on an outside press,
 * Escape, a scroll or a blur. Mounted open per right-click; `onDone` once it
 * has nothing left to show or to finish (`idle`), and the host lets it go.
 */
export function TaskContextMenu({
  x,
  y,
  anchorEl,
  hintStop,
  header,
  place,
  autoFocus = false,
  onDone,
  ...props
}: KebabProps & {
  x: number;
  y: number;
  anchorEl?: Element | null;
  hintStop?: boolean;
  /** The task's own row over the menu's (ContextMenu `header`). */
  header?: React.ReactNode;
  /** AT THE POINTER BY ITS TOP-RIGHT CORNER (owner, 2026-12-11: "follow the
   *  top bar menu: it opens wherever the pointer is", the rail at the
   *  window's right edge): it grows left and down from (`x`, `y`), flips up
   *  near the bottom, no wider than `maxWidth`. Absent: its top-left at the
   *  pointer, as any right-click menu. */
  place?: { maxWidth: number; anchor?: "left" | "right" };
  /** Raised from the keyboard: its first row takes the focus. */
  autoFocus?: boolean;
  onDone: () => void;
}) {
  const menu = useTaskMenu(props, true);
  const menuOpenChange = menu.onOpenChange;
  const close = useCallback(() => menuOpenChange(false), [menuOpenChange]);
  // Nothing to offer (an agent switched off, a queued chat with no task):
  // no empty box — the menu shuts at once.
  const empty = menu.open && menu.rows.length === 0;
  useEffect(() => {
    if (empty) close();
  }, [empty, close]);
  useEffect(() => {
    if (menu.idle) onDone();
  }, [menu.idle, onDone]);
  return (
    <>
      {menu.open && !empty ? (
        <ContextMenu
          x={x}
          y={y}
          anchorEl={anchorEl}
          hintStop={hintStop}
          autoFocus={autoFocus}
          items={menu.rows}
          onClose={close}
          {...(header ? { header } : {})}
          {...(place ? { anchor: place.anchor ?? ("right" as const), flipUp: true, maxWidth: place.maxWidth } : {})}
        />
      ) : null}
      {menu.dialogs}
    </>
  );
}
