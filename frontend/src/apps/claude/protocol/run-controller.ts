// THE RUN LOOP, ported from `T`'s `sendMessage` / `pollLoop` / `sendFollowUp` /
// `stopRun` / `syncPermissions` / `answerAppState` / `loadHistory`. Pure TS: no
// React, no DOM. The UI reads `ChatState` and calls the methods on
// `ChatController` (protocol/controller-api.ts).
//
// The five rules that make this correct, each of which had its own bug first:
//
// 1. NO CURSOR. Every poll returns the WHOLE turn — segments, text,
//    permissions, skills and app_state all replayed — and the client dedupes by
//    id / renders idempotently (T:16250-16261, segments.ts). The cadence is a
//    flat `sleep(400)` with no backoff (T:16377).
//
// 2. D687 SLICING. The server cursor deliberately refuses to advance past a
//    mid-turn echo, so after a follow-up lands the replay still carries
//    everything already streamed ABOVE it. The loop freezes the PREVIOUS
//    iteration's lengths into `segBase`/`textBase` and slices back to them, so
//    the new bubble shows only the continuation (T:16269-16283).
//
// 3. SEATS. `logGen` (the visible transcript's generation, sampled by the
//    CALLER before its awaits), `sendSeq`, `loopSeq`, `activeSeat`,
//    `stoppedSeat` and `followupSeq`. Only the NEWEST loop may clear the `run`
//    param, drop the Stop chrome or post "Stopped." — equality on a run id is
//    not proof of ownership, because a reopened chat re-attaches to the SAME
//    run id (Bugbot, PR #653: T:16311-16318, 16396-16410).
//
// 4. A THROWN POLL ABORTS THE BUBBLE AND KEEPS `?run=`. The partial reply goes
//    so a failed run never leaves half a sentence behind; the param stays so the
//    next boot re-attaches to the subprocess, which is still working
//    (T:16378-16386).
//
// 5. CARDS LAND BELOW THE PROSE THEY INTERRUPT. `syncPermissions` runs AFTER
//    the segment render, every poll, and re-pins the open cards last
//    (T:16305-16311, 14665-14775).
import {
  cancelScheduledMessage,
  decideThroughQueue,
  getSchedule,
  markTaskIdle,
  markTaskRunning,
  scheduleMessage,
} from "@platform/lib/api";
import { capsOf } from "@platform/lib/agent-backends";
import { chatDraftKey } from "@platform/lib/drafts";
import { defaultPermissionNow, narrowPermission, queueEnabled, queueFlagReady } from "../feature-flag";
import { announceTasksChanged } from "@platform/lib/tasksChanged";

import { AgentError, runAgent } from "./agent";
import type {
  AdoptOptions,
  AssistantTurn,
  ChatController,
  ChatState,
  ControllerDeps,
  ErrorTurn,
  NoteTurn,
  ResumeOptions,
  RunStatus,
  SendOptions,
  StrandedLine,
  Trouble,
  Turn,
  UserTurn,
  Working,
} from "./controller-api";
import { historyToTurns } from "./history";
import {
  CONTINUE_PROMPT,
  CONTINUE_TITLE,
  comebackWanted,
  continueDue,
  continueNote,
  limitHit,
  isPlanLimitText,
  replyEventMs,
} from "./quota";
import { pollBody, type SegmentView } from "./segments";
import { advanceTurnClock } from "./turn-clock";
import { inboxKey } from "./inbox";
import { endActiveTasks, isActive, stillShown } from "./tasks";
import { isNetworkFailure, isUnknownRun, troubleFromError, troubleFromMessage, troubleOf } from "./trouble";
import type {
  Activity,
  AppStateResponse,
  AppStateRow,
  CancelResponse,
  Decision,
  DecideResponse,
  DecisionScope,
  ErrorOnly,
  LandedDecision,
  HistoryResponse,
  InboxMessage,
  TaskRecord,
  PermissionMode,
  PermissionRow,
  Phase,
  PollResponse,
  CardsResponse,
  Quota,
  RetryInfo,
  RunIdResponse,
  RunTasksResponse,
  Segment,
  SendResponse,
  SkillRow,
  StartResponse,
  SwitchableMode,
  WorktreeHint,
} from "./types";
import { composeBlocks, composeOutgoing, isInterruptMark, isMarkerOnly, stripBlocks } from "./wire";
/** PR2: the attachment pipeline's receipt row — carried, never built here. */
import type { Receipt } from "../shots/types";


// ---- constants (all with their T line) -------------------------------------

/** A canonical uuid, the shape of every entry id the page and the server mint.
 *  Narrower than the server's `_CLIENT_UUID_RE` on purpose: that one admits any
 *  8+ character word ("continue"), which here would swallow a typed line. */
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** T:16377 — the poll cadence while the page is looked at. */
export const POLL_MS = 400;
/** The cadence while the document is hidden: nobody is watching the stream, but
 *  the loop keeps the turn's end, cards and queue landing, so it slows down
 *  rather than stops. */
export const HIDDEN_POLL_MS = 2000;
/** The wait between two polls of a live turn. */
export const pollDelay = (hidden: boolean): number => (hidden ? HIDDEN_POLL_MS : POLL_MS);
/** How often a finished turn's tasks panel asks the session host that is still
 *  running its background work (`watchHostTasks`, agent.py `_run_tasks`): 1 s,
 *  so an ended job leaves the strip about a second later, like the CLI. */
export const HOST_TASKS_MS = 1000;
/** Failed `tasks` asks in a row before a host watch gives up. */
export const HOST_TASKS_TRIES = 3;
/** Laps of `watchInbox` (one per `HOST_TASKS_MS`) before it gives up on a line
 *  the host never settles. */
const INBOX_WATCH_LAPS = 600;

/**
 * THE CARD WATCH'S CADENCE. The reply can end while a backgrounded subagent or
 * shell keeps the host alive (`tasks_pending`), and that task can still raise a
 * permission card minutes later — with no poll loop left to see it. The watch
 * (`cardWatch` in the controller) asks the server's `cards` action this often
 * until the host has nothing left running. Not `POLL_MS`: nothing streams here,
 * a card is a human-speed event.
 */
export const CARD_WATCH_MS = 3000;
/** Consecutive failed `cards` calls the watch rides out before it gives up. */
export const CARD_WATCH_FAILURES = 5;

/**
 * HOW MANY CONSECUTIVE TRANSIENT POLL FAILURES a live view rides out before it
 * gives up and shows the trouble card. One failed poll is not a failed run: the
 * run lives in the server, and the next poll replays the whole turn anyway.
 *
 * Two kinds, two budgets, because they cost very different amounts of time:
 *
 *   * NETWORK (`fetch` rejected: dropped socket, sleep/wake, a server mid-
 *     restart) fails fast, so a lap is ~`POLL_MS`. 15 laps ≈ 6 s — enough for
 *     a blip; a real restart loses the in-process run anyway and the next good
 *     poll answers `unknown run_id`, which has its own card.
 *   * TIMEOUT (504, `AgentError.type === "Timeout"`) has ALREADY waited out the
 *     server's `poll` budget (60 s, `claude_agent/pool.py` BUDGETS_S) before
 *     it reaches us. One is a slow lap worth riding out; 3 in a row ≈ 3 min of
 *     a poll that cannot answer, which is a wedged server, not a slow lap, and
 *     the reader should know. Kept at 3 rather than scaled to the budget: the
 *     wait between cards is the budget's job, the count only says "repeatedly".
 *
 * Any good poll resets the count. Anything else thrown keeps today's road: the
 * card, at once.
 */
export const POLL_NETWORK_RETRIES = 15;
export const POLL_TIMEOUT_RETRIES = 3;
/** After that card, the chat keeps asking for the SAME run on a backoff (D1715,
 *  `reattachAfter`): the network let go, the run did not. Capped here. */
export const REATTACH_MAX_MS = 15_000;
/** …for this many laps (≈ 9 minutes at the cap), then the card is the answer. */
export const REATTACH_LAPS = 40;

/**
 * A `send` THAT TIMED OUT (504) IS NOT A SEND THAT FAILED. The router's budget
 * expired, but the handler thread keeps running (`claude_agent/pool.py`: "A
 * TIMEOUT DOES NOT STOP THE WORK"), so the message may still land in the live
 * host a moment later. Falling through to `start` — or handing the words back
 * for the reader to send again — would then run the same message twice: a
 * second run, a double-counted turn, the line duplicated in the transcript.
 *
 * So a timed-out send re-asks whether the host is still live, this many times
 * this far apart (≈1.4 s of waiting), and ADOPTS it if so. Nothing live after
 * that is the Timeout itself, shown as trouble — never a fresh `start`.
 *
 * ONLY `"Timeout"`. The server answers the same 504 with `type: "NotRun"` when
 * the job was cancelled while still QUEUED for a worker — that send provably
 * never ran, so it takes the ordinary not-sent road (`start` for a first send,
 * the hand-back for a follow-up), exactly like a `{error}` answer.
 */
export const SEND_TIMEOUT_PROBES = 3;
export const SEND_TIMEOUT_PROBE_MS = 700;

/** The server's 504 for a call that RAN and overran its budget (it may still
 *  finish), as `agent.ts` throws it. Not `"NotRun"` — see `SEND_TIMEOUT_PROBES`. */
function isTimeout(err: unknown): err is AgentError {
  return err instanceof AgentError && err.type === "Timeout";
}

/** The retry budget for a thrown poll, or `0` when it is not transient. */
function transientPollBudget(err: unknown): number {
  // `NotRun` too: a poll cancelled while queued for a worker is a backed-up
  // pool, which says no more about the run than a slow one does.
  if (err instanceof AgentError) return err.type === "Timeout" || err.type === "NotRun" ? POLL_TIMEOUT_RETRIES : 0;
  return isNetworkFailure(err) ? POLL_NETWORK_RETRIES : 0;
}
/** The SAFETY fallback for a mangled mode (T:11911): strictest wins. An ABSENT
 *  `params.permission` is not this — it is the user's default pref
 *  (`defaultPermissionNow`, "auto" unless changed in Preferences). */
export const DEFAULT_PERMISSION: PermissionMode = "prompt";
/** T:16130 — a follow-up waits this long for `sendMessage`'s own `start` to
 *  publish a run id, rather than dropping the message. */
export const FOLLOWUP_WAIT_TRIES = 15;
export const FOLLOWUP_WAIT_MS = 200;
/** How long an `orStart` follow-up waits behind ANOTHER send's `start` (the
 *  gate held) before opening its own turn: a cold CLI spawn outlasts the 3 s
 *  above, and giving up there handed a typed line back as "no run to attach". */
export const FOLLOWUP_START_WAIT_TRIES = 150;
/** T:15733 — polls a request may see an empty snapshot before the page answers
 *  with the explicit "no app" sentence instead (~2 s at 400 ms). */
export const APP_STATE_NULL_POLLS = 5;
/** T:15750 — cap on the three app-state memos and the skill memo. */
export const APP_STATE_MEMO_MAX = 200;
/**
 * The permission-card map's OWN ceiling, and much higher on purpose: unlike the
 * four memos above, `permCards` is RENDERED state. The memos remember "we have
 * already answered this" — dropping the oldest entry costs one duplicate
 * notice — whereas dropping a perm card DELETES A RECEIPT OUT OF THE
 * TRANSCRIPT: the parked "✓ Allowed" / "✗ Denied" row the reader can scroll
 * back to, which `T` keeps in the DOM for the life of the log
 * (T:14728-14742). So the cap here exists only to stop a pathological session
 * growing without bound, and it is set where no real conversation reaches it
 * (a run asks single-digit permissions; 2000 is thousands of turns).
 */
export const PERM_CARD_MAX = 2000;
/** T:16229 — one artifacts read in every eight polls (~3.2 s). PR4 owns the
 *  read itself; the tick is counted here so the callback fires on T's clock. */
export const ARTIFACTS_EVERY_TICKS = 8;
/** T:17781 — `retryUnknown`'s budget for a run dir that is not visible yet. */
export const UNKNOWN_RUN_RETRIES = 5;
export const UNKNOWN_RUN_RETRY_MS = 700;
/** T:17509 — `adoptLiveRun`'s laps. ~3 s of looking at one poll interval each:
 *  one tick is the common case (the reopen itself), the tail covers the window
 *  in which a run started elsewhere has not become visible yet. */
export const ADOPT_LAPS = 8;

// ---- runEnding (pure, T:15871-15900) --------------------------------------

export interface RunEnd {
  error: string;
  note: string;
  keepText: boolean;
}

/**
 * How a finished run ends on screen. Killing claude leaves the run dead with no
 * `result` row, which `_poll` reports as an error BY DESIGN — a truncated reply
 * must never read as a clean success. But when the user asked for the stop, that
 * error IS the stop, and repeating it back reads as a crash they caused. It is
 * swallowed here, and only here.
 *
 * `data.cancelled` is the RUN's own record of having been cancelled, whoever
 * called it — so a run killed from the tasks queue card ends the same way as one
 * stopped from this page (Akshil, 2026-08-21).
 */
export function runEnding(
  data: { error?: string; cancelled?: boolean } | null | undefined,
  stopped: boolean,
): RunEnd {
  const wasStopped = stopped || !!(data && data.cancelled);
  const error = (data && data.error) || "";
  if (!wasStopped) return { error, note: "", keepText: !error };
  // The stop landed. Whatever streamed before the kill is real work and stays.
  if (error) return { error: "", note: "Stopped.", keepText: true };
  // The stop did NOT land: the reply completed between the click and the signal.
  return { error: "", note: "The turn finished before the stop landed.", keepText: true };
}

/** T:15870 `stopAllowed` — whether a Stop press should go through, given the run
 *  and turn currently live and the turn a stop was last asked for. */
export function stopAllowed(runId: string | null, seat: number, lastStoppedSeat: number): boolean {
  return !!runId && !!seat && lastStoppedSeat !== seat;
}

// ---- helpers ---------------------------------------------------------------

function trim<T>(memo: Set<T> | Map<T, unknown>): void {
  while (memo.size > APP_STATE_MEMO_MAX) {
    const first = memo.keys().next().value as T;
    memo.delete(first);
  }
}

/**
 * The same job for `permCards`, with the two differences the rendered state
 * forces (see `PERM_CARD_MAX`):
 *  * a far higher ceiling, and
 *  * SETTLED CARDS FIRST. An open card is a blocked subprocess, and its row is
 *    the only control that can unblock it — evicting one by insertion order
 *    would strand the run waiting for a click the reader can no longer make.
 *    A settled card is a receipt: losing the oldest one loses history, which is
 *    the lesser of the two. If every card is open, none goes.
 */
export function trimPermCards(cards: Map<string, { decision?: string | null }>): void {
  if (cards.size <= PERM_CARD_MAX) return;
  for (const [id, row] of cards) {
    if (cards.size <= PERM_CARD_MAX) break;
    if (row.decision) cards.delete(id);
  }
}

const nativeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---- warnings live only at the tail (D1715) --------------------------------

/** A note that reports a failure ("Could not retry: …", "Couldn't send that
 *  now…"), whoever wrote it. */
const FAILURE_NOTE_RE = /^(could not|couldn['\u2019]t)\b/i;

/** A WARNING (D1715): a red error row, a usage-limit note (`retire`), or a
 *  note that reports a failure. Not one: "⏹ Stopped." and other history
 *  notes, and a `keep` row ("This task was deleted…"). */
export function isWarning(t: Turn): boolean {
  if (t.role === "error") return !t.keep;
  return t.role === "note" && (t.retire === "limit" || FAILURE_NOTE_RE.test(t.text.trim()));
}

/** A turn that LANDED: a reply, a compaction, or a user line the run has (a
 *  queued, held, sending or not-sent bubble has not landed yet). */
export function isLanding(t: Turn): boolean {
  return t.role === "assistant" || t.role === "compact" || (t.role === "user" && !t.pending);
}

/** `turns` without every warning a landed turn sits below (D1715): only the
 *  trailing run of warnings survives. The same array when nothing goes. */
export function tailOnly(turns: Turn[]): Turn[] {
  let last = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (isLanding(turns[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return turns;
  let goes = false;
  for (let i = 0; i < last && !goes; i++) goes = isWarning(turns[i]!);
  return goes ? turns.filter((t, i) => i > last || !isWarning(t)) : turns;
}

/** When a landed turn happened, epoch seconds: a user line's `ts`, a reply's
 *  opening `at`. Null when it carries no stamp. */
function landedAt(t: Turn): number | null {
  const at = t.role === "user" ? t.ts : t.role === "assistant" ? t.at : undefined;
  return typeof at === "number" ? at : null;
}

function emptyState(file: string | null): ChatState {
  return {
    file,
    sessionId: null,
    backend: "",
    runId: null,
    lastRunId: null,
    status: "idle",
    turns: [],
    fork: null,
    forkClamped: false,
    permissions: [],
    autoApproved: {},
    appState: [],
    skills: [],
    working: null,
    trouble: null,
    permissionMode: defaultPermissionNow(),
    queued: [],
    queuedKeys: [],
    inbox: [],
    taken: [],
    historyLoading: false,
    adopting: false,
    adoptingRun: false,
    transcript: null,
    context: null,
    tasks: [],
    tasksRunId: null,
    worktreeHint: null,
    ownRunEndedAt: 0,
    repaired: 0,
    transcriptGen: 0,
    rev: 0,
  };
}

// ---- the controller --------------------------------------------------------

export function createChatController(deps: ControllerDeps): ChatController {
  const sleep = deps.sleep || nativeSleep;
  const now = deps.now || Date.now;
  /** WHAT TIME IT IS, as opposed to how long something took (review #9). See
   *  `ControllerDeps.wallClock`. */
  const wallClock = deps.wallClock || Date.now;
  const FILE = deps.file;
  // Every agent call this controller makes carries the chat's own target as
  // `X-Fused-Target`, so `fused-render calls` can be filtered by the file a
  // conversation is about (SPEC CL-5; `protocol/agent.ts` sends the constant
  // PAGE half). A wrapper rather than a change at each of the ~17 call sites,
  // and it leaves `deps.run` — the tests' seam — untouched.
  const run =
    deps.run ||
    ((action, fields, opts = {}) =>
      runAgent(action, fields, { ...opts, ...(FILE ? { target: FILE } : {}) })) as typeof runAgent;

  let state = emptyState(FILE);
  const listeners = new Set<() => void>();

  /** The landed turns on screen when the card went up (D1715): a landed turn
   *  that is not one of these sits below the card, and takes it down. Null
   *  while no card is up; reset to re-read it off the next patch. */
  let cardSeen: Set<string> | null = null;
  /** The card is a `keep` row's ("This task was deleted…"), not a warning. */
  let cardKeeps = false;
  const landedKeys = (turns: readonly Turn[]) => new Set(turns.filter(isLanding).map((t) => t.key));

  /**
   * THE ONE DOOR EVERY TRANSCRIPT CHANGE COMES THROUGH, and so the one place
   * the D1715 rule is kept: whatever road a turn lands by — a send, a reply
   * opening, a re-attach, a refresh, another window — every warning above it
   * goes (`tailOnly`), and so does the card, unless the patch sets the card
   * itself (a new failure, or a refresh that decided).
   */
  const emit = (patch: Partial<ChatState>) => {
    const had = state.trouble;
    let next: ChatState = { ...state, ...patch, rev: state.rev + 1 };
    let stripped = false;
    if (patch.turns) {
      const turns = tailOnly(patch.turns);
      stripped = turns !== patch.turns;
      if (stripped) next = { ...next, turns };
      const seen = cardSeen;
      if (!("trouble" in patch) && next.trouble && !cardKeeps && seen) {
        if (turns.some((t) => isLanding(t) && !seen.has(t.key))) next = { ...next, trouble: null };
      }
    }
    if (!next.trouble) cardSeen = null;
    else if (!cardSeen) cardSeen = landedKeys(next.turns);
    state = next;
    for (const cb of listeners) cb();
    // A warning went: the header's paused word re-reads (`useLimitWord`).
    if (stripped || (had && !next.trouble)) announceTasksChanged();
  };

  // ---- ownership seats (T:16187-16201) ------------------------------------
  let sending = false;
  let sendSeq = 0;
  let allowSeq = 0;
  let loopSeq = 0;
  let followupSeq = 0;
  let logGen = 0;
  /** Sends the controller itself dispatched (`allowDenied`) and wants the
   *  outcome of, by `SendOptions.sendId`: the server has the line, or the send
   *  came back refused. */
  const sendWatch = new Map<string, { delivered: () => void; refused: () => void }>();
  let activeRun: string | null = null;
  let activeSeat = 0;
  let stoppedSeat = 0;
  let disposed = false;
  /**
   * SEAT (`pollLoop`'s `loopSeq`) → the in-flight `markTaskRunning` POST that
   * seat fired, so `noteTurnIdle` can await ITS OWN running-mark landing
   * before firing idle. Without this a short turn's idle POST can beat the
   * running POST to the server — nothing serializes two independent fetches —
   * and `mark_running` then reads the late running as a NEW send, clearing the
   * stand-down `mark_idle` just made (Bugbot #1163). Keyed on seat rather than
   * a single shared variable so an abandoned loop's stale entry cannot be
   * mistaken for the owning loop's; entries are deleted once awaited.
   *
   * Seat `0` (an untracked ping — see `noteSessionId`'s default) is never
   * stored: nobody looks it up, because `noteTurnIdle` only ever runs from
   * inside `pollLoop`, whose seat is never `0`.
   */
  const runningMarks = new Map<number, Promise<void>>();
  /**
   * RUNS WITH A CARD WATCH IN FLIGHT (see `cardWatch`) — one watch per run, so
   * a second `done` for the same run while one is watching starts nothing.
   */
  const cardWatches = new Set<string>();
  /** The working line on screen is the card watch's "Waiting for your
   *  approval" (see `paintCardWait`), not a turn's. */
  let cardLineUp = false;
  /**
   * THE WINDOW THAT IS ALREADY ON SCREEN, so a follow-up never re-types the
   * reply before it (owner feedback R4-3).
   *
   * `_read_current_turn`'s cursor only ever advances past a turn boundary it
   * has PROVEN — a `_starts_new_turn` echo with a `result` before it — and it
   * never trims what the poll it advances on hands back (agent.py says so
   * itself). So the first non-blank payload after an IDLE-time send is the
   * previous reply in full with the new one growing behind it, and
   * `turn_breaks` is empty for it: a genuine boundary is not an absorbed
   * fold-in, so `_absorbed_turn_breaks` reports no seam to slice at.
   *
   * A send into a live host starts a FRESH `pollLoop` (`sendMessage`'s
   * live-host road), and a fresh loop has no memory of that reply having
   * landed — so it opened a new bubble, typed the previous answer into it
   * again, and then replaced it with the new answer when the cursor finally
   * moved: "sometimes when I reply, it re-streams the previous message's
   * response, and then shows the new response".
   *
   * Recorded by the loop that SETTLED that reply — the only reader that knows
   * the payload it settled is what the transcript now holds — and by
   * `resumeAttach`'s repair of a run that finished with no frame attached, for
   * the same reason. The next loop for the SAME run drops that prefix until
   * the window no longer OPENS on that text, which is the cursor having
   * stepped over the boundary; from that poll on the payload is only the new
   * turn. The landed PROSE is what the base is anchored to rather than a pair
   * of lengths: the newer reply is not reliably shorter than the pair it
   * replaced (it commonly is not), so no length test can see the step.
   */
  let landedWindow: { runId: string; segments: number; text: string } | null = null;
  /** A live-run adoption watch is in flight — see `adoptLiveRun`. Separate
   *  from `state.adopting`, which is the RENDERER's gate: this one is the
   *  one-watch-at-a-time latch and stays set for as long as the adopted run
   *  does, while the published flag clears at its first poll. */
  let adopting = false;
  /**
   * EVERY RUN ID THIS CONTROLLER HAS TAKEN RESPONSIBILITY FOR — a send of its
   * own, a `run` param it re-attached to, a turn the standing watch adopted.
   * It is the SCHEDULE_ATTACHED question (T:16746-16765) asked of the party
   * that actually renders turns, rather than of a poller's private bookkeeping.
   *
   * It exists because PR4's two watchers read different clocks: the standing
   * watch looks every 5 s, the schedule poll every 15. A fired scheduled run is
   * therefore usually ADOPTED FIRST, and `busy()` then holds the poller at its
   * live-turn guard with the entry left deliberately unmarked — so once the
   * turn ended, the next tick `resumeRun`'d that same id with `neverShown` and
   * appended the very turn the watch had just streamed a SECOND TIME (Bugbot
   * PR #1075).
   *
   * WRITTEN ON ATTACHMENT, NEVER ON INTENT (batch review F1). The mark used to
   * go down in `adoptWatch` before `resumeRun` and again at the top of
   * `resumeAttach` before the probe — which made this loop's own stated
   * recovery unreachable: `resumeRun` bailing on the send gate is "a lap of
   * this loop away from trying again", but the next lap hit `shownRuns.has(id)`
   * and skipped the id for the life of the page. A live run passed over because
   * a send happened to be in flight, or whose first probe threw, was then never
   * adopted by the run-dir road at all — only the coarse transcript follower
   * recovered it, with no streaming chrome and whole-turn granularity, and
   * `setRunParam(id)` left a stale `?run=` on the URL. So the two early writes
   * are gone and the mark lands where the run is genuinely ours: past
   * `resumeAttach`'s `unknown run_id` check (every road on from there either
   * streams through `pollLoop` or repairs the turn from the probe payload) and
   * in `pollLoop` itself.
   *
   * CLEARED WHEN THE VISIBLE CONVERSATION IS REPLACED (Bugbot 3974975055).
   * "Never cleared" was wrong for the one gesture PR4 is built around: Back
   * mid-turn leaves the run going server-side and the session list is supposed
   * to re-attach to it — but the id was already in here from `pollLoop`, so
   * `adoptWatch` refused it and the reader got the external "Running outside
   * this app" line with no stop control and no token count. The set answers "is
   * this run's turn already ON SCREEN", and a transcript rebuilt from `history`
   * (or emptied) is precisely the event that makes the answer no. Both roads
   * that replace it — `newChat` and `openSession` — clear it, and the schedule
   * poller's baseline is re-armed by the same `transcriptGen` bump.
   */
  const shownRuns = new Set<string>();
  /**
   * WHERE `out.jsonl` ENDED WHEN THIS PAGE LAST FINISHED STREAMING A RUN, by
   * run id. A host runs many turns under one id (a background job's wake, a
   * send-now's queued line), so "this id was shown" cannot mean "this id is
   * never attached again": a live run whose open turn began at or past this mark
   * (`turn_at`) is a turn the page has not streamed, and `adoptWatch` attaches
   * to it. An id with no mark here, or whose newest rows are only bookkeeping
   * after the final result, is the turn just streamed.
   */
  const streamedEnd = new Map<string, number>();
  /** The run a Ctrl+X was sent to; its loop's end looks for the queued line's
   *  turn at once instead of waiting for the standing watch. */
  let sendNowRun = "";
  /**
   * AND THE SHORT-LIVED HALF: ids a `resumeAttach` is in the middle of claiming.
   *
   * The early `shownRuns` write was doing two jobs and only one of them was
   * wrong. The other is real: while this frame is probing an id, nothing else
   * may attach to the same run behind it (Bugbot PR #1075 — the schedule poller
   * asks `hasShownRun` and would otherwise append the turn a second time). A
   * claim is held for the length of the attach and RELEASED when it ends
   * without having attached, so the recovery lap finds the id free again.
   *
   * THE VALUE IS THE ATTACH'S SEAT, and both halves of that matter (Bugbot
   * 3975433059). `newChat`/`openSession` clear the claims along with
   * `shownRuns`: an attach whose transcript has been replaced is abandoned — it
   * will bail on its own generation check — and leaving its id claimed meant
   * Back during an adopted, scheduled or `?run=` attach kept that run
   * unadoptable until the probe returned, or for the rest of the page if the
   * poll hung. But a cleared claim can be RE-TAKEN by the watch's next lap
   * before the abandoned attach's `finally` runs, so the release is conditional
   * on still holding the seat it took — otherwise the old attach's exit would
   * quietly let go of the new one's claim.
   */
  const claimingRuns = new Map<string, number>();
  /** Publish the renderer's gate, and only on a real change: it is read in a
   *  layout effect, so a no-op emit is a wasted frame on every poll. */
  const setAdopting = (value: boolean) => {
    if (state.adopting !== value) emit({ adopting: value });
  };
  /** Aborted by `dispose`, so the in-flight poll and its `sleep` do not outlive
   *  the unmount by a lap (agent.ts takes the signal). */
  let life: AbortController | null = typeof AbortController === "function" ? new AbortController() : null;

  // ---- per-transcript memos (T:15721-15756) -------------------------------
  const answeredStates = new Set<string>();
  const notedStates = new Set<string>();
  const nullStatePolls = new Map<string, number>();
  const notedSkills = new Set<string>();
  /** id → row, in ARRIVAL order (Map preserves insertion) — T:13740 permCards.
   *  Capped like every other per-transcript memo: `publishPermissions` re-sorts
   *  and re-emits the whole list on each change, so an uncapped map is a list
   *  that grows for the life of the session. */
  const permCards = new Map<string, PermissionRow>();
  /** tool_use_id -> chip note of a call the Ask-when-risky policy let through. */
  const autoNotes = new Map<string, string>();
  /** The live turn's key, or null between turns — T:15852 activeSegBody. The one
   *  thing outside the loop that has to put something INTO the streaming turn. */
  let activeTurnKey: string | null = null;
  /**
   * T:16024 — follow-ups this page handed to the live run that the MODEL has
   * not answered yet.
   *
   * The lifetime is the TURN, not the `send` round-trip, and that is the whole
   * correction here (QA round 3a, defects 2 and 5). An entry used to be dropped
   * the instant `send` came back `{sent: true}` — which only means the inbox
   * took the bytes, ~200 ms after Enter. So the "N follow-ups are queued" hint
   * existed, was styled, and was tested, and no user ever saw it: it lived for
   * one HTTP round-trip and then left, while the message it described sat in the
   * CLI's queue for the rest of the run.
   *
   * An entry now leaves only for a reason:
   *   - the send FAILED (`giveBack`) — the agent never saw it, so the bubble
   *     goes too;
   *   - the run ENDED (`clearQueued`, pollLoop's finally) — the CLI drains its
   *     queue as part of the run, so nothing is queued once the run is over;
   *   - a STOP stranded it (`stopRun`) — it goes back to the composer.
   *
   * `wire` is the outgoing form (what `still_queued` would name); `typed` is
   * what the user actually put in the box, which is what a handback owes them
   * back. `bubble` is the optimistic turn's key, so a strand can un-post it.
   *
   * `landed` is WHETHER THE INBOX CONFIRMED THE SEND — set the moment `send`
   * answers `{sent: true}`, which is also the moment `followupSeq` is bumped.
   * It is what `stopRun` needs to tell "the CLI never got this" from "the CLI
   * got it and, on the measured behaviour of the held-open stdin, echoed it
   * straight away" (feedback #11 — see `stopRun`).
   *
   * `opts` IS THE SEND'S OWN OPTIONS, kept for exactly one reason: the pictures.
   * `ClaudeChat.beginSend` parked them under `opts.attachments` before the send
   * began, and a strand is a send that did not go — so whoever strands the entry
   * owes them back through `returnSend`, not just the words through `onStranded`
   * (Bugbot, PR #1064). `handedBack` keeps that from happening twice when the
   * still-in-flight POST later settles into `giveBack`.
   */
  const queued: {
    seq: number;
    wire: string;
    typed: string;
    bubble: string;
    landed: boolean;
    opts: SendOptions;
    handedBack: boolean;
  }[] = [];
  let queuedSeq = 0;
  const publishQueued = () =>
    emit({ queued: queued.map((q) => q.typed || q.wire), queuedKeys: queued.map((q) => q.bubble) });
  /** Every entry, gone, published once. The run is over: the CLI has either
   *  answered these or died with them, and neither is "queued". */
  const clearQueued = () => {
    if (!queued.length) return;
    queued.length = 0;
    publishQueued();
  };
  /**
   * …AND THE SAME MESSAGES AS THE RUN SEES THEM (`PollResponse.inbox`).
   *
   * `queued` above is this DOCUMENT's memory of what it sent, and that is
   * exactly what a reload — or the standing watch's `refreshHistory`, a full
   * `turns` replace four times a minute — throws away, while the CLI goes on
   * holding the words in its own stdin queue. Nothing has consumed the message,
   * so the transcript does not have it either, and the reader's line vanished
   * from the screen until the model got to it (Akshil, 2026-09-12).
   *
   * So the run reports its undrained inbox and this republishes it verbatim.
   * The DEDUPE is not here: whether a row still needs a bubble depends on what
   * the transcript and the optimistic list are drawing right now, which is a
   * render-time question (`protocol/inbox.inboxBubbles`).
   *
   * IDENTITY IS THE LIST'S CONTENT, so an unchanged inbox emits nothing: this
   * runs on every poll, and a fresh array each lap would re-render the chat four
   * times a second for a list that had not moved.
   */
  let inboxSig = "";
  const publishInbox = (rows: InboxMessage[]) => {
    const sig = rows.map((r) => `${r.id}\u0000${r.text}`).join("\u0001");
    if (sig === inboxSig) return;
    inboxSig = sig;
    emit({ inbox: rows });
  };
  /**
   * THE CLI TOOK THESE LINES (`PollResponse.inbox_taken`): a `command_lifecycle`
   * `started`/`completed` receipt or the `isReplay` echo named the uuid. A
   * `queued` entry is "queued for this turn" only until then — it used to stand
   * until the run ended, so a line the CLI read three seconds after Enter still
   * said "1 follow-up is queued" for the rest of the turn. Keyed by the page's
   * own `client_uuid` (the inbox entry's uuid since the journal work).
   */
  const noteTaken = (ids: readonly string[] | null | undefined) => {
    const list = Array.isArray(ids) ? ids.filter((u) => typeof u === "string" && u) : [];
    if (!list.length) return;
    const known = new Set(state.taken);
    const fresh = list.filter((u) => !known.has(u));
    if (fresh.length) emit({ taken: [...state.taken, ...fresh].slice(-128) });
    const gone = new Set(list);
    let moved = false;
    for (let i = queued.length - 1; i >= 0; i--) {
      const id = queued[i].opts.clientId;
      if (id && gone.has(id)) {
        queued.splice(i, 1);
        moved = true;
      }
    }
    if (moved) publishQueued();
  };
  /** The conversation on screen is being replaced: the held lines were its. */
  const clearInbox = () => publishInbox([]);
  /**
   * THE SERVER'S INBOX IS THE TRUTH FOR EVERY LINE THE INBOX CONFIRMED. An
   * optimistic entry whose `send` landed stays listed exactly as long as the
   * run reports it (undrained, or drained and not yet echoed); once the run no
   * longer names it the CLI has the line, or the host is gone, and the entry
   * goes. Keyed by the line's own id, never by its words, so two identical
   * lines are two entries. An entry still in flight (`!landed`) is not the
   * server's to judge yet.
   */
  const reconcileQueued = (rows: readonly InboxMessage[]) => {
    const held = new Set(rows.map((r) => r && r.uuid).filter((u): u is string => !!u));
    // A line sent without an id can only be matched by its words, one row per
    // entry.
    const words = new Map<string, number>();
    for (const r of rows) {
      if (r && !r.uuid) words.set(inboxKey(r.text), (words.get(inboxKey(r.text)) ?? 0) + 1);
    }
    let moved = false;
    for (let i = 0; i < queued.length; i++) {
      const q = queued[i];
      if (!q.landed) continue;
      const id = q.opts.clientId;
      let gone: boolean;
      if (id) gone = !held.has(id);
      else {
        const k = inboxKey(q.wire);
        const n = words.get(k) ?? 0;
        gone = n === 0;
        if (n > 0) words.set(k, n - 1);
      }
      if (gone) {
        queued.splice(i--, 1);
        moved = true;
      }
    }
    if (moved) publishQueued();
  };
  /** An authoritative inbox answer (a poll's, or a history read beside a live
   *  run): published, and the optimistic list brought into line with it. */
  const landInbox = (rows: InboxMessage[]) => {
    publishInbox(rows);
    reconcileQueued(rows);
  };

  /**
   * THE RUN'S BACKGROUND TASKS (SPEC T-5, `ChatState.tasks`). Sticky for the
   * run: a poll whose list is empty or absent keeps the last non-empty one of
   * the SAME run, because the panel blinking out for one lap is worse than a
   * list one poll stale. A different run's empty list clears it — the old
   * run's tasks are not this run's. Identity is the content, like the inbox:
   * the list rides every poll and an unchanged one emits nothing.
   */
  let tasksSig = "";
  const publishTasks = (rows: TaskRecord[] | null | undefined, runId: string | null) => {
    const list = Array.isArray(rows) ? rows.filter((t) => !!t && typeof t.id === "string") : [];
    const sig = (runId ?? "") + "\u0002" + JSON.stringify(list);
    if (sig !== tasksSig) {
      tasksSig = sig;
      emit({ tasks: list, tasksRunId: runId });
    }
    ensureHostWatch();
  };
  /**
   * THE RUN THAT OWNS THE LIST HAS ENDED (SPEC T-5 review #4): anything it
   * still had active is downgraded to `unknown`, `ended_at` null — the panel's
   * clock stops, a Monitor chip stops saying "watching" and no Output button
   * aims at a dead host.
   *
   * …UNLESS ITS SESSION HOST IS STILL RUNNING THE WORK (the done poll's
   * `tasks_pending`; the callers then watch instead). A TURN ending is
   * not the work ending (Akshil, 2026-10-18): a `sleep 600`, a dev server, a
   * background Agent or a Monitor runs on after the reply, and its row stays
   * LIVE — its clock, its Stop, its Output (they address this run, which the
   * host still answers for) — until the host says the job is over
   * (`watchHostTasks`), when it ends with its real status and leaves the
   * strip at once. Only a host that is really gone downgrades.
   */
  const endRunTasks = (runId: string | null) => {
    if (!runId || state.tasksRunId !== runId) return;
    const ended = endActiveTasks(state.tasks);
    if (ended) publishTasks(ended, runId);
  };
  /**
   * WATCH THE HOST THAT OWNS THE STRIP (Akshil, 2026-10-18). The strip's rows
   * come from one authority: the host registry of `state.tasksRunId`. Nothing
   * else polls a host that outlived its turn — the poll loop stopped at `done`,
   * and the standing watch only refreshes history when the TRANSCRIPT grows,
   * which a job that exits, or is stopped from the Tasks list, without waking
   * the model never does. So while the strip holds live rows owned by `runId`,
   * ask the agent's `tasks` (the registry caught up from `out.jsonl`) every
   * `HOST_TASKS_MS` and publish what it says.
   *
   * The watch belongs to the OWNER RUN, never to a poll loop: a loop starting,
   * ending or being retired does not touch it, and `ensureHostWatch` (called by
   * every `publishTasks` and by every loop's end) restarts it whenever live
   * rows are owned and nothing is asking. It stops by itself: a poll loop on
 * the same run taking over (the loop's end restarts it), another
   * conversation or run taking the strip, nothing left running
   * (`tasks_pending` false), the host gone (`host_alive` false, or its run dir
   * swept — the rows end as `unknown`), `HOST_TASKS_TRIES` failed asks in a
   * row, or dispose. One watch at a time: a call for the run already watched
   * is a no-op, and any other call retires the older one.
   */
  let hostWatch = 0;
  let hostWatched = "";
  const watchHostTasks = (runId: string) => {
    if (hostWatched === runId) return;
    hostWatched = runId;
    const seq = ++hostWatch;
    // A poll loop on this run carries the rows itself, and two askers on one
    // run double the requests and flicker the strip: the watch stands down
    // while one is active and the loop's end restarts it (`ensureHostWatch`).
    const mine = () =>
      seq === hostWatch && !disposed && state.tasksRunId === runId && activeRun !== runId;
    void (async () => {
      let failures = 0;
      try {
        for (;;) {
          await sleep(HOST_TASKS_MS);
          if (!mine()) return;
          // A hidden tab does not ask: a dev server can hold a host for days.
          // The lap resumes when the tab is looked at again.
          if (typeof document !== "undefined" && document.hidden) continue;
          let res: RunTasksResponse | ErrorOnly | null = null;
          try {
            res = await run("tasks", { run_id: runId });
          } catch {
            res = null;
          }
          if (!mine()) return;
          if (res && isUnknownRun(res.error)) {
            // The host's run dir is gone: nothing answers for these rows.
            endRunTasks(runId);
            return;
          }
          if (!res || res.error || !("tasks" in res) || !Array.isArray(res.tasks)) {
            // A dropped socket or a busy server is not the job ending: try a
            // few laps before giving up on the host.
            if (++failures >= HOST_TASKS_TRIES) return;
            continue;
          }
          failures = 0;
          publishTasks(res.tasks, runId);
          if (!res.host_alive) {
            endRunTasks(runId);
            return;
          }
          // The last job ended: its row now carries its real status and
          // leaves the strip at once (TasksPanel lists active rows only); the task row
          // moves to Done on the Tasks page.
          if (!res.tasks_pending) return;
        }
      } finally {
        if (seq === hostWatch) hostWatched = "";
      }
    })();
  };
  /**
   * THE INBOX AFTER THE LOOP IS GONE. A run that reported its inbox leaves the
   * last poll's rows on screen, and no poll runs to say the host drained them
   * after that, or died with them: a line would sit in the queued strip, and
   * out of the transcript, for good. So while rows (or optimistic entries) are
   * held, ask history, whose `live_run`/`inbox` fields are the same authority
   * (`landInbox`; a run that is no longer live lands the empty list). One watch
   * at a time; it ends when nothing is held, after `INBOX_WATCH_LAPS`, the reader leaves the conversation
   * (`logGen`), or dispose. A lap is skipped while a loop or send is in flight
   * (it reads the inbox itself) and while the tab is hidden.
   */
  let inboxWatch = 0;
  const watchInbox = (sessionId: string) => {
    if (!sessionId || (!state.inbox.length && !queued.length)) return;
    const seq = ++inboxWatch;
    const gen = logGen;
    void (async () => {
      for (let lap = 0; lap < INBOX_WATCH_LAPS; lap++) {
        await sleep(HOST_TASKS_MS);
        if (seq !== inboxWatch || disposed || logGen !== gen) return;
        // A loop or send in flight reads the inbox itself: skip the lap.
        if (activeRun || sending) continue;
        if (typeof document !== "undefined" && document.hidden) continue;
        await refreshHistory(sessionId);
        if (seq !== inboxWatch || disposed || logGen !== gen) return;
        if (!state.inbox.length && !queued.length) return;
      }
    })();
  };
  /** Start the owner's watch when the strip holds live rows and none is
   *  running. Idempotent, and cheap enough to call on every publish. A run this
   *  page is polling right now needs none: its own poll carries the rows (the
   *  loop's end calls this again once `activeRun` is let go). */
  function ensureHostWatch(): void {
    const owner = state.tasksRunId;
    if (!owner || disposed || activeRun === owner || !stillShown(state.tasks)) return;
    watchHostTasks(owner);
  }
  /**
   * HISTORY'S TASKS, on a restore and on every refresh — one rule for both
   * (`openSession` has already cleared the last conversation's list).
   * Nothing live (`live_run` "" or absent): history's list IS the answer, empty
   * included, owned by no run (its host is gone, so no Output) — unless the
   * session host is still alive (`tasks_run`): the turn ended but a background
   * task runs on, and the host's run owns the list so Stop/Output can reach
   * it, watched until that work ends. A live run:
   * owned by THAT run; an empty answer about the run already drawn keeps the
   * list (the poll owns a live run's tasks), any other answer replaces it.
   */
  const landHistoryTasks = (res: HistoryResponse) => {
    // An older server sends no `tasks` at all: that says nothing, not "none".
    if (!Array.isArray(res.tasks)) return;
    const rows = res.tasks;
    if (!res.live_run && res.tasks_run && rows.some((t) => t && isActive(t.status))) {
      // NO TURN OPEN, a host alive with work it still runs: the rows stay live,
      // owned by the host's run, and the host is watched for their end
      // (`watchHostTasks`) — a reload, or the standing watch's refresh after
      // the turn, lands here. A turn this page has under way owns the list
      // through its poll. (Not `sending`: a restore holds that gate while it
      // lands history.)
      if (activeRun) return;
      publishTasks(rows, res.tasks_run);
      // …and that work can still ASK something nobody would see (`cardWatch`;
      // Bugbot 4312038980): this road has no poll loop to start it.
      void cardWatch(res.tasks_run, logGen, state.transcriptGen);
      return;
    }
    // …AND WHILE A HOST WATCH HOLDS LIVE ROWS, a history answer that says
    // nothing live does not replace them (Bugbot 4307278676): history's walk
    // can name another run dir, or race the host's own liveness, and nulling
    // the owner here would kill the watch — the job's real end, the dead-host
    // downgrade and its leaving would never come. The watch ends by itself.
    if (!res.live_run && state.tasksRunId && hostWatched === state.tasksRunId) return;
    const owner = res.live_run || res.tasks_run || null;
    if (owner && !rows.length && state.tasksRunId === owner && state.tasks.length) return;
    publishTasks(rows, owner);
  };
  /** The plain hint a newer plain hint replaced: what a withdrawal of the
   *  newer one reverts to (the server's `_WorktreeScan.fail` replays the same
   *  way inside one window, this carries it across windows). */
  let replacedHint: WorktreeHint | null = null;
  /** Withdraw worktree paths whose call errored (`worktree_failed`): the hint
   *  the page holds drops them, as the `prev` under an agent hint too. Runs
   *  before the window's own hint lands, so a failed path never becomes the
   *  `prev` of a later one. */
  const withdrawWorktrees = (failed: readonly string[] | undefined) => {
    const cur = state.worktreeHint;
    if (!cur || !failed?.length) return;
    let next: WorktreeHint | null = cur;
    if (cur.via === "agent") {
      if (cur.prev && failed.includes(cur.prev.path)) {
        const { prev: _prev, ...rest } = cur;
        next = rest;
      }
    } else if (failed.includes(cur.path)) {
      // The hint that stood before the withdrawn one stands again, unless its
      // own call failed too.
      next = replacedHint && !failed.includes(replacedHint.path) ? replacedHint : null;
      replacedHint = null;
    }
    if (next !== cur) emit({ worktreeHint: next });
  };
  /** Publish a worktree hint, only when it differs from the current one (an
   *  equal hint on every poll must not bump `rev`). `via: "exit"` is the
   *  backend's "work left the worktree" marker and clears it. */
  const landWorktreeHint = (hint: WorktreeHint | null | undefined) => {
    if (hint === undefined) return;
    const cur = state.worktreeHint ?? null;
    // `git worktree remove <other>` leaves a hint for a different absolute
    // path standing; everything else that exits clears it.
    // The path a standing hint really names: an agent hint's own is empty, its
    // `prev` is the main agent's worktree.
    const standing = !cur ? null : cur.via === "agent" ? (cur.prev ?? null) : cur;
    if (hint && hint.via === "exit" && hint.removed && standing && standing.path.startsWith("/") && standing.path !== hint.removed) return;
    let next = hint && hint.via !== "exit" ? hint : null;
    // Removing the checkout an agent hint's `prev` names drops only `prev`: the
    // isolated task is still running, so its label stays.
    if (hint && hint.via === "exit" && hint.removed && cur && cur.via === "agent" && cur.prev && cur.prev.path === hint.removed) {
      const { prev: _prev, ...rest } = cur;
      next = rest;
    }
    // An isolated Task must not make the page forget the worktree the main
    // agent stands in: carry it as `prev` (the server does the same in a window
    // that can see it).
    if (hint && hint.via !== "exit" && next && next.via === "agent" && !next.prev && standing && standing.path.startsWith("/") && standing.via !== "exit") {
      next = { ...next, prev: { path: standing.path, branch: standing.branch, via: standing.via } };
    }
    if (next && next.via !== "agent" && cur && cur.via !== "agent" && cur.path !== next.path) replacedHint = cur;
    if (
      next === cur ||
      (next &&
        cur &&
        next.path === cur.path &&
        next.branch === cur.branch &&
        next.via === cur.via &&
        (next.label ?? "") === (cur.label ?? "") &&
        (next.prev?.path ?? "") === (cur.prev?.path ?? ""))
    )
      return;
    emit({ worktreeHint: next });
  };
  /** The conversation on screen is leaving: its tasks go with it. */
  const clearTasks = () => {
    tasksSig = "";
    hostWatch++; // the host watch belongs to the conversation that is leaving
    hostWatched = "";
    if (state.tasks.length || state.tasksRunId !== null) emit({ tasks: [], tasksRunId: null });
    // …and so does the worktree hint the model's tool calls raised.
    replacedHint = null;
    if (state.worktreeHint) emit({ worktreeHint: null });
  };

  // ---- params (the exact moments T writes them) ---------------------------
  //
  // THE DEFAULT IS RUNTIME.JS'S DEFAULT, which is a BARE `set`: first change on
  // a pristine entry pushes, everything after it replaces, and a write made
  // before any gesture in the document takes the replace path anyway
  // (R:1233-1254, and the store's own `sawGesture`). Making "replace" the
  // default here inverted that contract — Back stopped returning to the landing
  // from a chat the reader had just opened, because the entry it opened on
  // stayed pristine for the whole session. Only two writes are genuinely
  // "replace": `run`, which is in-flight bookkeeping (T:13036), and the plan
  // card's landing mode, which is a CONSEQUENCE of an approval sitting behind an
  // `await` (T:14576-14580).
  const setParam = (
    patch: Record<string, string | null>,
    history: "push" | "replace" = "push",
  ) => deps.params.set(patch, { history });

  /**
   * TELL THE SERVER A TURN IS OPEN ON THIS SESSION, so every OTHER surface's
   * ring says so within a poll instead of within a file write.
   *
   * `announceTasksChanged` below is a message between documents on this origin;
   * this is the other half, and it is needed because the turn does not start in
   * the server at all — a chat here runs `claude -p` in a session host, out of
   * process, and the CLI publishes the fact two to four seconds later. Until
   * then the listing read the row as done, so every turn sent from this app
   * wore a done ring for its first seconds and a short turn for all of it
   * (Akshil, 2026-09-15). See `tasks_watch.mark_running`.
   *
   * BEST-EFFORT, like everything else on this boundary: the server-side mark
   * expires by itself and the registry overrides it, so a rejected call costs
   * the first seconds of one ring. A session id we do not have yet — the first
   * turn of a brand-new chat — is simply not marked here; `noteSessionId` marks
   * it the moment the poll names it.
   *
   * `seat` is `pollLoop`'s `loopSeq` for the turn this call belongs to (`0` for
   * an untracked ping — see `noteSessionId`). The POST's promise is stashed in
   * `runningMarks` under it so THIS SEAT's `noteTurnIdle` can wait for it to
   * land before firing idle (Bugbot #1163) — otherwise two independent
   * fetches race and idle can beat running to the server.
   *
   * Also carries a `turn` timestamp (`wallClock()` — a real-world stamp, not a
   * duration, captured here as the earliest this event is true) so the server
   * can reject a running mark that arrives after a LATER `mark_idle` already
   * stood the session down (`tasks_watch.mark_running`'s stale-turn check):
   * belt-and-suspenders for the same race, for the ping this function cannot
   * itself await (the one `noteSessionId` fires from `resumeAttach`, seat `0`).
   *
   * `prompt` is THE WORDS JUST SENT — what the user typed, with the
   * `<live-app-state>` block already off it (`sendMessage`'s `spoken`) — and
   * the chat's FILE rides along with it. Both are facts only the sender holds
   * this early, and the listing wants them for the same reason it wants the
   * ring: the row should read "running, on these words" at the send, not once
   * the transcript on disk has caught up. Absent on a mark that has no send
   * behind it (`resumeAttach`'s ping, a re-attached run), and the server keeps
   * whatever it already knew in that case. THE SERVER REMAINS THE SOURCE OF
   * TRUTH: this only tells it sooner, and it hands the row back as it always
   * did.
   */
  const noteTurnRunning = (id: string, seat: number, prompt?: string) => {
    if (!id) return;
    const p = markTaskRunning(id, wallClock(), {
      ...(prompt ? { text: prompt } : {}),
      ...(FILE ? { file: FILE } : {}),
    }).then(
      () => {},
      () => {
        // The 20-30 s polls, and the registry behind them, remain the fallback.
      },
    );
    if (seat) runningMarks.set(seat, p);
  };

  /**
   * TELL THE SERVER THE TURN JUST CLOSED, the symmetric other half of
   * `noteTurnRunning` — see `tasks_watch.mark_idle` / `POST /api/tasks/idle`.
   *
   * Without this the mark placed at the turn's start only comes down by a
   * registry row disappearing (up to a tick late) or by its own fifteen-second
   * TTL, so a three-second turn wore a running ring for the rest of that
   * window after the reply had already landed on screen (Akshil, 2026-09-15).
   * This is the earliest anything can say the turn is OVER, the same way the
   * mark itself was the earliest anything could say it had started.
   *
   * AWAITS THIS SEAT'S OWN running POST FIRST (Bugbot #1163). `pollLoop` fires
   * `noteTurnRunning` and moves on without waiting, so for a short turn the
   * idle fetch can reach the server before the running one — `mark_running`
   * then reads the late running as a fresh send and clears the stand-down
   * `mark_idle` just made, leaving the row `in_progress` for the whole mark
   * TTL: the exact leftover ring this call exists to prevent. Ordering the two
   * requests per turn closes that for the normal case; the `turn` timestamp
   * below is the fallback for the one running ping this cannot order (an
   * untracked seat `0`).
   *
   * BEST-EFFORT, like its counterpart: the registry-corroborated stand-down
   * and the TTL both still apply if this call never lands.
   */
  const noteTurnIdle = (id: string, seat: number) => {
    if (!id) return;
    const turn = wallClock();
    const pending = runningMarks.get(seat);
    if (seat) runningMarks.delete(seat);
    void (pending ?? Promise.resolve()).then(() =>
      markTaskIdle(id, turn).catch(() => {
        // The registry-corroborated stand-down and the TTL remain the fallback.
      }),
    );
  };

  /** T:16245 — a session id arrived on the poll. `seat` is the owning
   *  `pollLoop`'s `loopSeq`, or omitted (`0`) for a caller with no loop of its
   *  own yet — `resumeAttach`'s own probe, ahead of the `pollLoop` it hands off
   *  to, which re-marks running (with its own real seat) the moment it starts
   *  regardless (see `noteTurnRunning`). */
  const noteSessionId = (id: string, seat = 0, prompt?: string) => {
    if (!id || state.sessionId === id) return;
    setParam({ session_id: id });
    emit({ sessionId: id });
    // A NEW CHAT LEARNS ITS OWN NAME MID-TURN, and this is the first moment the
    // mark above can name it. Guarded on a live run, so re-opening a finished
    // conversation does not announce a turn that is not happening.
    if (activeRun) noteTurnRunning(id, seat, prompt);
  };

  /** T:16333 / T:17793 / T:13036 — `run` is in-flight bookkeeping and is
   *  cleared with `{history:"replace", default:""}`: absent is the spelling for
   *  "none", and clearing a real one must never buy the visit's history entry. */
  const clearRunParam = () => setParam({ run: null }, "replace");
  /** T:16678 / T:16151 / T:17437 — the same write, for the same reason. */
  const setRunParam = (runId: string) => setParam({ run: runId }, "replace");

  /** T:16435-16441 — tell every OTHER document on this origin that a turn just
   *  started or ended here. The shell's tasks store listens for it, and so does
   *  another copy of this page's live watch (D415). Best-effort. */
  const noteChatActivity = () => {
    try {
      deps.onActivity?.();
      announceTasksChanged();
    } catch {
      // The 20-30 s polls remain the fallback.
    }
  };

  const setRunningUi = (on: boolean, status: RunStatus = on ? "running" : "idle") =>
    emit(
      // `lastRunId` is written on the way UP and never on the way down: it is
      // the id the queue's admission names to be recognised as this folder's own
      // caller, and the window it exists for is precisely the one after the turn
      // ended (see `ChatState.lastRunId`).
      on
        ? { status, runId: activeRun, ...(activeRun ? { lastRunId: activeRun } : {}) }
        : { status, runId: null },
    );

  // ---- turns --------------------------------------------------------------

  let turnSeq = 0;
  const nextKey = (prefix: string) => `${prefix}:${++turnSeq}`;
  /** T:15196 `cardSeq` — numbers segment CONTAINERS for the life of the
   *  controller, so two turns' second thinking block cannot share one collapse
   *  override (segments.ts `cardKey`). */
  let cardSeq = 0;

  const pushTurn = (turn: Turn) => emit({ turns: [...state.turns, turn] });

  const replaceTurn = (key: string, patch: Partial<AssistantTurn>) => {
    const turns = state.turns.map((t) =>
      t.key === key && t.role === "assistant" ? { ...t, ...patch } : t,
    );
    emit({ turns });
  };

  const dropTurn = (key: string) => emit({ turns: state.turns.filter((t) => t.key !== key) });

  /**
   * PR2 — THE SENT BUBBLE LETS GO OF ITS BLOB URLS.
   *
   * `ClaudeChat.beginSend` parks a send's attachments under the very
   * `Receipt[]` it hands down here, and on the road that LANDED it re-points
   * those receipts at the copy the server now holds (`settleReceipts`) so the
   * object URLs can be released. The rows are memoized on identity, so the
   * replacement has to come through the store or the `<img>` would keep the URL
   * that is about to be revoked (Bugbot, PR #1064).
   *
   * THE ARRAY IS THE ADDRESS, exactly as it is for the hand-back: a send whose
   * bubble was dropped (a rollback, a `newChat`) finds no turn and settles
   * nothing, rather than rewriting another send's receipts.
   */
  const settleAttachments = (receipts: Receipt[], next: Receipt[]): void => {
    if (disposed) return;
    let found = false;
    const turns = state.turns.map((t) => {
      if (t.role !== "user" || t.attachments !== receipts) return t;
      found = true;
      return { ...t, attachments: next };
    });
    if (found) emit({ turns });
  };

  /** T:13446 `addUser` — the bubble goes up BEFORE anything slow on the send
   *  path: the user's words appearing instantly is worth more than a receipt and
   *  a bubble arriving together (T:16490). */
  const addUser = (
    text: string,
    raw?: string,
    attachments?: Receipt[],
    appState = false,
    /** PR3 `SendOptions.optimisticKey`: fill THAT row instead of adding one. */
    adopt?: string,
    /** `SendOptions.clientId` — see `UserTurn.clientId`. */
    clientId?: string,
  ): UserTurn => {
    // ADOPTION IS A REPLACE IN PLACE, and it has to be: the optimistic row is
    // already the last bubble in the log, and pushing a second one would leave
    // the reader looking at their message twice while the first send is still
    // out. A key that is no longer in the log (a Back mid-capture) is not
    // adopted — the row it named is gone, so this send posts its own.
    const held = !!adopt && state.turns.some((t) => t.key === adopt && t.role === "user");
    // WHEN, in the same epoch SECONDS a restored turn carries (agent.py
    // `_row_ts`), so the hover clock reads identically on a message you just
    // sent and the same message after a reload. Off `wallClock` and never the
    // controller's `now`, which is the DURATION clock every elapsed-time reader
    // shares and which a test may set to `1_000` (review #9). Stamped from the
    // ADOPTED row when there is one: the optimistic bubble went up when the
    // user pressed send, and the capture that ran in between is not part of
    // what they did.
    const heldTs = held
      ? (state.turns.find((t) => t.key === adopt && t.role === "user") as UserTurn | undefined)?.ts
      : undefined;
    const turn: UserTurn = {
      role: "user",
      key: held ? (adopt as string) : nextKey("u"),
      text,
      ts: typeof heldTs === "number" ? heldTs : wallClock() / 1000,
      ...(raw ? { raw } : {}),
      // The receipt rides the bubble the send posted, so the row is under the
      // words from the first paint rather than appended after the start
      // round-trip (T:16560-16583 appends it to the last `.turn.user`).
      ...(attachments && attachments.length ? { attachments } : {}),
      // The push channel's own receipt legacy hangs under the bubble
      // (T:16588-16596). Set from the block actually composed into `raw`, never
      // from "is there a pane" — a pane that has told us nothing produces no
      // block and owes no receipt.
      ...(appState ? { appState: true as const } : {}),
      ...(clientId ? { clientId } : {}),
    };
    if (held) emit({ turns: state.turns.map((t) => (t.key === turn.key ? turn : t)) });
    else pushTurn(turn);
    return turn;
  };

  /**
   * PR3 — THE OPTIMISTIC BUBBLE, and the pair that owns it.
   *
   * A caller whose send path is async before it can call `sendMessage` (the
   * annotation round photographs the pane first) posts the typed words here the
   * moment the composer clears its box, hands the key down as
   * `SendOptions.optimisticKey`, and the send's own bubble adopts this very row
   * — one bubble, however long the capture took. A send that never reached the
   * controller drops it (`dropOptimisticUser`, and `returnSend` for the roads
   * that refuse inside).
   */
  const postOptimisticUser = (text: string, pending?: UserTurn["pending"]): string => {
    if (disposed || !text) return "";
    // THE TAG RIDES THE ROW, not a side list: the page outbox's bubble IS this
    // turn, and `addUser`'s adoption rebuilds the turn without `pending` — which
    // is exactly when the tag should go, because the run has the words. Put up
    // WITH the tag, in one patch: untagged for a moment it is a landed line,
    // and would take the warnings above it down (D1715).
    if (!pending) return addUser(text).key;
    const key = nextKey("u");
    pushTurn({ role: "user", key, text, ts: wallClock() / 1000, pending });
    return key;
  };

  const dropOptimisticUser = (key: string): void => {
    if (!key || !state.turns.some((t) => t.key === key)) return;
    dropTurn(key);
  };

  const setOptimisticPending = (key: string, pending: UserTurn["pending"] | undefined): void => {
    if (!key || !state.turns.some((t) => t.key === key && t.role === "user")) return;
    emit({
      turns: state.turns.map((t) => {
        if (t.key !== key || t.role !== "user") return t;
        const { pending: _was, ...rest } = t;
        return pending ? { ...rest, pending } : rest;
      }),
    });
  };

  /**
   * BREAKOUT POSTURE (`deps.breakout`): this controller drives a research-only
   * side chat that starts as a fresh session. `breakoutSpent` flips once its
   * first `start` has landed; that send carries `deps.breakoutContext`, and
   * from then on `session_id` is the breakout's OWN session and every start is
   * `breakout: "resume"` (same policy). A breakout that already exists
   * (`deps.breakoutResume`) starts spent: it resumes its own session.
   */
  let breakoutSpent = !!(deps.breakout && deps.breakoutResume);
  const breakoutMode = (): "" | "1" | "resume" =>
    !deps.breakout ? "" : breakoutSpent ? "resume" : "1";

  /** "Fork from here" — see `ChatController.beginFork`. */
  const beginFork = (turnKey: string): string | null => {
    if (disposed || sending || state.status !== "idle" || curBackend() !== "claude") return null;
    const at = state.turns.findIndex((t) => t.key === turnKey);
    const turn = state.turns[at];
    if (at < 0 || !turn || turn.role !== "user" || !turn.uuid || turn.pending) return null;
    // A second fork while one is parked re-forks from what is still visible;
    // the newly hidden turns come earlier in the transcript than the ones
    // already parked, so they go first and cancelFork restores transcript order.
    const hidden = [...state.turns.slice(at), ...(state.fork?.hidden || [])];
    const text = turn.text;
    emit({
      turns: state.turns.slice(0, at),
      fork: { uuid: turn.uuid, text, hidden },
    });
    return text;
  };

  const cancelFork = (): void => {
    if (!state.fork) return;
    emit({ turns: [...state.turns, ...state.fork.hidden], fork: null });
  };

  /** T:13722 `addNote` — the ◍ / ◆ / ⏹ rows. */
  const addNote = (text: string, glyph: NoteTurn["glyph"], retire?: NoteTurn["retire"]): NoteTurn => {
    const turn: NoteTurn = { role: "note", key: nextKey("n"), text, glyph, ...(retire ? { retire } : {}) };
    pushTurn(turn);
    return turn;
  };

  /** T:13884-13886 — the mode the RUN is in. Written at start, by every poll
   *  that reports one, and by the two decisions that move a live run's mode. */
  const setPermissionMode = (mode: PermissionMode | "" | undefined) => {
    if (!mode || state.permissionMode === mode) return;
    emit({ permissionMode: mode });
  };

  /** The limit's instant, kept while the limit is open: a refresh past the
   *  reset drops the limit row (agent.py `_drop_resolved_errors`), and a LATER
   *  refresh that shows the chat resumed must still be able to place it
   *  (CodeRabbit #2749), for the session it was seen on. Stamped by
   *  `reportTrouble` the moment a live limit lands (an upper bound on the
   *  row's own time, so it can only miss a resume, never invent one), and
   *  replaced by the transcript's own stamp once a refresh carries it. */
  let limitAnchor: { sid: string; at: number } | null = null;
  /** The card's instant, epoch seconds, for the session it went up on: what a
   *  refresh tells "a turn landed below it" by (D1715). */
  let cardAnchor: { sid: string; at: number } | null = null;
  /**
   * A PLAN LIMIT IS OPEN ON THIS SESSION — set when one is reported (live, or
   * a reload ending on it), cleared only by a reply landing after it
   * (`replyLanded`). It outlives the row and the card on purpose: a send or a
   * Retry takes those down at once (D1715), but only a REPLY proves the window
   * open, so only a reply cancels the comebacks and frees `scheduledRuns`.
   */
  let limitOpenSid: string | null = null;

  /**
   * A failure, in BOTH halves.
   *
   * The `trouble` slot is the contract's, and it is the right home for the card
   * at the tail: it is the actionable surface, and only the newest failure is
   * worth acting on. The row goes in too, in chronological position — and the
   * UI suppresses the row for whichever failure the card is currently
   * showing, so nothing is said twice (`ui/Transcript.tsx` `lastErrorKey`).
   * Both live only at the tail (D1715, `emit`).
   *
   * `emit` once, not twice: two patches would paint an intermediate transcript.
   */
  const reportTrouble = (trouble: Trouble, opts: { keep?: boolean } = {}) => {
    const row: ErrorTurn = {
      role: "error",
      key: nextKey("e"),
      text: trouble.message,
      kind: trouble.kind,
      ...(trouble.quota ? { quota: trouble.quota } : {}),
      ...(opts.keep ? { keep: true as const } : {}),
    };
    const sid = state.sessionId;
    // THE LIMIT'S INSTANT, for `refreshHistory`'s "did the chat go on past
    // it" (the live row carries no transcript stamp).
    if (isPlanLimit({ text: trouble.message, quota: trouble.quota }) && sid) {
      limitAnchor = { sid, at: wallClock() / 1000 };
      limitOpenSid = sid;
    }
    cardAnchor = sid ? { sid, at: wallClock() / 1000 } : null;
    cardKeeps = !!opts.keep;
    cardSeen = null;
    // The same failure again at the tail (a re-attach that dropped again)
    // replaces its row: one warning, not a stack of copies (D1715).
    const last = state.turns[state.turns.length - 1];
    const again = !!last && last.role === "error" && !last.keep && last.text === row.text;
    emit({ trouble, turns: [...(again ? state.turns.slice(0, -1) : state.turns), row] });
  };

  /** T:13698 `addError(message)` — classify, then report. */
  const addError = (message: string, fromAgent = false) =>
    reportTrouble(troubleFromMessage(message, fromAgent, undefined, curBackend()));

  const isPlanLimit = (t: { text: string; quota?: Quota } | null | undefined) =>
    !!t && (limitHit(t.quota) || isPlanLimitText(t.text));

  /** See `ChatController.dismissWarnings` (D1715). The open limit stays open:
   *  its comebacks are a reply's to cancel. */
  const dismissWarnings = (): void => {
    if (disposed) return;
    const turns = state.turns.filter((t) => !isWarning(t));
    const card = !!state.trouble && !cardKeeps;
    if (turns.length === state.turns.length && !card) return;
    emit({
      ...(turns.length !== state.turns.length ? { turns } : {}),
      ...(card ? { trouble: null } : {}),
    });
  };

  /**
   * A REPLY LANDED (its first bubble opened, or a repair put one on screen):
   * the rows above it already went (D1715, `emit`); what is left is the
   * comeback bookkeeping. A reply after an open plan limit is the proof the
   * window is open — a tool call is already the API answering (Akshil,
   * 2026-10-18) — so the limit's comebacks are cancelled and its run's dedupe
   * mark freed: a limit the same run hits AGAIN (a wake that ran into the
   * window once more) is a new one, with its own row, card and comeback.
   * `at` (epoch ms, the reply's own clock) lets a reply cancel a comeback the
   * schedule lists even with no limit open in this frame.
   */
  const replyLanded = (at?: number) => {
    const open = !!limitOpenSid && limitOpenSid === state.sessionId;
    if (open) {
      limitOpenSid = null;
      limitAnchor = null;
      scheduledRuns.clear();
    }
    sweepComebacks(open, at);
  };

  /** Cancel the session's pending comebacks after a reply: always when a limit
   *  was open on this session (`hadLimit`, `replyLanded`), else only for a reply that landed
   *  (`at`, epoch ms) AFTER the newest comeback the schedule poll lists was
   *  booked (`deps.comebackBookedAt`). A reply with no time of its own — a
   *  reload's probe re-attaching to the run BEFORE the limit — cancels
   *  nothing, and neither bumps the retire generation that would cancel this
   *  window's own booking still in flight. */
  const sweepComebacks = (hadLimit: boolean, at?: number) => {
    if (!hadLimit) {
      const booked = deps.comebackBookedAt?.() ?? 0;
      if (!booked || !at || at <= booked) return;
    }
    // AND EVERY COMEBACK BOOKED ON THIS SESSION. The scheduled "Your usage
    // limit has reset. Continue…" is for a chat that is still stuck; fired
    // into one that has already gone on it is a stray prompt that redoes
    // work. Found on the SERVER'S list, not in a memory of what this frame
    // posted (Bugbot/CodeRabbit #1699): a reload empties any such memory,
    // and a second limit hit books a second row. A POST still in flight is
    // caught by `retiredAt` in `scheduleComeback`. Only when a limit was
    // open, or the schedule lists a comeback: an ordinary reply end must not
    // fetch the schedule.
    const sid = state.sessionId;
    // One sweep at a time on the poll's word alone: every new bubble of a
    // resumed turn lands here while the listing still shows the comeback.
    if (sid && (hadLimit || !cancelling.has(sid))) {
      const generation = (retiredAt.get(sid) ?? 0) + 1;
      retiredAt.set(sid, generation);
      cancelling.add(sid);
      void cancelComebacks(sid, generation).finally(() => cancelling.delete(sid));
    }
  };
  /** Sessions with a `cancelComebacks` sweep in flight. */
  const cancelling = new Set<string>();

  /** Cancel every pending comeback the server held for `sid` AT THE RETIRE,
   *  fire-and-forget. A comeback booked AFTER it (a retry that hit the limit
   *  again while the list was in flight) is for a chat that is stuck again,
   *  and stays (CodeRabbit #1699). "After" is read off THIS frame's own
   *  bookings — the retire generation each POST started under — not off the
   *  server-written `created` against the browser's clock, which skew can put
   *  on either side of the retire (CodeRabbit #1738). Every booking in flight
   *  is awaited first, so the one the list already holds has an id to keep. */
  const cancelComebacks = async (sid: string, generation: number) => {
    const list = deps.listSchedule ?? getSchedule;
    const cancel = deps.cancelSchedule ?? cancelScheduledMessage;
    try {
      const { entries } = await list();
      const booked = await Promise.all([...bookings]);
      const keep = new Set(booked.filter((b) => b.sid === sid && b.mark >= generation).map((b) => b.id));
      // A Retry now's continue (`retry_of`) and an "Ask again" copy
      // (`resent_from`) carry the same prompt but are a person's press, still
      // waiting its turn: never swept (Bugbot #2749; schedule.py `_asked_again`).
      const mine = entries.filter(
        (e) =>
          e.session_id === sid &&
          // BOTH marks (schedule.py `is_comeback`): a person's own message
          // under either alone is not the comeback.
          e.message === CONTINUE_PROMPT &&
          String(e.title || "").trim() === CONTINUE_TITLE &&
          e.state === "pending" &&
          e.retry_of === undefined &&
          e.resent_from === undefined &&
          !keep.has(e.id),
      );
      await Promise.all(mine.map((e) => cancel(e.id)));
      if (mine.length) announceTasksChanged();
    } catch (err: unknown) {
      console.warn("comeback cancel failed:", err instanceof Error ? err.message : err);
    }
  };

  /**
   * THE COMEBACK AFTER A USAGE LIMIT. Claude Code's own TUI waits in the open
   * session and continues the task when the plan window reopens; a headless
   * `-p` run gets no such wait — the turn ends on the limit and the process is
   * reaped. So the chat does the same thing with the infrastructure it already
   * has: one scheduled message on THIS session, due at the reset the CLI
   * reported (+ a minute), carrying the CLI's own fixed continuation prompt.
   * The schedule banner (`SchedBlock`) then shows the row with its time and
   * its cancel, exactly like any other pending message, and the fired run
   * resumes the conversation in place.
   *
   * Reported as trouble FIRST, with the window on it, so the card says when
   * the reset is even if the POST fails; the note and the card's "scheduled"
   * line land only once the server has the row. A refused POST is a NOTE
   * beside that card, never a second card: `reportTrouble` replaces the slot,
   * and the reset time is the one fact the reader must not lose (Bugbot
   * #1107). Once per run, and the guard comes BEFORE the row: `poll.done`
   * repeats on a re-attached or superseded loop, and the second pass must
   * print nothing and post nothing (Bugbot #1107).
   *
   * Returns whether it took the failure — false means the caller reports the
   * error the ordinary way (no session to schedule on, or no target).
   */
  const scheduledRuns = new Set<string>();
  /** session id → how many times its limit has been retired: a comeback whose
   *  POST settles after a reply already landed is cancelled on the spot. */
  const retiredAt = new Map<string, number>();
  /** Every comeback POST this frame has made, with the retire generation it
   *  started under (`retiredAt` at the time) — `cancelComebacks` keeps the
   *  ones booked at or after its own generation. A failed POST yields no id. */
  const bookings = new Set<Promise<{ sid: string; mark: number; id: string | null }>>();
  const scheduleComeback = (runId: string, error: string, quota: Quota): boolean => {
    // A scheduled continuation is a plain run: it would drop the research-only policy.
    if (deps.breakout) return false;
    if (scheduledRuns.has(runId)) return true;
    const sessionId = state.sessionId;
    if (!FILE || !sessionId) return false;
    scheduledRuns.add(runId);
    // THE PLAN LIMIT BY THE CLI'S OWN WORD (`quota.status === "rejected"`), not
    // by its sentence: "You've hit your 5-hour limit" matched none of the
    // classifier's phrases and drew "Something went wrong" with no reset time
    // and no Retry now.
    const trouble: Trouble = { ...troubleFromMessage(error, false, undefined, curBackend()), kind: "limit", quota };
    reportTrouble(trouble);
    // ONLY THE FIVE-HOUR WINDOW BOOKS ONE (`comebackWanted`, Akshil
    // 2026-12-07). A weekly or monthly limit days away keeps the card — its
    // reset time and Retry now — and schedules nothing. The failure is still
    // taken: the card above is its report.
    if (!comebackWanted(quota, wallClock())) return true;
    const post = deps.schedule ?? scheduleMessage;
    const retiredMark = retiredAt.get(sessionId) ?? 0;
    const posted = post({
      target: FILE,
      message: CONTINUE_PROMPT,
      due: continueDue(quota),
      session_id: sessionId,
      title: CONTINUE_TITLE,
      // The session's own agent (D2): a create naming none is pinned to the
      // current Preferences default.
      ...(curBackend() ? { backend: curBackend() } : {}),
      // …and the chat's own model and effort: a comeback naming none ran on
      // the CLI default (Haiku) while the composer still showed Fable.
      ...(curModel() ? { model: curModel() } : {}),
      ...(curEffort() ? { effort: curEffort() } : {}),
    });
    void posted
      .then((res: unknown) => {
        // NOT STORED: the server holds comebacks to the five-hour window too
        // (`routers/schedule.py`). The card already says when; nothing more.
        if ((res as { skipped?: unknown } | null)?.skipped) return;
        // A reply landed while this POST was in flight: the row it just made
        // is already stale. Cancel it now rather than note it.
        if ((retiredAt.get(sessionId) ?? 0) !== retiredMark) {
          const id = (res as { entry?: { id?: unknown } } | null)?.entry?.id;
          const cancel = deps.cancelSchedule ?? cancelScheduledMessage;
          if (typeof id === "string" && id) {
            void cancel(id)
              .then(() => announceTasksChanged())
              .catch((err: unknown) => {
                addNote(
                  "Could not cancel the follow-up: " + (err instanceof Error ? err.message : String(err)),
                  "\u25f7",
                );
              });
          }
          return;
        }
        // The card's line about the scheduled follow-up, and the CLI's own
        // wait sentence as a note in the log where the failure sits — only
        // while the card is still up: a send or a Retry took it down, and a
        // note under the newer line would be a warning off the tail (D1715).
        if (state.trouble === trouble) {
          emit({ trouble: { ...trouble, scheduled: true } });
          addNote(continueNote(quota), "\u25f7", "limit");
        }
        announceTasksChanged();
      })
      .catch((err: unknown) => {
        // Not once a reply has retired this limit (D1707): no follow-up is
        // wanted any more, so its failure is no news. Nor once the card is
        // down (D1715).
        if ((retiredAt.get(sessionId) ?? 0) !== retiredMark || state.trouble !== trouble) return;
        addNote(
          "Could not schedule the follow-up: " + (err instanceof Error ? err.message : String(err)),
          "\u25f7",
          "limit",
        );
      });
    const booking = posted.then(
      (res: unknown) => {
        const id = (res as { entry?: { id?: unknown } } | null)?.entry?.id;
        return { sid: sessionId, mark: retiredMark, id: typeof id === "string" && id ? id : null };
      },
      () => ({ sid: sessionId, mark: retiredMark, id: null }),
    );
    bookings.add(booking);
    return true;
  };

  // ---- skills / app_state (T:15771-15837) --------------------------------

  /** T:15771 `noteSkills`, minus the transcript row: poll replays every call
   *  in the file on each tick, so the id memo keeps one skill to one entry in
   *  `state.skills`. The `◆ skill · name` note turn is gone (chat redesign):
   *  it was machinery noise between the prose and the tool rows. */
  const noteSkills = (list: SkillRow[] | null | undefined) => {
    const fresh: SkillRow[] = [];
    for (const call of list || []) {
      if (!call || !call.id || !call.skill || notedSkills.has(call.id)) continue;
      notedSkills.add(call.id);
      trim(notedSkills);
      fresh.push(call);
    }
    if (fresh.length) emit({ skills: [...state.skills, ...fresh] });
  };

  /** T:15804 `answerAppState`'s bookkeeping half. The rows the PANE still has to
   *  answer, with how many polls each has been seen for: a request whose count
   *  has passed APP_STATE_NULL_POLLS is one the pane should answer with the
   *  explicit "no app" sentence rather than keep waiting (T:15726-15734). */
  const surfaceAppState = (list: AppStateRow[] | null | undefined, runId: string) => {
    const rows: AppStateRow[] = [];
    for (const req of list || []) {
      if (!req || !req.id || answeredStates.has(req.id)) continue;
      const seen = (nullStatePolls.get(req.id) || 0) + 1;
      nullStatePolls.set(req.id, seen);
      trim(nullStatePolls);
      // `runId` is the run that ASKED (T:16260) — see `answerAppState`.
      rows.push({ ...req, runId, pollsSeen: seen, waitedOut: seen > APP_STATE_NULL_POLLS });
    }
    // Replayed every poll, so this is a straight replace rather than a merge.
    //
    // AND RE-EMITTED EVEN WHEN THE ROWS LOOK IDENTICAL, deliberately: review
    // asked for a shallow-equality skip here, and it would hang a blocked tool
    // call. `pollsSeen` advances on every tick and `useAppStateResponder` keys
    // its answer loop on it (useAppStateResponder.ts:95-112) precisely because
    // T calls `answerAppState` from the poll itself and so retries every tick
    // (T:15758-15869); without a fresh row per poll the count never passes
    // APP_STATE_NULL_POLLS and the explicit "no app" answer is unreachable
    // (T:15726-15734). The rows ARE new information every 400 ms.
    if (rows.length || state.appState.length) emit({ appState: rows });
  };

  // ---- permissions (T:14750-14775) ---------------------------------------

  /**
   * Reconcile the poll's request list with what is on screen. Idempotent — poll
   * replays the whole list every 400 ms.
   *
   * Placement is the whole of it, and it is why this runs AFTER the segment
   * render: an OPEN card is the thing the run is blocked on, so the open set is
   * the LAST thing before the status line, whatever else got mounted after them
   * (`pinOpenCards`, T:14680). A RESOLVED card belongs where it was answered, so
   * it is parked once into the live turn at its current tail (`parkResolvedCard`,
   * T:14728) — and never dragged to the tail again.
   */
  const syncPermissions = (
    list: PermissionRow[] | null | undefined,
    runId: string,
    liveMode: PermissionMode | undefined,
    publish = true,
  ): boolean => {
    // `poll.mode` is agent.py's `_live_mode` — the authoritative read of the mode
    // the run is in, so it outranks whatever the start seeded (T:16325).
    setPermissionMode(liveMode);
    let changed = false;
    let notesChanged = false;
    for (const p of list || []) {
      if (!p || !p.id) continue;
      // A call Ask when risky ran on its own is a note on its chip, never a card.
      if (p.auto) {
        if (p.tool_use_id && autoNotes.get(p.tool_use_id) !== p.auto) {
          autoNotes.set(p.tool_use_id, p.auto);
          notesChanged = true;
        }
        continue;
      }
      const prev = permCards.get(p.id);
      // A CARD IS NEVER UN-RESOLVED. `resolveLocally` writes the verdict the
      // decide POST came back with, and the poll that started before it landed
      // still reports the request as open — T's `resolve` is called only when
      // `p.decision` is set and is idempotent, so a stale replay cannot take a
      // verdict back off a card (T:14766-14772).
      if (prev && prev.decision && !p.decision) continue;
      const next: PermissionRow = {
        ...p,
        // The CLI's own id for the asking call, in this file's camelCase — what
        // files a resolved card back against the exact tool chip it answered
        // instead of the newest chip that happens to share its tool name
        // (`Transcript.parkPlan`, feedback #18). Stamped once; agent.py never
        // rewrites the tool_use_id of a request already on disk.
        ...(p.tool_use_id || prev?.toolUseId
          ? { toolUseId: p.tool_use_id || (prev?.toolUseId as string) }
          : {}),
        // The run the card BELONGS to, stamped from the loop that delivered it
        // (T:16325 hands `run_id` to `buildPermCard`) and never re-stamped: a
        // respawn's new run did not ask this question.
        runId: prev?.runId ?? runId,
        liveMode: liveMode || prev?.liveMode,
        placement: p.decision ? "parked" : "open",
        // Filed once, from whichever of the click or the poll settles it first.
        parkedIn: p.decision ? (prev?.parkedIn ?? activeTurnKey) : null,
        // A failed decide's reason survives the replay: the card is still open,
        // the subprocess is still blocked, and the reader has to be able to read
        // why their click did not land (T:14113). Gone once it resolves.
        ...(p.decision ? {} : prev?.sendError ? { sendError: prev.sendError } : {}),
      };
      if (!prev) {
        permCards.set(p.id, next);
        trimPermCards(permCards);
        changed = true;
      } else if (!sameCard(prev, next)) {
        permCards.set(p.id, next);
        changed = true;
      }
      // else: KEEP `prev`. Nothing the card draws has moved, and replacing the
      // row would re-emit the whole list for a replay of the same request.
    }
    if (notesChanged) emit({ autoApproved: Object.fromEntries(autoNotes) });
    if (changed && publish) publishPermissions();
    return changed;
  };

  /** Whether two readings of one request say the same thing TO THE CARD. `input`
   *  is deliberately not compared: it is uncapped — a Write's whole file body, a
   *  Bash heredoc — and stringifying every row on every 400 ms poll to answer a
   *  question none of these fields depend on is exactly what inventory §M bans
   *  from the chip update key (T:15545-15554). agent.py never rewrites the input
   *  of a request already on disk. */
  const sameCard = (a: PermissionRow, b: PermissionRow): boolean =>
    a.decision === b.decision &&
    a.scope === b.scope &&
    a.mode === b.mode &&
    a.liveMode === b.liveMode &&
    a.placement === b.placement &&
    a.parkedIn === b.parkedIn &&
    a.sendError === b.sendError &&
    a.runId === b.runId &&
    // WHY a deny nobody clicked: a stop's "cancelled" reads differently on the
    // card from a timeout or the reader's own Deny.
    (a.reason || "") === (b.reason || "") &&
    // The queue's own latch (types.ts `held`). A card restored by a reload is
    // UNANSWERED until this arrives, so the poll that brings it has to republish
    // even though every other field reads exactly the same.
    a.held === b.held &&
    // The model's read lands a poll or two AFTER the card opens (agent.py writes
    // the sidecar from a thread), so a late assessment has to republish the row.
    a.severity === b.severity &&
    a.risk_summary === b.risk_summary &&
    a.risk_state === b.risk_state &&
    a.ask_reason === b.ask_reason &&
    JSON.stringify(a.answers ?? {}) === JSON.stringify(b.answers ?? {});

  const permissionRows = (): PermissionRow[] => {
    const rows: PermissionRow[] = [];
    for (const row of permCards.values()) rows.push(row);
    // Open cards pinned LAST, in request order, as one contiguous block: the run
    // is blocked on them (T:14680 pinOpenCards).
    rows.sort((a, b) => Number(a.placement === "open") - Number(b.placement === "open"));
    return rows;
  };
  const publishPermissions = () => {
    const rows = permissionRows();
    emit({ permissions: rows });
    rememberCards(rows);
    paintCardWait();
  };
  /** THE CACHE FOLLOWS THE CARDS. A Peek opened on a tile that has been
   *  polling for a minute must open on the card the tile shows NOW, not the one
   *  the tile's history fetch saw at boot — so every published change writes
   *  the rows (with the run they belong to) back over the cached answer. */
  const rememberCards = (rows: PermissionRow[]) => {
    const cache = deps.historyCache;
    if (!cache) return;
    // Under the id the conversation was RESTORED with, not `state.sessionId`:
    // the first poll can re-point that to the id the CLI minted
    // (`--fork-session`, `noteSessionId`), while the wall's tile and the Peek
    // opened on it both still name the task's original session. Mirrored under
    // the live id as well when the two differ, so either spelling opens warm.
    const runId = activeRun || rows.find((r) => r.runId)?.runId || "";
    for (const sid of new Set([restoredSid, state.sessionId])) {
      if (!sid) continue;
      const had = cache.get(FILE || "", sid);
      if (!had) continue;
      cache.set(FILE || "", sid, { ...had, live_run: runId || had.live_run || "", permissions: rows });
    }
  };
  /** The session id `openSession` last restored — the cache key `rememberCards`
   *  writes back under (see there). */
  let restoredSid = "";

  /** The reason `sendError` is cleared HERE and not by the card: the row is the
   *  controller's, and a retry has to disable the buttons again — which the card
   *  reads off the absence of this string (PermCard's `busy`). */
  const clearSendError = (id: string) => {
    const prev = permCards.get(id);
    if (!prev || !prev.sendError) return;
    const next = { ...prev };
    delete next.sendError;
    permCards.set(id, next);
    publishPermissions();
  };

  const failSend = (id: string, message: string) => {
    const prev = permCards.get(id);
    if (!prev) return;
    permCards.set(id, { ...prev, sendError: "Could not send that: " + message });
    publishPermissions();
  };

  /** Every still-open card of `runId`, settled as agent.py's Stop settles it:
   *  a deny nobody clicked, reason "cancelled" (`unansweredCardText`'s
   *  "◦ Stopped before you …"). A held answer is left alone — it carries a
   *  decision already, and the queue owns its delivery. */
  const cancelOpenCards = (runId: string) => {
    let changed = false;
    for (const [id, prev] of permCards) {
      if (prev.decision || prev.held || prev.queuedAhead !== undefined) continue;
      if ((prev.runId || "") !== runId) continue;
      const next: PermissionRow = {
        ...prev,
        decision: "deny",
        reason: "cancelled",
        placement: "parked",
        parkedIn: prev.parkedIn ?? activeTurnKey,
      };
      delete next.sendError;
      permCards.set(id, next);
      changed = true;
    }
    if (changed) publishPermissions();
  };

  const resolveLocally = (
    id: string,
    decision: LandedDecision | string,
    scope: "" | DecisionScope,
    mode: "" | SwitchableMode,
    answers: Record<string, string>,
    /** The project queue HELD this answer: the holder's task id, or "" when the
     *  server could not name it. Undefined on the ordinary road — the card then
     *  reads exactly as it always has (PermissionRow.queuedAhead). */
    queuedAhead?: string,
    /** Why a deny nobody clicked: the reason agent.py latched with it. */
    reason?: string,
  ) => {
    const prev = permCards.get(id);
    if (!prev) return;
    permCards.set(id, {
      ...prev,
      decision: decision as PermissionRow["decision"],
      scope,
      mode,
      answers,
      placement: "parked",
      parkedIn: prev.parkedIn ?? activeTurnKey,
      // LATCHED THE SAME WAY a delivered decision is, which is the whole claim:
      // the reader decided, and the card stops taking clicks. Only the sentence
      // differs, because only the delivery is still ahead.
      ...(queuedAhead === undefined ? {} : { queuedAhead }),
      ...(reason ? { reason } : {}),
    });
    publishPermissions();
  };

  // ---- working line (T:14774-14926 — the VERBS are the UI's) -------------

  let workingStartedAt = 0;
  /** The server stamp `workingStartedAt` last followed (see `advanceTurnClock`). */
  let turnStamp = 0;
  /** WHEN THIS TURN STARTED, kept across a reload (owner E2E R1, F10): the
   *  working line's "(10s)" restarted from 0 on F5 because the start was a
   *  controller-local `now()`. THE SOURCE OF TRUTH IS THE SERVER: the poll's
   *  `turn_started_at` (stamped when the turn's first message was written)
   *  replaces this clock whenever it is earlier, so a reload, another tab or
   *  a reopened task pane all keep counting from the real start.
   *  sessionStorage is the fallback for an older server that sends none: the
   *  frame that starts a turn stamps the run, a re-attaching frame reads it
   *  back (same tab only). Cleared when the loop ends so an idle-time send
   *  into the same host does not inherit the last turn's clock. */
  const turnStartKey = (runId: string) => `fused-render:claude-turn-start:${runId}`;
  const turnStartedAt = (runId: string): number => {
    try {
      const saved = Number(sessionStorage.getItem(turnStartKey(runId)) || 0);
      if (saved > 0 && saved <= now()) return saved;
      const at = now();
      sessionStorage.setItem(turnStartKey(runId), String(at));
      return at;
    } catch {
      return now();
    }
  };
  const forgetTurnStart = (runId: string) => {
    try {
      sessionStorage.removeItem(turnStartKey(runId));
    } catch {
      /* storage refused; nothing to forget */
    }
  };

  /**
   * THE STATUS LINE WHILE A CARD WATCH HOLDS AN OPEN CARD: "Waiting for your
   * approval", because after the reply ended that card is the only thing the
   * run is blocked on. External (no Stop): there is no turn here to stop — the
   * reply already ended, `activeRun` is null and `stopRun` would do nothing.
   * Cleared again the moment no watched card is open (a click parks it through
   * `resolveLocally` → `publishPermissions`, which calls this). A live poll
   * loop owns the line outright, so this stands aside while `activeRun` is set.
   */
  function paintCardWait(): void {
    if (disposed || activeRun) {
      cardLineUp = false;
      return;
    }
    let open = false;
    if (cardWatches.size) {
      for (const row of permCards.values()) {
        if (row.runId && cardWatches.has(row.runId) && !row.decision) {
          open = true;
          break;
        }
      }
    }
    if (open) {
      // Already ours and still on screen: nothing to do. Ours but replaced by
      // some other writer meanwhile: paint it again rather than go quiet for
      // the rest of the watch (review, 2026-10-18).
      if (cardLineUp && state.working?.cardWait) return;
      if (!cardLineUp) workingStartedAt = now();
      cardLineUp = true;
      emit({
        working: {
          phase: "awaiting",
          activity: null,
          retry: null,
          tokens: 0,
          startedAt: workingStartedAt,
          external: true,
          cardWait: true,
        },
      });
      return;
    }
    if (!cardLineUp) return;
    cardLineUp = false;
    if (state.working?.cardWait) emit({ working: null });
  }

  /**
   * THE CARD WATCH: the reply ended (`done`) but `tasks_pending` says the host
   * still runs a backgrounded task, and that task can raise a permission card
   * long after any poll loop has gone. Nothing else would see it — the standing
   * watch needs an open turn, and `shownRuns` keeps it off this run anyway — so
   * the card never reached the chat and the task sat blocked.
   *
   * Fire-and-forget; one per run (`cardWatches`). Every `CARD_WATCH_MS` it asks
   * `cards` and lands the answer through `syncPermissions`, so an open card
   * renders in the tail pin and the reader answers it with the usual
   * `decidePermission` (the card carries `runId`). It stops when the controller
   * is disposed, the reader leaves (`logGen`) or the conversation is replaced
   * (`transcriptGen`), a new loop adopts a turn (`activeRun` — the woken
   * turn's own loop takes over), or the host has nothing left (`!alive` /
   * `!tasks_pending`, which also retires the run's task records the `done`
   * branch kept). A failed call is "not yet", up to `CARD_WATCH_FAILURES` in a
   * row.
   */
  async function cardWatch(runId: string, gen: number, tGen: number): Promise<void> {
    if (!runId || cardWatches.has(runId)) return;
    const mine = () => !disposed && logGen === gen && state.transcriptGen === tGen && !activeRun;
    // `sending` too, on every tick but the admission: a follow-up in flight is
    // about to start a loop of its own, and that loop's `done` restarts the
    // watch if work is still pending. Not at admission, because the reload
    // road (`resumeAttach`) starts the watch while it still holds the gate.
    const ours = () => mine() && !sending;
    if (!mine()) return;
    cardWatches.add(runId);
    let failures = 0;
    try {
      for (;;) {
        await sleep(CARD_WATCH_MS);
        if (!ours()) return;
        let res: CardsResponse | { error: string };
        try {
          res = (await run("cards", { run_id: runId }, { ...(life ? { signal: life.signal } : {}) })) as
            | CardsResponse
            | { error: string };
        } catch {
          if (++failures >= CARD_WATCH_FAILURES) return;
          continue;
        }
        if (!ours()) return;
        const error = (res as { error?: string } | null)?.error;
        if (!res || error) {
          // The run dir is gone: nothing is left to ask about.
          if (isUnknownRun(error)) {
            endRunTasks(runId);
            return;
          }
          if (++failures >= CARD_WATCH_FAILURES) return;
          continue;
        }
        failures = 0;
        const cards = res as CardsResponse;
        syncPermissions(cards.permissions, runId, cards.mode || undefined);
        paintCardWait();
        if (!cards.alive || !cards.tasks_pending) {
          endRunTasks(runId);
          return;
        }
      }
    } finally {
      cardWatches.delete(runId);
      paintCardWait();
    }
  }

  const setStats = (
    tokens: number,
    phase: Phase,
    retry: RetryInfo | null,
    activity: Activity | null,
    external = false,
  ) => {
    const working: Working = {
      phase,
      activity,
      retry,
      tokens,
      startedAt: workingStartedAt,
      ...(external ? { external: true } : {}),
    };
    emit({ working });
  };

  // ---- the poll loop (T:16204-16428) -------------------------------------

  /**
   * After a `send` 504 (see `SEND_TIMEOUT_PROBES`): the run id of the host
   * still live for `sessionId`, or `""` when none answers within the probes.
   * `want`, when given, must be the id that answers — a follow-up only counts
   * as delivered into the run it was sent to. No session means nothing to ask
   * about, and `""` at once: this page's own loop still running is no evidence
   * the message ARRIVED, so callers treat that case as not sent.
   */
  async function liveAfterSendTimeout(sessionId: string, want?: string): Promise<string> {
    if (!sessionId) return "";
    for (let i = 0; i < SEND_TIMEOUT_PROBES; i++) {
      if (i) await sleep(SEND_TIMEOUT_PROBE_MS);
      if (disposed) return "";
      try {
        const res = (await run("live_host", { file: FILE || "", session_id: sessionId })) as RunIdResponse;
        const id = res && res.run_id ? String(res.run_id) : "";
        if (id && (!want || id === want)) return id;
      } catch {
        // A probe that cannot reach the server is one more "not yet".
      }
    }
    return "";
  }

  /**
   * After a `start` 504 of type `"Timeout"` (Bugbot, PR #1409): the handler
   * RAN and may still spawn its host, so handing the words back for a resend
   * would start a SECOND host (or be refused as folder-busy). Same posture as
   * `liveAfterSendTimeout`, but asked through `live_run`, because a fresh chat
   * has no session id yet — and even a resume's start may mint a NEW one the
   * page never received. With no session, the probe asks for the file as a
   * whole and takes the newest live run there; the folder gate makes that
   * this start's run in practice. A run this frame already streamed is never
   * it. `""` after the probes: nothing live, the Timeout stands.
   */
  async function liveAfterStartTimeout(sessionId: string): Promise<string> {
    for (let i = 0; i < SEND_TIMEOUT_PROBES; i++) {
      if (i) await sleep(SEND_TIMEOUT_PROBE_MS);
      if (disposed) return "";
      try {
        const res = (await run("live_run", { file: FILE || "", session_id: sessionId || "" })) as RunIdResponse;
        const id = res && res.run_id ? String(res.run_id) : "";
        if (id && !shownRuns.has(id)) return id;
      } catch {
        // A probe that cannot reach the server is one more "not yet".
      }
    }
    return "";
  }

  /**
   * BACK ON THE RUN THE NETWORK DROPPED (D1715). The poll loop gave up on
   * `runId` with a network card up, and the run may well be running still:
   * ask for it again on a backoff and, the moment it answers, stream it again
   * (`pollLoop`) — the reply's first bubble takes the card down. Stops when
   * anything else moves: the card changed or went (a send, a Retry), another
   * run is on screen or attaching, the reader left. A run the server no longer knows is
   * gone for real: the card stays, true at the tail.
   */
  async function reattachAfter(runId: string, gen: number, card: Trouble | null): Promise<void> {
    // A send or a Retry changes the card (`dismissWarnings`); an attach in
    // flight claims the run.
    const moved = () =>
      disposed || logGen !== gen || !!activeRun || claimingRuns.has(runId) || state.trouble !== card;
    for (let lap = 0; lap < REATTACH_LAPS; lap++) {
      await sleep(Math.min(REATTACH_MAX_MS, POLL_MS * 2 ** Math.min(lap, 10)));
      if (moved()) return;
      let probe: PollResponse | { error?: string };
      try {
        probe = (await run("poll", { run_id: runId, file: FILE || "", native: "1", queue: queueEnabled() ? "1" : "0" })) as
          | PollResponse
          | { error?: string };
      } catch {
        continue;
      }
      if (moved()) return;
      if (isUnknownRun(probe.error)) return;
      await pollLoop(runId, gen);
      return;
    }
  }

  async function pollLoop(
    runId: string,
    gen: number,
    opts: { ownTurn?: boolean; prompt?: string } = {},
  ): Promise<void> {
    const seat = ++loopSeq;
    // This run is now the one the stop button aims at. Set here, the one place a
    // run is ever in flight, which covers a re-attached run for free.
    activeRun = runId;
    // And it is a run this page has SHOWN — the schedule poller must never
    // re-attach to it once it ends (Bugbot PR #1075).
    if (runId) shownRuns.add(runId);
    activeSeat = seat;
    // WHICH TRANSCRIPT THIS LOOP IS WRITING INTO, for the `ownRunEndedAt` stamp
    // in the `finally`. `logGen` alone cannot answer it: `openSession` replaces
    // the visible conversation WITHOUT bumping the generation (it holds the
    // `sending` gate instead), so this counter is the only thing that moves.
    const tGen = state.transcriptGen;
    workingStartedAt = turnStartedAt(runId);
    turnStamp = 0;
    /** `out.jsonl`'s length at this loop's last poll — see `streamedEnd`. */
    let outSize = 0;
    /** The server's own inbox report reached this loop — see `reconcileQueued`.
     *  An agent that sends none cannot say a line is gone, so its loop's end
     *  does. */
    let sawInbox = false;
    setRunningUi(true);
    setStats(0, "thinking", null, null);
    noteChatActivity();
    // …AND THE SERVER HEARS IT TOO (see `noteTurnRunning`). Here rather than
    // inside `noteChatActivity`, which fires at BOTH turn boundaries: this one
    // means "a turn is open", and saying it again in the `finally` would mark a
    // row running for fifteen seconds after it finished.
    noteTurnRunning(state.sessionId ?? "", seat, opts.prompt);

    /**
     * ONE BUBBLE PER REPLY IN THE PAYLOAD, keyed by SLOT.
     *
     * A poll payload used to be one reply, and this was a single `bubble` plus
     * a `segBase`/`textBase` pair frozen when `followupSeq` moved (D687). The
     * freeze is a GUESS at the seam — "the lengths as of the poll before the
     * send" — and it is wrong by however much of the first reply streamed
     * after the send, because agent.py blanks `text`/`segments` for the whole
     * `pending_echo` window and then hands back the FIRST reply complete on
     * the poll where the echo lands. So the first reply's remainder rendered
     * under the follow-up's own bubble, and the follow-up's real answer sliced
     * to nothing behind it: "the remaining response is cut off and it looks
     * stuck on the queued message" (QA feedback #9), while a reload looked
     * right because `_history` splits on the same echo rows with the whole
     * file to do it with.
     *
     * The seam is now REPORTED, not guessed — `poll.turn_breaks`
     * (`_absorbed_turn_breaks`) — so a payload with N seams is N+1 replies and
     * each gets its own bubble, in payload order, which is the order the
     * follow-up bubbles between them already sit in (`sendFollowUp` appends at
     * the tail). That is the reloaded transcript, live.
     *
     * The SLOT, rather than the payload index, is what survives the cursor
     * moving: `_read_current_turn` advances past a seam once a `result` closed
     * the reply before it, and from that poll on the payload is only the newer
     * reply with no seam in it at all. `chunkOffset` absorbs that (see the
     * shrink test in the loop), so slot 0 stays slot 0's bubble for life.
     */
    interface Chunk {
      /** The transcript row, or null before this reply produced anything. */
      key: string | null;
      /** The container number for `cardKey`, allocated once (see below). */
      seq: number;
      segMode: boolean;
      tailText: string | null;
      /** The legacy flat text as of the last poll that carried any — kept
       *  apart from the segment tail so a `done` poll with an empty body
       *  cannot wipe the bubble it already filled. */
      flatText: string;
      /** THE LAST VIEW THIS SLOT PRODUCED, handed back to `pollBody` so a tool
       *  row whose status/output/images have not moved keeps its `seg` OBJECT
       *  and `ToolChip`'s `memo` hits (T:15549-15554). Per slot, because the
       *  carry-over is keyed by `cardKey`, which is per container. */
      view: SegmentView | null;
      /** When a seam closed this reply off, epoch seconds; null while it is the growing span. */
      endedAt: number | null;
    }
    const chunks = new Map<number, Chunk>();
    const chunkAt = (slot: number): Chunk => {
      let c = chunks.get(slot);
      if (!c) {
        c = { key: null, seq: 0, segMode: false, tailText: null, flatText: "", view: null, endedAt: null };
        chunks.set(slot, c);
      }
      return c;
    };
    /** How many seams the CURSOR has already carried out of the payload. */
    let chunkOffset = 0;
    /** The previous poll's payload sizes and seam count, for the shrink test. */
    let prevSegLen = 0;
    let prevTextLen = 0;
    let prevBreaks = 0;
    /** The previous non-blank poll's whole window text, for the continuity
     *  test: a window only ever GROWS, so a payload that does not start with
     *  the last one is a window that moved. */
    let prevFullText = "";
    /** The previous non-blank poll's window start (`poll.window`), when the
     *  agent reports one: the cursor itself, and the one read that needs no
     *  inference. */
    let prevWindow: number | null = null;
    let seenFollowupSeq = followupSeq;
    /**
     * HOW MANY SEAMS ARE STILL OWED — a COUNT, not a flag (Bugbot PR #1061).
     *
     * One per follow-up that landed and whose reply this loop has not yet seen
     * the cursor step over. Only while it is above zero can a shrink be read as
     * the cursor stepping over a seam.
     *
     * It was a boolean, and a boolean is wrong for two follow-ups absorbed into
     * ONE run: the first cursor step disarmed it, so the SECOND step — which
     * commonly arrives with no `turn_breaks` at all, the newer reply alone in
     * the window — was read as an ordinary payload and rendered into the
     * PREVIOUS slot, overwriting the reply before it. Counted, the test stays
     * armed until every landed follow-up has been placed.
     *
     * Incremented by the DELTA, not by one: `followupSeq` can move by more than
     * a step between two polls (two sends inside one 400 ms lap), and each of
     * those owes a seam.
     */
    let pendingSeams = 0;
    /** The already-landed prefix of this run's window — see `landedWindow`. */
    let baseSeg = 0;
    let baseText = "";
    if (landedWindow && landedWindow.runId === runId) {
      baseSeg = landedWindow.segments;
      baseText = landedWindow.text;
    }
    // CONSUMED EITHER WAY: one settled reply, one loop that may skip it. A base
    // left standing past the loop that could use it would hide the opening of
    // some later turn instead.
    landedWindow = null;
    /**
     * A LOOP STARTED BY A SEND OWNS ONLY THE TURN IT SENT.
     *
     * `landedWindow` covers the case where THIS controller watched the previous
     * reply land. It cannot cover the reload road: a page that restored its
     * transcript from `_history` and then sent into the still-open host has
     * every earlier turn on screen and no memory of any payload at all. The
     * window it gets back opens on the previous reply just the same.
     *
     * So the FIRST payload's own seams answer it: a span the payload has
     * already closed off (`turn_breaks`) is a reply that ended BEFORE this send
     * — this loop was started by the send, so nothing it owns can have finished
     * yet — and the last of those seams is exactly where this turn begins. It
     * is adopted as the base, and everything below runs unchanged from there.
     *
     * Never set for an ADOPTED run (`resumeRun`, `adoptLiveRun`): there the
     * earlier spans are a cold read of turns this page has not rendered, and
     * skipping them would drop them.
     */
    let adoptFirstSeam = !!opts.ownTurn;
    let tick = 0;
    /** Consecutive transient poll failures (see `POLL_NETWORK_RETRIES`). */
    let transient = 0;
    /** The reply ended with a background task still running — start the card
     *  watch once this loop has fully let go (end of `finally`). */
    let watchCards = false;
    /** The network let go mid-run — see `reattachAfter`. */
    let reattach = false;

    try {
      for (;;) {
        let data: PollResponse | { error: string; done: true };
        try {
          data = (await run(
            "poll",
            { run_id: runId, file: FILE || "", native: "1", queue: queueEnabled() ? "1" : "0" },
            // The controller's own lifetime: `dispose` aborts, so an unmounted
            // chat's last poll does not run to completion on its own.
            { ...(life ? { signal: life.signal } : {}) },
          )) as PollResponse | { error: string; done: true };
        } catch (err) {
          // A 504 or a fetch that never left the machine says nothing about
          // the RUN — ride it out for a bounded number of laps, keeping the
          // bubble, before the outer catch draws the card. A disposed or
          // superseded loop neither retries NOR reports: its abort is not a
          // failure, and a card would land in whatever transcript replaced it.
          if (disposed || logGen !== gen) break;
          if (++transient > transientPollBudget(err)) throw err;
          await sleep(POLL_MS);
          // `dispose` during the wait (it aborts `life`, which this sleep does
          // not take): leave quietly, exactly like the reader-left check below.
          if (disposed || logGen !== gen || life?.signal.aborted) break;
          continue;
        }
        transient = 0;
        // The reader left; the run continues without this page.
        if (logGen !== gen || disposed) break;

        // agent.py's narrow early-exit: an unknown run, or one for another
        // target (agent.py:3802/3824). Not a steady-state body at all — but it
        // IS the end of the run, and T reaches the same error through `done` →
        // `runEnding` (T:16326-16374). So it takes that road too: a stop pressed
        // against a run that then reports unknown still gets its "Stopped."
        // note, and the working line still goes.
        if (isUnknownRun((data as { error?: string }).error)) {
          const message = String((data as { error?: string }).error);
          if (loopSeq === seat) clearRunParam();
          emit({ working: null });
          endRunTasks(runId);
          deps.onRunEnded?.();
          deps.onArtifactsTick?.();
          const gone = runEnding({ error: message }, stoppedSeat === seat);
          if (!gone.keepText) for (const c of chunks.values()) if (c.key) dropTurn(c.key);
          if (gone.error) reportTrouble(troubleOf("unknown-run", gone.error));
          if (loopSeq === seat && gone.note) addNote(gone.note, "⏹");
          break;
        }

        const poll = data as PollResponse;
        if (poll.session_id) noteSessionId(String(poll.session_id), seat, opts.prompt);
        if (loopSeq === seat) noteBackend(poll.backend);
        if (tick++ % ARTIFACTS_EVERY_TICKS === 0) deps.onArtifactsTick?.();

        // The server's stamp of when this turn began wins on re-attach, and a
        // new stamp on the same run is a new turn: the clock restarts at it.
        // 0 means the server does not know (keep our own clock).
        const clock = advanceTurnClock(
          { startedAt: workingStartedAt, stamp: turnStamp },
          Number(poll.turn_started_at || 0) * 1000,
          now(),
        );
        workingStartedAt = clock.startedAt;
        turnStamp = clock.stamp;
        if (typeof poll.out_size === "number") outSize = poll.out_size;

        // usage arrives only at message end; estimate from streamed text meanwhile
        const tokens = Math.max(poll.tokens || 0, Math.round((poll.text || "").length / 4));
        setStats(tokens, poll.phase || "thinking", poll.retry ?? null, poll.activity ?? null);
        // THE CONTEXT METER MOVES MID-TURN, because the window does: every API
        // response inside this turn — one per tool round — re-sends the whole
        // conversation and reports what that cost, which is exactly what the
        // CLI's own statusline steps on. Set only when the poll HAS a reading:
        // a window with no API response in it says nothing, and blanking the
        // meter there would make it blink for the length of every long tool
        // call. Clearing belongs to history alone, which is the only reader
        // that knows WHICH conversation is on screen.
        if (poll.context) emit({ context: poll.context });
        // LATEST WORKTREE HINT WINS; a window with none says nothing.
        // Only the loop that still owns the page withdraws: a superseded loop's
        // late answer must not undo a hint a newer run has since landed.
        if (loopSeq === seat) withdrawWorktrees(poll.worktree_failed);
        if (poll.worktree_hint) landWorktreeHint(poll.worktree_hint);
        noteSkills(poll.skills);
        surfaceAppState(poll.app_state, runId);
        // THE LIVE HOST'S UNDRAINED FOLLOW-UPS, republished verbatim — see
        // `publishInbox`. An older agent.py sends none, which reads as an empty
        // inbox, which is what it was before this field existed.
        if (Array.isArray(poll.inbox)) {
          sawInbox = true;
          landInbox(poll.inbox);
        } else publishInbox([]);
        noteTaken(poll.inbox_taken);
        // THE RUN'S BACKGROUND TASKS (SPEC T-5) — sticky per run, see `publishTasks`.
        // …BUT NOT OVER A JOB ANOTHER HOST STILL HOLDS (Akshil, 2026-10-19):
        // a follow-up can open a turn on a NEWER host of this session (the
        // chat reopened on its folder) while the older one runs a dev server
        // on. This run's empty list says nothing about that job, so the rows
        // stay, owned by their host (Stop/Output still reach it), and that
        // host stays watched through this turn, so its end still lands (and
        // its ended row leaves the strip, CodeRabbit).
        {
          const rows = Array.isArray(poll.tasks) ? poll.tasks : [];
          const owner = state.tasksRunId;
          if (!rows.length && owner && owner !== runId && stillShown(state.tasks)) {
            ensureHostWatch();
          } else if (rows.length || owner !== runId) publishTasks(rows, runId);
        }
        // THE SLASH-COMMAND LIST MAY HAVE MOVED (SPEC C-2) — the host re-reads it.
        if (poll.commands_changed) deps.onCommandsChanged?.();

        const segs = Array.isArray(poll.segments) ? poll.segments : [];
        const fullText = poll.text || "";
        const reported = Array.isArray(poll.turn_breaks) ? poll.turn_breaks : [];

        // A FOLLOW-UP LANDED. All this arms is the shrink test below: the seam
        // itself comes from the payload, so nothing about the transcript moves
        // until the payload says where it is (T:16269 froze the bases here and
        // guessed instead — see `Chunk`).
        if (followupSeq !== seenFollowupSeq) {
          pendingSeams += followupSeq - seenFollowupSeq;
          seenFollowupSeq = followupSeq;
        }

        // THE CURSOR STEPPED OVER THE SEAM. `_read_current_turn` advances past
        // an absorbed echo the moment a `result` closed the reply before it, so
        // the poll after that one carries ONLY the newer reply, with no
        // `turn_breaks` entry left to place it — and slot 0 would be the older
        // reply's bubble, overwritten with the answer to the follow-up.
        //
        // A payload only ever GROWS inside one window (that is the whole point
        // of the cursor rule), so a shrink is the window having moved. Read off
        // `segments` where there are any: `text` can shorten for an unrelated
        // reason on a delta-less run, where it falls back to the `result` row
        // (the LAST assistant message only) — see `_segments_from_rows`. And
        // only while a follow-up is outstanding, so no ordinary turn boundary
        // can be mistaken for one.
        // A BLANK PAYLOAD IS NOT A SHRINK. `pending_echo` makes agent.py return
        // `text: ""` / `segments: []` for the whole window between the send and
        // the echo, which is by far the commonest "smaller than last time" and
        // means the exact opposite of a cursor step: nothing has moved yet.
        const anyBody = segs.length > 0 || fullText.length > 0;
        if (pendingSeams > 0 && anyBody) {
          // A SEAM THE PAYLOAD LOST is the cursor having carried it out of the
          // window, and it is the reliable read: a window's seam count only
          // ever drops that way. It is also the only read the flat legacy text
          // path has, where the newer reply can be LONGER than the pair it
          // replaced and no length test can see the step.
          //
          // The shrink is the fallback, for a step this loop never saw the seam
          // for at all (the echo and the `result` both landed between two
          // polls, so the seam was never in a payload it read). Measured on
          // `segments` where there are any: `text` can shorten for an
          // unrelated reason on a delta-less run, where it falls back to the
          // `result` row — the LAST assistant message only.
          const lost = prevBreaks - reported.length;
          const shrank = prevSegLen
            ? segs.length < prevSegLen
            : !poll.done && fullText.length < prevTextLen;
          // THE CONTINUITY READ (owner E2E R1, F6): two short single-segment
          // replies leave the seam count AND the segment count unchanged
          // across a step the loop never saw the seam for — reply 1 `[A]`,
          // then reply 2 `[B]`, one segment each — so neither test above
          // fires, slot 0 is re-used, and reply 1 is overwritten with reply 2
          // (which then sits ABOVE its own user bubble). A window only ever
          // grows in place, so a payload whose text does not continue the
          // last one is the window having moved, whatever its size. Same
          // trick `baseText` already relies on below. A false positive costs
          // an extra bubble; a miss costs a reply.
          const moved =
            prevFullText.length > 0 && fullText.length > 0 && !fullText.startsWith(prevFullText);
          // THE CURSOR ITSELF, when agent.py says where the window starts
          // (Bugbot #1099): a follow-up reply that merely EXTENDS the one
          // before it ("OK" → "OK, done") keeps the seam count, the segment
          // count AND the prefix, so none of the three reads above can see
          // the step. The offset moving is the step, no inference needed.
          const slid =
            typeof poll.window === "number" && prevWindow !== null && poll.window !== prevWindow;
          if (lost > 0 || shrank || moved || slid) {
            // A LOST seam count is how many steps happened, so it settles that
            // many of the outstanding ones; a bare shrink is one step, and the
            // rest stay owed. Never below zero: a shrink for an unrelated
            // reason must not lend the next follow-up a step it did not make.
            const stepped = lost > 0 ? lost : 1;
            chunkOffset += stepped;
            // A reply the cursor carried out of the payload is over, seam seen
            // or not: stamp it now so settle does not date it at the run's end.
            for (const [slot, c] of chunks) {
              if (slot < chunkOffset && c.key && c.endedAt === null) {
                c.endedAt = wallClock() / 1000;
                replaceTurn(c.key, { endedAt: c.endedAt });
              }
            }
            pendingSeams = Math.max(0, pendingSeams - stepped);
          }
          // A seam APPEARING is not the answer: it is handled by the loop below
          // for as long as it stays in the payload, and the cursor may still
          // step over it later. `pendingSeams` stays armed until it does.
        }
        if (anyBody) {
          prevSegLen = segs.length;
          prevTextLen = fullText.length;
          prevBreaks = reported.length;
          prevFullText = fullText;
          if (typeof poll.window === "number") prevWindow = poll.window;
        }

        // THE SPANS THIS LOOP DID NOT SEND, taken as the base — see
        // `adoptFirstSeam`. Once only, off the first payload that carries a
        // body: after that, a seam is this turn's own and belongs to a bubble.
        //
        // …EXCEPT THE SEAM THAT CLOSES THIS TURN ITSELF. A reply quick enough
        // to finish inside one poll lap ("say ok") first shows up in the `done`
        // payload, already sealed: its own seam sits at the very END of the
        // body. Taken as "a reply before this send", it made the whole reply
        // the base and the turn landed empty — the first reply of a new chat
        // missing until a reload. Only a seam with body after it can precede
        // this turn.
        if (adoptFirstSeam && anyBody) {
          adoptFirstSeam = false;
          const before = poll.done
            ? reported.filter((b) => b.segments < segs.length || b.text < fullText.length)
            : reported;
          const last = before[before.length - 1];
          if (last && (last.segments > baseSeg || last.text > baseText.length)) {
            baseSeg = last.segments;
            baseText = fullText.slice(0, last.text);
          }
        }

        // THE ALREADY-LANDED PREFIX RETIRES ITSELF the moment the window stops
        // OPENING on it, because that is the cursor having stepped over the
        // boundary: from that poll on the payload IS only this turn (see
        // `landedWindow`). Anchored on the prose rather than on a length,
        // because the newer reply is not reliably shorter than the pair it
        // replaced — [A, B-first-half] and [B-first-half, B-second-half] are
        // the same size and mean opposite things.
        //
        // A BLANK PAYLOAD IS NOT A STEP: the `pending_echo` window returns
        // `text: ""` for as long as the echo is outstanding and means the exact
        // opposite ("nothing has moved yet"), so the base has to survive it —
        // hence `anyBody`.
        if (
          baseText &&
          anyBody &&
          !(fullText.startsWith(baseText) && baseSeg <= segs.length)
        ) {
          baseSeg = 0;
          baseText = "";
        }
        const bodySegs = baseSeg ? segs.slice(baseSeg) : segs;
        const bodyText = baseText ? fullText.slice(baseText.length) : fullText;
        // Rebased onto the body, and a seam that falls AT the base is the
        // boundary the base already stands for — it names no reply of ours.
        const rebased = baseText
          ? reported
              .filter((b) => b.segments > baseSeg || b.text > baseText.length)
              .map((b) => ({
                segments: Math.max(0, b.segments - baseSeg),
                text: Math.max(0, b.text - baseText.length),
              }))
          : reported;
        const breaks = rebased;

        // One pass per reply the payload holds: N seams is N+1 replies, each
        // sliced to its own span and rendered into its own slot.
        for (let j = 0; j <= breaks.length; j++) {
          const from = j === 0 ? { segments: 0, text: 0 } : breaks[j - 1]!;
          const to = j < breaks.length ? breaks[j]! : null;
          const mySegs = to
            ? bodySegs.slice(from.segments, to.segments)
            : bodySegs.slice(from.segments);
          const myText = to ? bodyText.slice(from.text, to.text) : bodyText.slice(from.text);
          const slot = chunkOffset + j;
          const chunk = chunkAt(slot);
          // The container number is allocated only once there is something to
          // number, as T does inside `renderSegments` (T:15642) — a turn whose
          // first polls are empty used to burn one per tick.
          // `chunk.view` is the same slot's previous view: this is the 2.5×/s
          // path, and the one a streaming `Write` chip's uncapped `content` was
          // being re-serialised on every tick of.
          const body = pollBody(mySegs, myText, chunk.seq || cardSeq + 1, chunk.view);
          if (body.mode === "segments") chunk.view = body.view;
          // The flat body as of THIS poll, whatever mode it came in — T keeps
          // `fullText.slice(textBase)` per poll (T:16288). Read outside the
          // `mode === "text"` branch so a reply that flipped
          // text→segments→text (agent.py replaying without segments) still has
          // a body to restore.
          const pollFlat = body.mode === "text" ? body.text : chunk.flatText;
          if (body.mode === "empty") continue;
          if (!chunk.seq) chunk.seq = ++cardSeq;
          if (!chunk.key) {
            chunk.key = nextKey("a");
            pushTurn({
              role: "assistant",
              key: chunk.key,
              text: "",
              streaming: true,
              followup: slot,
            });
            // THE PLAN LIMIT IS OVER THE MOMENT THE RETRY'S REPLY OPENS — a
            // tool call is already the API answering — not at the end of a
            // turn that may run for minutes with the red card still above it.
            // Dated by the reply's OWN clock, never by receipt (`replyEventMs`).
            if (loopSeq === seat) replyLanded(replyEventMs(mySegs, poll.turn_started_at));
          }
          // A REPLY THE PAYLOAD HAS CLOSED OFF WITH A SEAM IS FINISHED, and
          // saying so here rather than only at `poll.done` is what keeps the
          // caret off an answer that ended minutes ago: only the LAST span is
          // still growing (the seam is the `result` that ended the one before
          // it), so every earlier one settles as soon as it is placed.
          const spanLive = j === breaks.length;
          // Stamped ONCE, by the first poll that sees the seam, so a later
          // settle never dates this reply at the follow-up's end.
          if (!spanLive && chunk.endedAt === null) chunk.endedAt = wallClock() / 1000;
          const sealed = chunk.endedAt === null ? {} : { endedAt: chunk.endedAt };
          if (body.mode === "segments") {
            if (!chunk.segMode) {
              // A first poll with text but no segments yet started this reply on
              // the legacy path — take it back BEFORE the segments render, or the
              // flat text stays behind them (T:16289).
              chunk.segMode = true;
            }
            chunk.tailText = body.view.tailText;
            replaceTurn(chunk.key, {
              segments: body.view.rows.map((r) => r.seg),
              text: chunk.tailText || "",
              streaming: spanLive,
              ...sealed,
            });
          } else {
            chunk.flatText = pollFlat;
            if (!poll.done) replaceTurn(chunk.key, { text: chunk.flatText, streaming: spanLive, ...sealed });
          }
          // THE NEWEST reply's bubble is where a resolved card parks — a card
          // answered now belongs in the turn now streaming, never in one the
          // payload has already closed off with a seam (T:16297-16301).
          if (j === breaks.length && chunk.segMode) activeTurnKey = chunk.key;
        }

        // AFTER the reply bubble is guaranteed to exist for anything this poll
        // carried, so an open card lands BELOW the prose it interrupts
        // (T:16305-16311).
        syncPermissions(poll.permissions, runId, poll.mode);
        // …AND THE ADOPTION IS NOW SETTLED. This is the first moment
        // `state.permissions` is the truth about the adopted run rather than
        // the empty list a restore starts with, so it is the earliest point a
        // renderer can paint the transcript and its open card in ONE frame.
        // Cleared unconditionally (not only on an adopted run): a poll loop
        // running at all means there is nothing left to wait for.
        setAdopting(false);

        if (poll.done) {
          // OWNERSHIP-GUARDED: a respawn kills this run and starts a NEW loop
          // while this one is still on its way back from the poll it already
          // sent — its own `done` must not clear the param the newer loop set,
          // or a reload cannot re-attach (T:16313-16318).
          if (loopSeq === seat) clearRunParam();
          emit({ working: null });
          // THE REPLY IS OVER, NOT NECESSARILY THE WORK: a backgrounded shell or
          // Monitor keeps running on the live host after it (the host stays
          // open while `tasks_pending`, and the model is woken when the task
          // notifies). Only the backend's own "nothing still running" fact
          // retires the live records.
          // OWNERSHIP-GUARDED like the param above (Bugbot 4307278686): a
          // superseded loop's late `done` must not retire the newer loop's
          // host watch and leave none.
          if (poll.tasks_pending) {
            watchHostTasks(runId);
            // …and that task can still ASK something, with no loop left to
            // see it (`cardWatch`). Same guard.
            if (loopSeq === seat) watchCards = true;
          } else endRunTasks(runId);
          deps.onRunEnded?.();
          // T does one final `pollArtifacts()` at the run's end (T:16347), and
          // controller-api promises "every 8th poll AND once at the run's end".
          deps.onArtifactsTick?.();

          const end = runEnding(poll, stoppedSeat === seat);
          // WHAT IS NOW ON SCREEN, for whatever loop the next send starts — the
          // RAW window sizes, which is the shape the next payload arrives in
          // (see `landedWindow`). Only where the text stays: a dropped bubble
          // is not a landed reply, and the next loop must be free to render
          // that window again. Ownership-guarded like every other write here.
          if (loopSeq === seat) {
            landedWindow = end.keepText
              ? { runId, segments: segs.length, text: fullText }
              : null;
          }
          // EVERY bubble this loop opened settles, not just the newest: a run
          // that absorbed a follow-up has two, and leaving the older one
          // `streaming: true` parks the caret on a reply that finished minutes
          // ago.
          const live = [...chunks.values()].filter((c) => !!c.key);
          // WHEN IT ENDED, off the wall clock, for the "Worked for" line: live
          // delta rows carry no clock, so a reply that settled here has nothing
          // else to be measured to (types.ts `AssistantTurn.endedAt`).
          const endedAt = wallClock() / 1000;
          if (!end.keepText) {
            for (const c of live) dropTurn(c.key as string);
          } else if (live.length) {
            for (const c of live) {
              if (c.segMode) {
                replaceTurn(c.key as string, { streaming: false, text: c.tailText || "", endedAt: c.endedAt ?? endedAt });
              } else {
                // The DONE poll's own text (T:16288/16360), so a poll that
                // legitimately shortened the body can shrink the bubble and the
                // typer's clamp fires (T:15075). An empty done poll is the one
                // case that must not wipe a bubble it already filled, so it
                // keeps what the last non-empty poll left.
                replaceTurn(c.key as string, { streaming: false, text: c.flatText, endedAt: c.endedAt ?? endedAt });
              }
            }
          } else if (poll.text || (poll.segments || []).length) {
            // A run whose text only ever arrived on the poll that ENDED it, so
            // nothing was ever streaming (T:16345-16354). Seams still apply:
            // the payload can be two replies even when none of it streamed.
            // The BASE-ADJUSTED body and its seams, not the raw payload: a
            // turn whose text only ever arrived on the poll that ended it can
            // still open on the reply already on screen (see `landedWindow`).
            const spans = breaks;
            const allSegs = bodySegs;
            const allText = bodyText;
            for (let j = 0; j <= spans.length; j++) {
              const from = j === 0 ? { segments: 0, text: 0 } : spans[j - 1]!;
              const to = j < spans.length ? spans[j]! : null;
              const view = pollBody(
                to ? allSegs.slice(from.segments, to.segments) : allSegs.slice(from.segments),
                to ? allText.slice(from.text, to.text) : allText.slice(from.text),
                ++cardSeq,
              );
              if (view.mode === "empty") continue;
              pushTurn({
                role: "assistant",
                key: nextKey("a"),
                text: view.mode === "segments" ? view.view.tailText || "" : view.text,
                ...(view.mode === "segments" ? { segments: view.view.rows.map((r) => r.seg) } : {}),
                followup: chunkOffset + j,
                endedAt,
              });
            }
          }
          // The comeback is gated on ownership like the stop note below: a
          // superseded loop's end must not print or schedule anything.
          if (end.error && limitHit(poll.quota) && loopSeq === seat) {
            if (!scheduleComeback(runId, end.error, poll.quota)) addError(end.error);
          } else if (end.error) addError(end.error);
          // A REPLY LANDED (text kept, a bubble on screen). `keepText` and not
          // "no note": a reply that finished before a stop landed is still a
          // reply, and an empty end is not one.
          else if (loopSeq === seat && end.keepText && live.length)
            replyLanded(replyEventMs(segs, poll.turn_started_at));
          // Same guard: a superseded loop's own "Stopped." must not land in the
          // log while the newer loop's turn is the one actually streaming.
          if (loopSeq === seat && end.note) addNote(end.note, "⏹");
          break;
        }
        await sleep(pollDelay(typeof document !== "undefined" && document.hidden));
      }
    } catch (err) {
      // Drop the partial bubble so a failed run never leaves a half-streamed
      // reply behind. The `run` param is deliberately NOT cleared: a poll that
      // died with the page being torn down should still re-attach next boot.
      //
      // A DISPOSED controller says nothing: the poll we aborted ourselves is
      // not a failure of the run, and there is nobody left to read a card.
      // A SUPERSEDED loop (the reader left: `logGen` moved) is the same: its
      // bubbles and its card belong to a transcript that is no longer on screen.
      if (!disposed && logGen === gen) {
        for (const c of chunks.values()) if (c.key) dropTurn(c.key);
        reportTrouble(troubleFromError(err, curBackend()));
        // A NETWORK THAT LET GO IS NOT A RUN THAT ENDED (D1715): the run is
        // still going server-side, and nothing else re-attaches to it (it is
        // in `shownRuns`). The next loop skips what this one had already
        // counted as landed, and its first bubble takes the card down.
        if (transientPollBudget(err) > 0 && runId && loopSeq === seat) {
          if (baseSeg || baseText) landedWindow = { runId, segments: baseSeg, text: baseText };
          reattach = true;
        }
      }
    } finally {
      emit({ working: null });
      // Ownership means being the NEWEST loop, not matching the run id: a chat
      // left mid-turn and reopened re-attaches to the SAME run_id, and the
      // abandoned loop's late finally used to strip the new loop's Stop square
      // (Bugbot, PR #653).
      if (loopSeq === seat) {
        activeRun = null;
        activeSeat = 0;
        activeTurnKey = null;
        setRunningUi(false);
        // GUARDED ON OWNERSHIP, unlike `noteChatActivity` below: a re-attach
        // (Bugbot, PR #653, same paragraph above) can leave an ABANDONED
        // loop's `finally` running after a NEWER loop already placed its own
        // fresh mark on this session — `mark_idle` does not know whose mark
        // it would be retiring, so only the owning loop is trusted to say the
        // turn is over. An abandoned loop's turn still closes; it just relies
        // on the registry stand-down / TTL instead of this early signal.
        noteTurnIdle(state.sessionId ?? "", seat);
      }
      // T:16411 `ownRunEndedAt` — when THIS frame's own run ended, so PR4's
      // transcript follower can tell rows this page just wrote from somebody
      // else's turn arriving over the top of them (D415). TURN BOUNDARY EITHER
      // WAY, exactly like `noteChatActivity` below and for the same reason: a
      // superseded loop still wrote rows into this transcript, and a stamp
      // older than those rows lets `followDecision`'s own-echo guard read this
      // page's own turn back as somebody else's.
      //
      // GUARDED ON THE TRANSCRIPT, not on the seat. The stamp is a fact about
      // ROWS — "this frame wrote the tail of the conversation on screen" — so
      // a loop whose conversation is GONE has nothing to say about the one that
      // replaced it, and saying it anyway made the next session inherit the
      // previous turn's stamp: `newChat` cleared it and the abandoned loop's
      // late `finally` wrote "now" back over the fresh state, while
      // `openSession` never cleared it at all (Bugbot, PR #1075). Then
      // `followDecision`'s own-echo rule reads somebody else's rows in the NEW
      // chat as this page's own and suppresses the refresh they should trigger.
      if (logGen === gen && state.transcriptGen === tGen) emit({ ownRunEndedAt: now() });
      if (loopSeq === seat && logGen === gen && state.sessionId) void learnTranscriptMark(state.sessionId);
      forgetTurnStart(runId);
      if (runId && outSize) streamedEnd.set(runId, outSize);
      if (loopSeq === seat) {
        if (!sawInbox) {
          clearQueued();
          clearInbox();
        } else watchInbox(state.sessionId ?? "");
      }
      // Nothing is "queued for this turn" once the turn is over: the CLI drains
      // its queue as part of the run, so whatever is still listed here has
      // either been answered above or died with the process. Guarded on
      // ownership for the same reason the chrome is — an abandoned loop's late
      // finally must not wipe the hint the newer loop's follow-up just put up.
      // Turn boundary either way — the tasks surfaces should hear about it even
      // when a newer loop owns the chrome (the ACTIVITY is real regardless).
      noteChatActivity();
      // The strip's owner is watched again now that this loop no longer is.
      ensureHostWatch();
      // Started HERE rather than in the `done` branch so `activeRun` is already
      // let go — the watch reads a set `activeRun` as "a new loop took over".
      if (watchCards && loopSeq === seat) void cardWatch(runId, gen, tGen);
      if (reattach && loopSeq === seat) void reattachAfter(runId, gen, state.trouble);
      // A SEND-NOW's ABORT ENDS THIS LOOP; the line it made way for is the next
      // turn of the same host. Looked for now, from the loop's own end.
      if (sendNowRun === runId && loopSeq === seat && state.sessionId) {
        sendNowRun = "";
        void adoptLiveRun(state.sessionId, { quiet: true });
      }
    }
  }

  // ---- send (T:16460-16690) ----------------------------------------------

  const curModel = () => deps.model?.() || "";
  const curEffort = () => deps.effort?.() || "";
  /** THE SESSION'S OWN AGENT FIRST (D2, immutable); the pill's for a chat
   *  that has none yet. "" lets agent.py fall back to its default. */
  const curBackend = () => state.backend || deps.backend?.() || "";
  /** `state.backend` is the opener's guess, not yet confirmed by the wire
   *  (`noteBackend`). Set by `openSession`, cleared by the first answer. */
  let backendSeeded = false;
  /** What the wire said this conversation runs on. Never cleared by a payload
   *  that omits it (an older server), and never changed once the WIRE has set
   *  it: first wire answer wins, because a session's agent is immutable (D2)
   *  and a second answer can only be a stale one about a conversation this
   *  page has left. The OPENER's guess (`openSession`'s `backend`, off the row
   *  it was opened from) is provisional — `backendSeeded` — and the first
   *  wire answer replaces it: a wrong seed would otherwise brand the chat,
   *  gate its caps and travel on every later send as the wrong agent. */
  const noteBackend = (b: unknown) => {
    if (typeof b !== "string" || !b) return;
    if (state.backend && !backendSeeded) return;
    backendSeeded = false;
    if (b !== state.backend) emit({ backend: b });
  };
  /** A `plan` left on the param by an earlier Claude chat, on an agent with no
   *  plan mode (§7 `plan_mode`): the pill already reads it as the default
   *  (composer-defaults `permission`), so the wire says the same — sent raw,
   *  agent.py refuses the start while the pill shows ask-every-time. */
  const planless = (v: string) => v === "plan" && !capsOf(curBackend()).plan_mode;
  /** The mode a send carries: the `permission` param, else the user's default
   *  pref; a value that is present but not a mode is the strictest one, never
   *  passed through raw (a mangled param must not buy auto-approval). */
  const curPermissionMode = (): PermissionMode => {
    const raw = deps.params.get("permission") || "";
    const v = raw ? narrowPermission(raw) || DEFAULT_PERMISSION : defaultPermissionNow();
    return planless(v) ? DEFAULT_PERMISSION : v;
  };
  const curPermission = (): string => curPermissionMode();
  /** The Approvals pill changed: apply it to a LIVE run now — no message, no
   *  turn — through the `set_mode` action. Nothing live means nothing to do
   *  (the new value rides the next send). `{respawn: true}` (Copilot
   *  `acceptEdits`) is likewise left for the next send; an error keeps the pill
   *  as it is. `ChatState.permissionMode` follows the reply. */
  async function applyPermission(mode: PermissionMode): Promise<void> {
    if (disposed) return;
    const runId = activeRun;
    if (!runId || !narrowPermission(mode)) return;
    if (planless(mode)) return;
    try {
      const res = await run("set_mode", { run_id: runId, permission_mode: mode });
      if (disposed || activeRun !== runId) return;
      const applied = "ok" in res && res.ok ? narrowPermission(res.mode) : "";
      if (applied) setPermissionMode(applied);
    } catch {
      // The pill stays; the mode still rides the next send.
    }
  }
  /** Approve the one call auto mode refused. The server records the grant in
   *  the chat's store (any run of the chat honours it) and answers the words
   *  that ask for a rerun; they go out the way the composer sends — a follow-up
   *  into a live run, a fresh message otherwise — so the reply is drawn and
   *  followed like any turn. The chip's "Allowed" is stamped here only once the
   *  server has the retry (a reload reads it back as `denied.allowed`); a retry
   *  that never went out throws, and the grant simply expires. */
  async function allowDenied(toolUseId: string): Promise<void> {
    if (disposed) return;
    const sessionId = state.sessionId;
    if (!sessionId) throw new Error("No conversation to allow this in.");
    // The fork's retry runs under a new chat id whose hook never sees a grant
    // recorded under this one, and it would consume the pending fork message.
    if (state.fork) throw new Error("Send or cancel the pending fork before allowing this call.");
    const gen = logGen;
    const res = await run("allow_denied", { session_id: sessionId, tool_use_id: toolUseId });
    if (disposed || logGen !== gen) return;
    if (!res || "error" in res) throw new Error((res && "error" in res && res.error) || "Could not allow that.");
    const sendId = `allow-${++allowSeq}-${toolUseId}`;
    const outcome = new Promise<boolean>((resolve) => {
      sendWatch.set(sendId, { delivered: () => resolve(true), refused: () => resolve(false) });
    });
    const opts: SendOptions = { sendId };
    const sent = state.status !== "idle" ? sendFollowUp(res.message, { ...opts, orStart: true }) : sendMessage(res.message, opts);
    // A send that finished without settling the watch was delivered; one that
    // gave the text back settled it as refused first.
    const ok = await Promise.race([outcome, sent.then(() => Promise.race([outcome, true]))]);
    sendWatch.delete(sendId);
    if (!ok) throw new Error("Allowed, but the retry could not be sent. Try again.");
    if (disposed || logGen !== gen) return;
    const stamp = (segs: Segment[]): Segment[] =>
      segs.map((seg) => {
        if (seg.kind !== "tool") return seg;
        const children = seg.children ? stamp(seg.children) : undefined;
        const mine = seg.id === toolUseId && seg.denied;
        if (!mine && children === seg.children) return seg;
        return {
          ...seg,
          ...(mine ? { denied: { ...seg.denied!, allowed: true } } : {}),
          ...(children ? { children } : {}),
        };
      });
    emit({
      turns: state.turns.map((t) =>
        t.role === "assistant" && t.segments ? { ...t, segments: stamp(t.segments) } : t,
      ),
    });
  }
  /** The risk read on a refused call. One poll loop per tool_use_id feeds every
   *  watcher, and the last read stays for the next one (a line that scrolls
   *  out and back, a second chip). The server answers "pending"/"severity" while
   *  the model is still working, so the loop asks again until it is final. */
  const deniedReads = new Map<string, { read: { severity: string; summary: string; failed?: boolean }; final: boolean; watchers: Set<(r: { severity: string; summary: string; failed?: boolean }) => void> }>();
  function deniedRisk(toolUseId: string, onRead: (read: { severity: string; summary: string; failed?: boolean }) => void): () => void {
    let entry = deniedReads.get(toolUseId);
    if (entry) {
      if (entry.read.severity || entry.read.failed) onRead(entry.read);
      entry.watchers.add(onRead);
    } else {
      const sessionId = state.sessionId;
      const fresh: NonNullable<ReturnType<typeof deniedReads.get>> = { read: { severity: "", summary: "" } as { severity: string; summary: string; failed?: boolean }, final: false, watchers: new Set([onRead]) };
      entry = fresh;
      deniedReads.set(toolUseId, fresh);
      // A thrown poll is a blip and is asked again a few times; an answer that
      // says the read failed is final, and the entry is dropped afterwards so
      // the next line to render asks afresh.
      let blips = 0;
      const poll = async (left: number): Promise<void> => {
        if (disposed || !sessionId) return void deniedReads.delete(toolUseId);
        let res;
        try {
          res = await run("denied_risk", { session_id: sessionId, tool_use_id: toolUseId });
        } catch {
          res = undefined;
        }
        if (disposed) return;
        if (res === undefined && ++blips < 3 && left > 0) {
          setTimeout(() => void poll(left - 1), 700);
          return;
        }
        if (!res || "error" in res || res.state === "failed") {
          fresh.read = { severity: "", summary: "", failed: true };
          fresh.final = true;
        } else {
          fresh.read = { severity: res.severity, summary: res.summary };
          fresh.final = res.state === "ready";
        }
        if (fresh.read.severity || fresh.read.failed) for (const w of [...fresh.watchers]) w(fresh.read);
        if (!fresh.final && left > 0) setTimeout(() => void poll(left - 1), 700);
        else {
          fresh.final = true;
          if (fresh.read.failed) deniedReads.delete(toolUseId);
        }
      };
      void poll(30);
    }
    const mine = entry;
    return () => void mine.watchers.delete(onRead);
  }
  /** `"1"` / `"0"` / `""` — see `ChatControllerDeps.hasPane`. The empty string
   *  is not a missing field: agent.py's `main` reads `has_pane == ""` as "the
   *  page has no opinion" and answers with `_has_pane(file)` itself, which is
   *  what an undecided pane must send rather than a guess that sticks for the
   *  life of the session (R2-10). No `deps.hasPane` at all is still `"0"`: a
   *  caller that does not wire a pane has decided there is none. */
  const hasPane = () => {
    if (!deps.hasPane) return "0";
    const answer = deps.hasPane();
    return answer === null ? "" : answer ? "1" : "0";
  };
  /**
   * THE PUSH CHANNEL, read once per outgoing message (T:16483 `appStatePush()`
   * at the top of `sendMessage`).
   *
   * `<live-app-state>` used to be sent by nothing at all: the watcher grew
   * `blockForSend()` and nobody ever called it, so the native chat told the
   * agent less about the app than legacy did on every single turn — and the
   * "app state attached" receipt had nothing to report, which is how QA found
   * it (feedback #30).
   *
   * Never throws: a failed offload is not a reason to lose the message, and the
   * pull channel is still there to answer a tool call that asks.
   */
  const startFileBlock = (): string => {
    try {
      return deps.startFileBlock?.() || "";
    } catch {
      return "";
    }
  };
  const appStateBlock = async (): Promise<string> => {
    if (!deps.appStateBlock) return "";
    try {
      return (await deps.appStateBlock()) || "";
    } catch {
      return "";
    }
  };

  /**
   * The `terminal_hint` param for one send: `{terminal_hint: "<json>"}` when the
   * drawer has a live terminal, else `{}`. Never throws, like `appStateBlock`.
   */
  const terminalHintParam = async (): Promise<{ terminal_hint?: string }> => {
    if (!deps.terminalHint) return {};
    try {
      const hint = await deps.terminalHint();
      return hint ? { terminal_hint: hint } : {};
    } catch {
      return {};
    }
  };

  /**
   * A SEND THAT NEVER HAPPENED owes the composer back what it was carrying.
   *
   * `ClaudeChat.beginSend` empties the tray and parks the pictures under the
   * very `Receipt[]` it hands down here BEFORE this function runs, so every road
   * out of a send has to say whether it went — including the two that refuse
   * before anything is attempted (already sending; disposed). Returning silently
   * from those left the tray empty and the map holding the only handle to the
   * user's pictures, which is the picture disappearing (Bugbot, PR #1064).
   */
  const returnSend = (text: string, opts: SendOptions, refused = false): void => {
    // The optimistic bubble goes with it: this send never happened, so the row
    // its caller put up ahead of the capture has nothing behind it. Dropped
    // HERE rather than by the caller, because the caller cannot tell a refusal
    // from a send that got as far as `addUser` — and adoption has already made
    // the two the same row (Bugbot, PR #1074).
    if (opts.optimisticKey) dropOptimisticUser(opts.optimisticKey);
    // The controller's own send (`allowDenied`): its caller hears the refusal,
    // and the composer, which never typed these words, must not get them back.
    const watch = opts.sendId ? sendWatch.get(opts.sendId) : undefined;
    if (watch) {
      // Every road that hands the text back is an undelivered send, flagged
      // `refused` or not (a follow-up whose POST failed, a Stop), so the watch
      // settles as refused and the chip is never stamped Allowed.
      watch.refused();
      return;
    }
    deps.onSendReturned?.({
      text,
      // REFUSED means no bubble and no queue entry holds the words, so the
      // caller has to put them back in the box or they are gone (Bugbot, PR
      // #1074): a send turned away before `addUser` ran, AND a `start` that
      // failed before the run launched — `sendMessage`'s catch drops that
      // bubble, and the error row it leaves names only the failure.
      ...(refused ? { refused: true as const } : {}),
      ...(opts.attachments ? { attachments: opts.attachments } : {}),
      // WHICH send came back. A counter could not tell "this send returned"
      // from "some send returned while this one was out", and a second submit
      // inside the first one's capture window made the first roll back a turn
      // the agent had already taken (`SendOptions.sendId`).
      ...(opts.sendId ? { sendId: opts.sendId } : {}),
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
    });
  };
  /** The server has this line (see `ChatControllerDeps.onSendDelivered`). */
  const delivered = (opts: SendOptions): void => {
    if (opts.sendId) sendWatch.get(opts.sendId)?.delivered();
    if (opts.clientId) deps.onSendDelivered?.(opts.clientId);
  };

  async function sendMessage(text: string, opts: SendOptions = {}): Promise<void> {
    // DISPOSED IS A CLOSED DOOR, not a race to lose. `dispose()` is the
    // unmount, and every entry point below it emits into a store nobody reads
    // and writes params for a page that is gone — worse, `sendMessage` would
    // SPAWN a run. Callers hold the controller across awaits by construction
    // (ClaudeChat's boot walks it), so refusing here is the one place that can
    // be sure (Bugbot, PR #1061).
    if (disposed) {
      returnSend(text, opts, true);
      return;
    }
    // ONE TURN AT A TIME, and the refused one is refused OUT LOUD: its pictures
    // are already out of the tray by now, and so are its WORDS.
    if (sending) {
      returnSend(text, opts, true);
      return;
    }
    sending = true;
    const seat = ++sendSeq;
    // Sampled BEFORE anything is awaited: a Back landing mid-start outdates this
    // number, and everything below that touches the transcript or the params
    // checks it first (Bugbot, PR #653).
    const gen = logGen;
    const blocks = opts.blocks || [];
    if (!text && !blocks.length) {
      sending = false;
      returnSend(text, opts, true);
      return;
    }
    // D1715: a send answers every warning on screen.
    dismissWarnings();
    // …and opens a new turn: a limit this run hits again is a new one, with
    // its own row and card (a host keeps one run id across turns).
    scheduledRuns.clear();
    // NO "starting" STATUS FOR THE ROUND TRIP, deliberately (D2, QA PR #1061,
    // closed the other way in PR3). `appStateBlock` + `live_host` + `send` /
    // `start` is a multi-second await with no run id yet, and QA saw the button
    // still read Send while a second Enter vanished into the `sending` gate. T
    // behaves the same way on the first half: `setRunningUi(true)` is pollLoop's
    // (T:16208), so the Stop face arrives only with the run id — a Stop with no
    // run to stop is a lie. The second half — the eaten Enter — is the
    // composer's to fix, and PR3's send door did (ClaudeChat `dispatchSend`):
    // the seat reads Send, disabled, and the words stay in the box until the
    // run is live. Emitting "starting" here would have flipped that seat to
    // Stop (Composer treats it as running) and undone the door.
    // The mode this turn is SPAWNED in, before anything is awaited: it is the
    // live mode until a poll reports one, and a card can open on the very first
    // poll (T:16128 `permission_mode`).
    setPermissionMode(opts.permission || curPermissionMode());
    // Read BEFORE the bubble so `raw` is the whole wire from the start — the
    // "what was sent" popover and the receipt describe one message, and a
    // bubble patched a tick later would briefly disagree with both. `hasPane`
    // is not consulted: the watcher answers "" for a pane it has learned
    // nothing from, which is the same non-answer a missing pane gives.
    // …or, for a chat with no pane, only the file it was opened on
    // (`startFileBlock`): the server's one durable record of a FILE target.
    // Side by side, not one after the other: neither read needs the other, and
    // the hint's wait (TERMINAL_HINT_WAIT_MS) must not add to the app state's.
    const [liveBlock, hintParam] = await Promise.all([appStateBlock(), terminalHintParam()]);
    const live = liveBlock || startFileBlock();
    // THROUGH `composeBlocks`, never appended: the tray's `<pane-shot>` is
    // already in `blocks`, and `[...blocks, live]` put the state AFTER the
    // pictures — §D's reading order is state → pane-shot → annotations → text.
    // `composeBlocks` ranks `<live-app-state>` first wherever it arrives from
    // (Bugbot, PR #1064).
    // A breakout's first start also carries the parent messages it was opened from.
    const context = breakoutMode() === "1" ? deps.breakoutContext : undefined;
    const outgoing = composeOutgoing(text, composeBlocks(blocks, live ? [live] : [], context ? [context] : []));
    // The bubble shows what the user TYPED (or the markers for a wordless
    // send); the raw wire rides along for the "what was sent" popover.
    //
    // `stripBlocks(outgoing)` for a wordless send is unaffected by the block
    // above — `wire.ts` strips every `<live-app-state>` — so a send that is
    // only pictures still reads as pictures.
    // THE WORDS, without the `<live-app-state>` block — the bubble's text, and
    // the same string the tasks listing wants for its "last prompt" line, which
    // is why it is named here rather than spelled twice (see `noteTurnRunning`).
    const spoken = text || stripBlocks(outgoing);
    const bubble = addUser(spoken, outgoing, opts.attachments, !!live, opts.optimisticKey, opts.clientId);
    let started = false;
    try {
      let runId = "";
      const sessionId = deps.params.get("session_id") || "";
      // A FORK starts a NEW session from the old one's transcript: never a
      // follow-up into the old live host (which, if any, keeps running).
      const forkAt = state.fork?.uuid || "";
      const bk = breakoutMode();
      if (sessionId && !forkAt) {
        // A session already live for this file absorbs this message into its own
        // held-open `claude` process (Task 6) instead of `start` spawning a
        // second, parallel one against the same session_id. A brand-new chat has
        // no session_id, so the probe is skipped rather than spent on a lookup
        // that can only answer "" (T:16594-16604).
        let live: RunIdResponse | null = null;
        try {
          live = (await run(
            "live_host",
            { file: FILE || "", session_id: sessionId },
          )) as RunIdResponse;
        } catch {
          live = null; // no host reachable — fall through to start
        }
        if (live && live.run_id) {
          let sent: SendResponse | null = null;
          let sendErr: unknown = null;
          try {
            sent = (await run(
              "send",
              {
                run_id: live.run_id,
                ...hintParam,
                message: outgoing,
                read_dirs: JSON.stringify(opts.readDirs || []),
                backend: curBackend(),
                model: curModel(),
                effort: curEffort(),
                permission_mode: opts.permission || curPermission(),
                ...(bk ? { breakout: bk } : {}),
                ...(deps.extraStartParams ?? {}),
                // THE ADMITTED CLAIM, if admission minted one (Bugbot, PR
                // #1194): proof this send is the one already counted, so the
                // server gate only looks rather than claiming a second time.
                ...(opts.queueClaim ? { queue_claim: opts.queueClaim } : {}),
                ...(opts.clientId ? { client_uuid: opts.clientId } : {}),
                // The words as typed, when the composed wire differs from them: the server keeps them for a Stop.
                ...(text && text !== outgoing ? { typed: text } : {}),
              },
            )) as SendResponse;
          } catch (err) {
            sent = null;
            sendErr = err;
          }
          // Falsy on a network failure, `{error}` on a dead host, `{respawn}`
          // when the live session cannot honor this message as-is — every one of
          // those means "start fresh", same as no host at all (T:16644-16652).
          if (sent && "sent" in sent && sent.sent) runId = live.run_id;
          else if (isTimeout(sendErr)) {
            // …EXCEPT A 504, which may still land (`SEND_TIMEOUT_PROBES`). A
            // host still live is adopted as this turn's run; none is the
            // Timeout itself — thrown to the catch below, which rolls the
            // bubble back and shows it. Never a second `start`.
            runId = await liveAfterSendTimeout(sessionId);
            if (!runId) throw sendErr;
          }
        }
      }
      if (!runId) {
        let res: StartResponse | null = null;
        try {
          res = (await run(
            "start",
            {
              file: FILE || "",
              ...hintParam,
              message: outgoing,
              session_id: sessionId,
              ...(forkAt ? { fork_at: forkAt } : {}),
              ...(bk ? { breakout: bk } : {}),
              ...(deps.extraStartParams ?? {}),
              backend: curBackend(),
              model: curModel(),
              effort: curEffort(),
              permission_mode: opts.permission || curPermission(),
              // WHETHER THERE IS A PANE IS THIS PAGE'S ANSWER TO GIVE, and it is
              // sent on every turn (T:16609-16618, agent.py `_has_pane`).
              has_pane: hasPane(),
              // Granted for the SESSION, not the turn (Task 6): the process this
              // starts stays up across every follow-up it sends (T:16657-16668).
              read_dirs: JSON.stringify(opts.readDirs || []),
              // THE DRAFT THIS SEND SPENDS, and only when there is no session to
              // send into — which is exactly the send that CREATES one. A chat
              // that had been drafting (and carrying its TASK number) under
              // `new:<file>` hands that number to the session this start mints.
              // Nothing here can tell afterwards which id that was, so the run is
              // tagged on the way out and the server reads the tag back off
              // `meta.json` (`routers/tasks.py::_settle_new_chats`; four earlier
              // rounds of asking the page instead are in `platform/lib/drafts.ts`).
              // Omitted on a send into an existing session: that send creates
              // nothing, and a tag it could not spend would be a claim on a draft
              // still being typed.
              //
              // NO PAGE WRITES `new:<file>` ANY MORE (Akshil, 2026-09-16): a
              // never-sent chat's Save and its Schedule mint a `draft:<id>` task
              // draft apiece, because one record per folder meant the second draft
              // replaced the first. The tag is kept because the shape is still
              // READ everywhere it was — records written by older builds are still
              // on disk, still listed, still on their 14-day TTL — and a send that
              // settles one of those is the only thing that can hand its number
              // on. It costs one short string on a send that has nothing to spend.
              // A breakout's first start creates a session but spends no folder
              // draft: its session is hidden from Tasks, so a number handed to it
              // would vanish.
              ...(sessionId || bk ? {} : { draft_key: chatDraftKey(null, FILE) }),
              // THE ADMITTED CLAIM, if admission minted one (Bugbot, PR #1194):
              // proof this send is the one already counted, so the server gate
              // only looks rather than claiming a second time.
              ...(opts.queueClaim ? { queue_claim: opts.queueClaim } : {}),
              ...(opts.clientId ? { client_uuid: opts.clientId } : {}),
              // The words as typed, when the composed wire differs from them: the server keeps them for a Stop.
              ...(text && text !== outgoing ? { typed: text } : {}),
            },
          )) as StartResponse;
        } catch (startErr) {
          // A START THAT RAN AND OVERRAN ITS BUDGET (`"Timeout"`, Bugbot PR
          // #1409) may still spawn its host — handing the words back now
          // would let the resend spawn a second one. So, like a timed-out
          // send, ask what is live and ADOPT it as this turn's run (the
          // bubble stays, no second start). Nothing live: the Timeout is
          // thrown on to the ordinary hand-back + trouble. `"NotRun"` (the
          // job never left the queue) and every other failure skip the
          // probe — that start provably launched nothing.
          // A fork's `sessionId` is the OLD session, whose live host is not
          // this turn's run: no probe, the fork stays set for a resend.
          // A breakout's first start has no session to ask about, and a probe
          // by file alone would find the PARENT chat's live run: no probe.
          if (!isTimeout(startErr) || forkAt || breakoutMode() === "1") throw startErr;
          runId = await liveAfterStartTimeout(sessionId);
          if (!runId) throw startErr;
        }
        if (res) {
          // `StartResponse` is `{run_id, session_id?}` | `{error}`; agent.py
          // answers exactly one (agent.py:2452, plus main()'s own guards
          // 5188-5191).
          const failed = (res as { error?: string }).error;
          if (failed) throw new Error(failed);
          runId = (res as { run_id: string }).run_id;
          // THE SERVER NAMED THE SESSION AT SPAWN, so the url param, the state and
          // the running mark all land HERE — at the send — instead of on the first
          // poll two to four seconds later, which is the whole "status in under a
          // second" of this change. The poll still reports the same id and
          // `noteSessionId` is a no-op the second time, so an older server that
          // omits this simply takes the old road.
          //
          // GUARDED LIKE THE RUN PARAM BELOW (`logGen === gen`): the id names the
          // conversation THIS send started, and if the reader left for another
          // chat while `start` was in flight, writing it to the url and the
          // state would drag them back into a session they navigated away from
          // (Bugbot). The run continues server-side and `resumeRun` can
          // re-attach; the landing simply gains nothing.
          const named = (res as { session_id?: string }).session_id;
          if (named && logGen === gen) noteSessionId(String(named), 0, spoken);
          if (logGen === gen) noteBackend((res as { backend?: string }).backend);
          if ((res as { fork_clamped?: boolean }).fork_clamped && logGen === gen) emit({ forkClamped: true });
        }
      }
      started = true;
      delivered(opts);
      if (bk === "1") breakoutSpent = true;
      // The fork has been spent: the new session exists. A failed start never
      // reaches here, so the fork stays set and the hand-back re-offers it.
      if (forkAt && logGen === gen && state.fork) emit({ fork: null });
      // A run id is in-flight bookkeeping — never a place the reader navigated
      // to — so no `run` write of any kind buys the visit's one history entry
      // (PR-3, T:16673-16678).
      if (logGen === gen) {
        setRunParam(runId);
        // THE RUN IS NAMED THE MOMENT IT EXISTS, not when the poll goes up
        // (Akshil, 2026-09-12). `lastRunId` is what the queue's admission puts in
        // its body so the server can recognise this page as the caller holding
        // the folder — and the window that most needs it is the SHORTEST turn:
        // send, Stop, type again. A stop landing between `start` answering and
        // `pollLoop`'s first frame left the id unwritten, so the next admit was
        // anonymous and the reader's own finished run queued their next message
        // behind itself. `setRunningUi(true)` still writes it for every run this
        // page adopts rather than starts; this is the one it starts.
        emit({ lastRunId: runId });
        // `ownTurn`: this loop was started by THIS send, so anything the first
        // payload has already closed off is a turn that ended before it — see
        // `adoptFirstSeam`. `prompt` is what the running mark carries.
        await pollLoop(runId, gen, { ownTurn: true, prompt: spoken });
      }
      // else: the reader left during start — the run continues server-side and
      // resumeRun can re-attach; the landing gains no run param.
    } catch (err) {
      // The run never launched, so the agent never saw any of it: drop the
      // bubble so the composer's own rollback (attachments, notes) matches
      // (T:16693-16720).
      if (!started) {
        dropTurn(bubble.key);
        // ... and the attachments go back to the tray with the words, because
        // the agent never saw either (T:16693-16720). REFUSED, so the WORDS go
        // back too (Akshil, 2026-11-08): the bubble was just dropped and the
        // error row names only the failure, so without the flag the typed
        // message was in no bubble, no queue and no box — a long prompt lost
        // to a `target not found`.
        returnSend(text, opts, true);
      }
      reportTrouble(troubleFromError(err, curBackend()));
    } finally {
      if (sendSeq === seat) sending = false;
    }
  }

  // ---- follow-ups (T:16024-16185) ----------------------------------------

  async function sendFollowUp(text: string, opts: SendOptions = {}): Promise<void> {
    if (disposed) {
      returnSend(text, opts, true);
      return;
    }
    const gen = logGen;
    const blocks = opts.blocks || [];
    if (!text && !blocks.length) {
      returnSend(text, opts, true);
      return;
    }
    // Every send carries the app state, a follow-up included: T calls
    // `appStatePush()` from `sendFollowUp` too (T:16101), and a message typed
    // three tool calls into a turn is describing a pane that has moved since
    // the opening one.
    const [live, hintParam] = await Promise.all([appStateBlock(), terminalHintParam()]);
    // THE READER MAY HAVE LEFT DURING THAT AWAIT. `newChat` (Back) cleared the
    // transcript and the queue while the app-state block was being built, and a
    // bubble posted now would land in the LANDING — a conversation this text
    // was never typed into — with nothing downstream willing to take it back
    // (every failure road below is guarded on `logGen === gen` for exactly
    // this reason). Nothing to hand back either: Back strands the composer's
    // own text by its own rule (ClaudeChat `onBack`). Same for a dispose.
    if (logGen !== gen || disposed) return;
    // THROUGH `composeBlocks`, never appended: the tray's `<pane-shot>` is
    // already in `blocks`, and `[...blocks, live]` put the state AFTER the
    // pictures — §D's reading order is state → pane-shot → annotations → text.
    // `composeBlocks` ranks `<live-app-state>` first wherever it arrives from
    // (Bugbot, PR #1064).
    const outgoing = composeOutgoing(text, composeBlocks(blocks, live ? [live] : []));
    // The follow-up's bubble goes up immediately; the `followupSeq` bump that
    // tells a streaming pollLoop to start a NEW bubble after it happens only
    // once the INBOX has taken it. Bumping here left a failed send with a
    // counter pollLoop read as a landed follow-up, and the reply split around
    // the gap where the rolled-back row had been (Bugbot, PR #996).
    const spoken = text || stripBlocks(outgoing);
    // D1715: a send answers every warning on screen, a follow-up's too.
    dismissWarnings();
    scheduledRuns.clear();
    const bubble = addUser(spoken, outgoing, opts.attachments, !!live, opts.optimisticKey);
    // KEYED BY A SEQ, not by the text: two identical follow-ups ("again") used
    // to collapse into one entry, and the first ack cleared both — so the second
    // one's hint left the composer while the message was still in flight.
    const entry = {
      seq: ++queuedSeq,
      wire: outgoing,
      typed: text,
      bubble: bubble.key,
      // Flipped below, when the inbox confirms — see `queued`'s own note and
      // `stopRun`'s handback rule.
      landed: false,
      // The pictures ride here so a STOP can give them back; `giveBack` reads
      // the same `opts` off its closure.
      opts,
      handedBack: false,
    };
    queued.push(entry);
    publishQueued();

    const drop = () => {
      const i = queued.indexOf(entry);
      if (i >= 0) queued.splice(i, 1);
      publishQueued();
    };
    const giveBack = () => {
      dropTurn(bubble.key);
      drop();
      // The same road sendMessage takes for a run that never launched: the
      // usual way a follow-up fails is the session having already ended, and
      // the pictures the user attached deliberately are owed back (T:16080-16093).
      //
      // ONCE, THOUGH: a Stop landing on an unconfirmed send already handed these
      // very pictures back, and this POST is only now settling behind it. A
      // second hand-back would re-add the same chips (or, for a host that keys
      // by the receipt array, be silently dropped) — either way the entry says
      // it is done.
      if (entry.handedBack) return;
      entry.handedBack = true;
      returnSend(text, opts);
    };

    // `activeRun` is set synchronously the moment pollLoop is entered, but
    // sendMessage's own `start` round-trip can still be in flight when a
    // follow-up is typed at that exact moment. Wait rather than drop: the CLI is
    // the only place text can wait now (T:16128-16137).
    let runId = activeRun;
    for (let tries = 0; !runId && tries < FOLLOWUP_WAIT_TRIES; tries++) {
      await sleep(FOLLOWUP_WAIT_MS);
      // A run that turns up after a Back (or a dispose) is ANOTHER
      // conversation's: never read it as this line's.
      if (logGen !== gen || disposed) return;
      runId = activeRun;
    }
    if (!runId) {
      // A PARKED LINE OPENS A FRESH TURN INSTEAD (`SendOptions.orStart`): the
      // run it was parked behind ended before the drain got here, and the
      // words were typed to be said either way. Same bubble — `sendMessage`
      // adopts the row this follow-up already adopted — and the queue entry
      // goes, because the line is no longer waiting behind anything.
      if (opts.orStart && logGen === gen && !disposed) {
        // SERIALIZED (Bugbot 4122227219): two parked lines can sit here
        // together — a follow-up into a live run opens the latch at once — and
        // if both took this road the second would hit `sendMessage`'s `sending`
        // gate and be REFUSED, the very "third message swallowed" this queue
        // exists to end. So only the first opens the turn; a later one waits
        // for that turn to have a run and follows it in, in order.
        //
        // WAITED ON FOR AS LONG AS THE GATE IS HELD, not a fixed 3 s: the
        // first line's `start` (a cold CLI spawn) routinely outlasts that, and
        // the second line came back "no run to attach" while the turn it was
        // waiting for was coming up. A gate that opens with no run (that start
        // failed) leaves this line to open the turn itself.
        for (let tries = 0; !runId && tries < FOLLOWUP_START_WAIT_TRIES; tries++) {
          if (!sending) {
            drop();
            const { orStart: _o, onOpensTurn, ...rest } = opts;
            onOpensTurn?.();
            await sendMessage(text, { ...rest, optimisticKey: bubble.key });
            return;
          }
          await sleep(FOLLOWUP_WAIT_MS);
          if (logGen !== gen || disposed) return;
          runId = activeRun;
        }
      }
      if (!runId) {
        // GUARDED LIKE THE RESPAWN ROAD BELOW (`logGen === gen`, :1443). This road
        // has slept up to FOLLOWUP_WAIT_TRIES × FOLLOWUP_WAIT_MS, which is ample
        // room for a Back (or an `openOtherSession`) to land — and an unguarded
        // handback posts the red trouble card and re-injects the text into
        // whatever transcript is now current: the landing, or a different
        // conversation entirely. A stale failure stays quiet; `newChat` has
        // already cleared the queue and the bubble it would give back
        // (QA, PR #1061).
        if (logGen === gen) {
          giveBack();
          addError("Could not send: no run to attach this message to.");
        }
        return;
      }
    }
    try {
      const res = (await run(
        "send",
        {
          run_id: runId,
          ...hintParam,
          message: outgoing,
          read_dirs: JSON.stringify(opts.readDirs || []),
          backend: curBackend(),
          model: curModel(),
          effort: curEffort(),
          permission_mode: opts.permission || curPermission(),
          ...(deps.breakout ? { breakout: "resume" } : {}),
          ...(deps.extraStartParams ?? {}),
          // THE ADMITTED CLAIM, if admission minted one (Bugbot, PR #1194):
          // proof this send is the one already counted, so the server gate
          // only looks rather than claiming a second time.
          ...(opts.queueClaim ? { queue_claim: opts.queueClaim } : {}),
          ...(opts.clientId ? { client_uuid: opts.clientId } : {}),
          // The words as typed, when the composed wire differs from them: the server keeps them for a Stop.
          ...(text && text !== outgoing ? { typed: text } : {}),
        },
      )) as SendResponse;
      if (res && "respawn" in res && res.respawn) {
        // The live session cannot honor this message as-is (a new attachment
        // directory, a changed effort) and has already ended itself.
        // sendMessage's live-host branch falls through to `start` for exactly
        // this response; do the same rather than report a generic send failure
        // for a message that was never actually rejected (T:16155-16177).
        const sessionId = deps.params.get("session_id") || "";
        const startedRes = (await run(
          "start",
          {
            file: FILE || "",
            ...hintParam,
            message: outgoing,
            session_id: sessionId,
            ...(deps.breakout ? { breakout: "resume" } : {}),
            ...(deps.extraStartParams ?? {}),
            backend: curBackend(),
            model: curModel(),
            effort: curEffort(),
            permission_mode: opts.permission || curPermission(),
            has_pane: hasPane(),
            read_dirs: JSON.stringify(opts.readDirs || []),
            // THE ADMITTED CLAIM, if admission minted one (Bugbot, PR #1194):
            // proof this send is the one already counted, so the server gate
            // only looks rather than claiming a second time.
            ...(opts.queueClaim ? { queue_claim: opts.queueClaim } : {}),
            ...(opts.clientId ? { client_uuid: opts.clientId } : {}),
            // The words as typed, when the composed wire differs from them: the server keeps them for a Stop.
            ...(text && text !== outgoing ? { typed: text } : {}),
          },
        )) as StartResponse;
        const failed = (startedRes as { error?: string }).error;
        if (failed) throw new Error(failed);
        const fresh = (startedRes as { run_id: string }).run_id;
        // Same `start`, same response, same reason as `sendMessage`'s road: a
        // respawn re-spawns the session, and its id is answered here.
        const named = (startedRes as { session_id?: string }).session_id;
        if (named && logGen === gen) noteSessionId(String(named), 0, spoken);
        // A respawn re-sent this text as the OPENING message of a fresh run, so
        // it is not a follow-up waiting behind anything any more — it is the
        // turn now in flight. Drop the entry (the bubble stays: it is that
        // turn's own bubble).
        drop();
        delivered(opts);
        if (logGen === gen) {
          setRunParam(fresh);
          void pollLoop(fresh, gen, { prompt: spoken });
        }
        return;
      }
      if (!res || !("sent" in res) || !res.sent) {
        // Same guard, same reason as the `!runId` road above.
        //
        // ONLY A GONE HOST IS "ENDED". `_send` also refuses a follow-up into a
        // session that is still running — a stop in flight, Remote Control
        // driving the chat, a mode the backend cannot take — and calling
        // those "ended" under a reply that is visibly still streaming sends
        // the reader looking for a crash that never happened. Those say the
        // server's own words.
        if (logGen === gen) {
          giveBack();
          const why = res && "error" in res ? String(res.error || "") : "";
          addError(
            !why || why === "no such run" || why === "no live session"
              ? "Could not send: the session ended before this reached it."
              : "Could not send: " + why,
          );
        }
        return;
      }
      // A follow-up landed as its own bubble above — bump so a pollLoop
      // streaming into an OLDER bubble knows to start a NEW one after it. HERE,
      // after the inbox took it (T:16179-16184).
      //
      // The queue entry is deliberately left standing: the inbox taking the
      // bytes is not the model reading them (see `queued`).
      //
      // MARKED LANDED in the same breath as the bump, because they are one
      // fact: the inbox has the message, so a stop from here on cannot claim
      // the CLI never received it (`stopRun`).
      entry.landed = true;
      delivered(opts);
      followupSeq++;
    } catch (err) {
      // A 504 MAY STILL LAND (`SEND_TIMEOUT_PROBES`), so it does not hand the
      // words back for a second send that would say them twice. A run still
      // live is taken as having it: the bubble and the queue entry stay, and
      // the bump below splits the streaming reply around it, exactly as for a
      // confirmed send. `landed` stays false — nothing CONFIRMED the inbox has
      // it, which is what `stopRun`'s hand-back rule reads.
      //
      // WITH A SESSION TO ASK ABOUT. Without one there is no witness that the
      // message arrived (the loop still running proves nothing about it), so
      // that Timeout falls to the ordinary hand-back below, like a `NotRun`.
      const followSession = deps.params.get("session_id") || "";
      if (isTimeout(err) && followSession) {
        const alive = await liveAfterSendTimeout(followSession, runId);
        if (logGen !== gen) return;
        // A Stop pressed during the probes already handed this entry back
        // (`stopRun`): it owns the outcome, and a Timeout card now would be
        // news about a message the reader has already been given back.
        if (entry.handedBack) return;
        if (alive) {
          delivered(opts);
          followupSeq++;
          return;
        }
        giveBack();
        reportTrouble(troubleFromError(err, curBackend()));
        return;
      }
      // Same guard, same reason as the two roads above: a `send` that rejects
      // after the reader has left must not repaint a transcript it no longer
      // describes.
      if (logGen === gen) {
        giveBack();
        addError("Could not send: " + (err instanceof Error ? err.message : String(err)));
      }
    }
  }

  // ---- stop (T:15901-15926) ----------------------------------------------

  async function sendQueuedNow(): Promise<boolean> {
    const runId = activeRun;
    if (disposed || !runId) return false;
    // The oldest line the inbox has confirmed: the CLI runs the rest behind it
    // in queue order. A line whose `send` has not answered yet is not in the
    // inbox, so an interrupt naming it would find nothing. After a reload the
    // run's own inbox report is all there is to name.
    const mine = queued.find((q) => q.landed && q.opts.clientId)?.opts.clientId;
    const target = mine || state.inbox.find((m) => m.uuid)?.uuid;
    const refused = () => {
      addNote("Couldn't send that now. It stays queued and runs when the current turn ends.", "◆");
      return false;
    };
    if (!target) return refused();
    try {
      const res = await run("send_now", { run_id: runId, client_uuid: target });
      const sent = "sent" in res && res.sent;
      if (!sent) return refused();
      sendNowRun = runId;
      return true;
    } catch {
      return refused();
    }
  }

  /** One take-back at a time: a second ↑ while the first is still asking would
   *  target the same newest line, and after it is gone, the next one down. */
  let unqueueing = false;
  async function unqueueNewest(): Promise<string | null> {
    const runId = activeRun;
    if (disposed || !runId || unqueueing) return null;
    unqueueing = true;
    try {
      return await unqueueTarget(runId);
    } finally {
      unqueueing = false;
    }
  }

  async function unqueueTarget(runId: string): Promise<string | null> {
    // The newest line this page sent and the inbox confirmed; else, after a
    // reload or from another tab, the newest line the run reports holding.
    const mine = [...queued].reverse().find((q) => q.landed && q.opts.clientId && !q.handedBack);
    const row = [...state.inbox].reverse().find((m) => m.uuid);
    const target = mine?.opts.clientId || row?.uuid;
    if (!target) return null;
    // Held before asking: a poll landing while the server cancels drops the
    // queue entry (`reconcileQueued`) but not its bubble.
    const bubble = mine?.bubble;
    const typed = mine?.typed;
    let res: { cancelled: boolean; text?: string } | { error: string };
    try {
      res = await run("unqueue", { run_id: runId, client_uuid: target });
    } catch {
      return null;
    }
    if (disposed || !("cancelled" in res) || !res.cancelled) return null;
    const entry = queued.find((q) => q.opts.clientId === target);
    if (bubble) dropTurn(bubble);
    if (entry) {
      queued.splice(queued.indexOf(entry), 1);
      publishQueued();
    }
    const inboxRow = state.inbox.find((m) => m.uuid === target);
    publishInbox(state.inbox.filter((m) => m.uuid !== target));
    return typed || res.text || inboxRow?.text || entry?.wire || null;
  }

  async function stopRun(): Promise<void> {
    if (disposed) return;
    const runId = activeRun;
    const seat: number = activeSeat;
    if (!stopAllowed(runId, seat, stoppedSeat)) return; // nothing live, or already going
    stoppedSeat = seat;
    emit({ status: "stopping" });
    try {
      const result = (await run(
        "cancel",
        { run_id: runId as string, ...(queued.length ? { queued: "1" } : {}) },
      )) as CancelResponse;
      // WHAT COMES BACK TO THE COMPOSER, and the rule is deliberately narrow
      // (feedback #11).
      //
      // Two roads only, because only two are provable:
      //
      //  1. `still_queued` — the CLI's OWN report, on the interrupt control
      //     response, of the follow-ups it dropped out of its queue unread
      //     (T:15911-15919). Whatever it names never reached the model.
      //  2. AN UNCONFIRMED SEND (`!entry.landed`) — the `send` POST was still
      //     in flight when Stop was pressed, so the inbox never acknowledged
      //     it. The interrupt is racing that write and the message may be
      //     dropped either side of it; the honest reading is "it did not
      //     land", and handing it back is recoverable where losing it is not.
      //
      // EVERYTHING ELSE STAYS A BUBBLE. A follow-up fed through the held-open
      // stdin is echoed into `out.jsonl` the moment the inbox drains, so by
      // the time an interrupt lands the CLI no longer counts it as queued and
      // answers `{"still_queued": []}` — which used to be read here as "the
      // CLI told us nothing, so assume everything was stranded" and hand the
      // whole queue back. That is the WRONG WAY ROUND on the common path:
      // Claude had already read the message (Surya's mid-response drain), and
      // yanking it out of the transcript and back into the box denied a turn
      // the reader had watched happen. An empty `still_queued` from a live
      // host is now taken at its word: nothing was queued, so nothing is
      // owed back.
      //
      // Either way the ENTRIES go: after a stop nothing is "queued for this
      // turn" any more, whether it was handed back or left standing.
      const still = (result && (result.still_queued as string[])) || [];
      // A COUNTED list, not a Set (Bugbot PR #1061). `still_queued` names WIRE
      // TEXTS, and two follow-ups can carry the same one — "again", "again",
      // both landed, both dropped unread. A Set collapsed them into a single
      // hand-back, so the second came back to nobody: its entry was spliced
      // out and its bubble dropped, leaving the text nowhere at all. Each
      // match now consumes exactly ONE name.
      const named = still.filter((t): t is string => typeof t === "string" && !!t);
      const stranded: StrandedLine[] = [];
      /** The unconfirmed sends whose pictures go back through `returnSend` —
       *  AFTER `onStranded` (Bugbot round 4): the page posts every handed-back
       *  line in ONE ordered insert from the strand, so the per-send returns
       *  must find their rows already posted rather than post their own first
       *  and leave the rest to land behind them out of typed order. */
      const toReturn: typeof queued = [];
      for (const entry of queued.slice()) {
        // Matched against the WIRE form, which is what `still_queued` carries;
        // what goes BACK to the box is the TYPED form, because that is the text
        // the user owns and would edit — handing back the composed wire payload
        // would put the app-state and attachment markers into their box.
        // A current CLI names a queued message by the id the page stamped on
        // it (`client_uuid`), so the entry's id is matched as well as its words.
        const idAt = entry.opts.clientId ? named.indexOf(entry.opts.clientId) : -1;
        const at = idAt >= 0 ? idAt : named.indexOf(entry.wire);
        // EVERY entry comes back (owner E2E R1, F7). A landed follow-up the
        // CLI did not name used to keep its bubble and leave the queue hint
        // — a message the reader apparently sent, with no reply, forever: the
        // backend ends the session tree the moment anything was queued, so
        // nothing was ever going to answer it. Claude Code's own Esc does the
        // same thing — the queued messages return to the input, editable.
        // Losing a bubble is recoverable; a bubble with no reply is not.
        //
        // NAMED BY ITS SEND, and told whether `returnSend` fires for it below
        // (Bugbot round 3): the page posts one row per send id, so a line whose
        // pictures went back in this same tick is not posted twice.
        const willReturn = !entry.landed && !entry.handedBack;
        stranded.push({
          text: entry.typed || entry.wire,
          ...(entry.opts.sendId ? { sendId: entry.opts.sendId } : {}),
          ...(entry.opts.clientId ? { clientId: entry.opts.clientId } : {}),
          ...(willReturn ? { returned: true } : {}),
        });
        // AND ITS PICTURES, but only for a send the inbox never confirmed. The
        // words go back through `onStranded`; the attachments are parked in
        // `ClaudeChat`'s `inFlight` map under this send's own `Receipt[]` and
        // come back only through `onSendReturned`, so a strand that returned
        // text alone dropped the bubble holding the only visible trace of them
        // and left the map holding the only handle — the picture disappearing
        // until the POST settled, and lost outright if it answered `sent`
        // (Bugbot, PR #1064).
        //
        // A LANDED follow-up the CLI named in `still_queued` is deliberately not
        // this: its bytes are already on disk in the agent's hands and its
        // receipts already rode a wire block, so only the words are owed back
        // (`onSendReturned`'s own note).
        if (!entry.landed && !entry.handedBack) {
          entry.handedBack = true;
          toReturn.push(entry);
        }
        // The optimistic bubble goes with it. A follow-up the interrupt
        // stranded was never answered, so leaving the row posted claims the
        // agent read it — and QA saw exactly that: the text committed as a
        // permanent bubble AND absent from the box, with no way to recover or
        // edit it. T leaves the row behind (its stop only ever touches
        // `box.value`); this deliberately does not.
        dropTurn(entry.bubble);
        // Each stranded text clears ONE name, so two identical follow-ups
        // both come back and both leave the hint.
        if (at >= 0) named.splice(at, 1);
        const i = queued.indexOf(entry);
        if (i >= 0) queued.splice(i, 1);
      }
      // Anything the CLI named that this page has no entry for (a follow-up
      // from another viewer of the same session) is handed back rather than
      // lost. A name shaped like a client id is an id, not words: the server's
      // `still_queued_text` carries the words it stands for, and with none the
      // id is dropped, since as a line it would be sent to the agent as if the
      // user had typed it.
      const idText = result?.still_queued_text ?? {};
      for (const t of named) {
        if (!CLIENT_ID_RE.test(t)) stranded.push({ text: t });
        else if (idText[t]) stranded.push({ text: idText[t] });
      }
      // The turn is over for every entry, handed back or not — so the hint
      // under the box goes either way, in ONE publish.
      const cleared = queued.length > 0;
      queued.length = 0;
      if (cleared || stranded.length) publishQueued();
      if (stranded.length) deps.onStranded?.(stranded);
      for (const entry of toReturn) returnSend(entry.typed, entry.opts);
      // A CARD OPEN ON THE STOPPED RUN SETTLES WITH IT (D1583). The stop's
      // `cancel` has already written a deny with reason "cancelled" for every
      // unanswered request (agent.py `_deny_pending`); this paints that same
      // verdict now rather than waiting for a poll that may never come (the
      // loop can end on this very stop), so no card is left asking — and no
      // "Waiting for your answer" — after the run it belongs to is gone.
      cancelOpenCards(runId as string);
    } catch (err) {
      // The kill never reached the backend, so the run is still going and the
      // loop is still streaming it. Take the claim back: leaving it set would
      // relabel this run's real ending as a stop the user never got.
      stoppedSeat = 0;
      // …but only for a run that is STILL the live one. `cancel` can reject
      // after pollLoop's own `finally` has already gone idle (T:16400-16406),
      // and reviving the Stop chrome for a run that is over leaves a stop
      // square on a working line that has left (T:15922's `setStopping(false)`
      // is inert on a removed row).
      if (activeRun === runId && activeSeat === seat) emit({ status: "running" });
      addError("Could not stop the run: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  // ---- decide (T:13979-14584) --------------------------------------------

  const decide = async (
    fields: Record<string, string>,
    id: string,
    optimistic: Record<string, string>,
  ): Promise<DecideResponse | null> => {
    // The ONE door every card click goes through, so the disposed check lives
    // here rather than in each of the four callers.
    if (disposed) return null;
    // THE RUN THE CARD WAS BUILT WITH, not whatever is live now (T:13984 posts
    // the `run_id` closed over by `buildPermCard`). `sendFollowUp`'s respawn
    // re-points `activeRun`, and this click belongs to the process that asked.
    const runId = permCards.get(id)?.runId || activeRun;
    if (!runId) {
      // A click after the run ended. Silence here left the card at "sending…"
      // with every button disabled for good; T's catch is unconditional and
      // says so on the card (T:13996-14002).
      failSend(id, "the reply has already ended.");
      return null;
    }
    // A retry disables the buttons again, which the card reads off the ABSENCE
    // of a `sendError` — so the previous attempt's reason goes first.
    clearSendError(id);
    try {
      // ---- THE QUEUE'S DOOR, WHEN THERE IS ONE (prefs `queue.enabled`) -----
      //
      // A parked run does NOT hold its folder — it is going nowhere until
      // somebody answers it, so the next task in the line is allowed to start.
      // Which means the folder is usually busy by the time the reader comes
      // back to this card, and writing the decision straight through would
      // resume this run alongside the one that took its place: two runs in one
      // folder, from the click the queue exists to make safe.
      //
      // So under the flag the decision goes to the queue's own door, which
      // either passes it through (folder free — today's road, same result) or
      // HOLDS it and puts this task at the head of the line. Held answers
      // outrank every queued message in the folder, because somebody is already
      // waiting on this one.
      //
      // Flag off: the endpoint is never called and the agent's own action runs,
      // byte for byte as before. The flag is AWAITED first (`queueFlagReady`):
      // a decision inside the first prefs read's window used to read "off" and
      // write past the door (Akshil's QA, 2026-09-16).
      await queueFlagReady();
      // A secret card's answer never goes through the queue: its task keeps its
      // folder while the card is up (the ask raises no `card_raised`), so there
      // is nothing to wait for, and the queue would have to hold the value.
      const secretAnswer = fields.decision === "secret_save" || fields.decision === "secret_decline";
      if (queueEnabled() && !secretAnswer) {
        const held = await decideThroughQueue({
          run_id: runId,
          request_id: id,
          session_id: deps.params.get("session_id") || "",
          project: FILE || "",
          decision: fields.decision || "",
          scope: fields.scope || "",
          ...(fields.mode === undefined ? {} : { mode: fields.mode }),
          ...(fields.answers === undefined ? {} : { answers: fields.answers }),
          ...(fields.note === undefined ? {} : { note: fields.note }),
          ...(fields.custom === undefined ? {} : { custom: fields.custom }),
        });
        if (held && held.held === true) {
          // The card latches on the decision the reader MADE — first-writer-wins
          // is unchanged, there is simply no verdict from the tool yet to
          // report. `null` back to the callers, which is the same answer they
          // already get for a decide that landed no mode: `decidePermission`
          // and `decidePlan` both only read a response to follow a mode switch,
          // and no mode has switched, because nothing has run.
          resolveLocally(id, fields.decision, "", "", optimistic, held.ahead || "");
          return null;
        }
        const passed = held as unknown as DecideResponse;
        if (passed && passed.error) throw new Error(passed.error);
        resolveLocally(
          id,
          (passed && "decision" in passed && passed.decision) || fields.decision,
          ((passed && "scope" in passed && passed.scope) || "") as "" | DecisionScope,
          ((passed && "mode" in passed && passed.mode) || "") as "" | SwitchableMode,
          (passed && "answers" in passed && passed.answers) || optimistic,
        );
        return passed;
      }
      const res = (await run(
        "decide",
        { run_id: runId, request_id: id, ...fields } as never,
      )) as DecideResponse;
      if (res && res.error) throw new Error(res.error);
      // agent.py answers with what landed on DISK (first writer wins), so the
      // losing half of a double-click shows the answer the tool actually got.
      resolveLocally(
        id,
        (res && "decision" in res && res.decision) || fields.decision,
        ((res && "scope" in res && res.scope) || "") as "" | DecisionScope,
        ((res && "mode" in res && res.mode) || "") as "" | SwitchableMode,
        (res && "answers" in res && res.answers) || optimistic,
        undefined,
        (res && "reason" in res && res.reason) || "",
      );
      return res;
    } catch (err) {
      // The subprocess is still blocked, so the card has to come back.
      failSend(id, err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  /** THIS POST's own verdict, for callers that must tell their decision from
   *  another one's (the composer: a line typed over a card is only the answer
   *  if it is the answer that LANDED). `decide` answers what agent.py kept on
   *  disk — first writer wins — so a click or an earlier answer that got there
   *  first comes back as a different `decision` / `answers`. A decision the
   *  project queue HELD (null, with the row latched and `queuedAhead` set) is
   *  ours; a failed post (null, `sendError` on the row) is not. */
  const postLanded = (
    res: DecideResponse | null,
    id: string,
    decision: Decision,
    answers?: Record<string, string>,
  ): void => {
    let own: boolean;
    if (!res) own = permCards.get(id)?.queuedAhead !== undefined;
    else if (!("decision" in res) || res.decision !== decision) own = false;
    else if (!answers) own = true;
    else {
      const kept = res.answers || {};
      const keys = Object.keys(answers);
      own = keys.length === Object.keys(kept).length && keys.every((k) => kept[k] === answers[k]);
    }
    postsLanded.set(id, own);
  };
  /** `postLanded`'s answer, by card id: the latest door call on that card. */
  const postsLanded = new Map<string, boolean>();
  const lastPostLanded = (id: string): boolean => postsLanded.get(id) === true;

  async function decidePermission(
    id: string,
    decision: Decision,
    scope: DecisionScope = "once",
    mode?: SwitchableMode,
  ): Promise<void> {
    const res = await decide({ decision, scope, mode: mode || "" }, id, {});
    // The picker follows what LANDED: "let Claude decide from here" changes the
    // session's permission mode (T:13988-13992). The LIVE mode moves with it —
    // the CLI is in the new mode from this decision on, and the next card must
    // not offer the escalation this one just granted.
    if (res && "mode" in res && res.mode) {
      // "replace", for the reason T:14574-14581 gives at its twin below: this
      // write is a CONSEQUENCE of a decision, not a place anyone navigated to,
      // and it lands behind an await — so the store's first-change push would
      // mint a history entry whose whole content is the mode the session has
      // already switched into, and the Back that undid it would do nothing
      // visible except put the picker back into a mode the CLI has left. The
      // picker's own dropdown still pushes: choosing a mode by hand IS a step.
      setParam({ permission: res.mode }, "replace");
      setPermissionMode(res.mode);
    }
    postLanded(res, id, decision);
  }

  async function answerQuestion(
    id: string,
    answers: Record<string, string[]>,
    custom: Record<string, string> = {},
  ): Promise<void> {
    // `{questionText: "label, label[, typed]"}` — one string per question, the
    // typed "Other" appended LAST (T:14059-14082, D407). `custom` always goes,
    // empty or not, so the backend never has to tell "no Other was used" from
    // "an older page".
    // `Object.fromEntries`, not `{}` + assignment: a question whose text is
    // `__proto__` would otherwise be dropped from the payload AND from the
    // chosen-labels display, which is the case D161 exists for (T:15421,
    // `summaries.ts` `leftoverInput`).
    const wire: Record<string, string> = Object.fromEntries(
      Object.entries(answers).map(([q, picked]) => [q, picked.join(", ")]),
    );
    const res = await decide(
      {
        decision: "allow",
        scope: "once",
        answers: JSON.stringify(wire),
        custom: JSON.stringify(custom || {}),
      },
      id,
      wire,
    );
    postLanded(res, id, "allow", wire);
  }

  async function answerSecret(id: string, value: string | null): Promise<boolean> {
    // The value rides this one request and is not kept: not on the row, not in
    // `optimistic`, not in a log line. A decline sends none.
    const res = await decide(
      value === null
        ? { decision: "secret_decline", scope: "once" }
        : { decision: "secret_save", scope: "once", secret: value },
      id,
      {},
    );
    // Any latched decision is an answer the card can show as its receipt (a
    // late save that lost to a cancel reads "Cancelled"); only a failed
    // request leaves the card open for another try.
    return !!res && "decision" in res && !!res.decision;
  }

  async function decidePlan(id: string, decision: Decision, mode?: SwitchableMode, note = ""): Promise<void> {
    const res = await decide({ decision, scope: "once", mode: mode || "", note }, id, {});
    // Approve always moves the picker off "plan" — to what landed, or "prompt"
    // (T:14548-14580).
    if (res && "decision" in res && res.decision === "allow") {
      const landed: PermissionMode = ("mode" in res && res.mode) || "prompt";
      // T:14580 writes this one with `{history:"replace"}` and spends six lines
      // on why: "The write is a CONSEQUENCE of approving a plan, not a place
      // anyone navigated to, and it lands behind `await runPython` — so the
      // first-change-push rule (D8/PR-3) would otherwise mint a history entry
      // whose whole content is the mode the session already switched into, and
      // the Back that undid it would do nothing visible."
      //
      // Worse than cosmetic here: Back landing on that entry put "plan" back in
      // the picker for a session that had already left plan mode, so the next
      // per-turn spawn re-entered it — the loop T's approval write exists to
      // break, re-created by the history entry.
      setParam({ permission: landed }, "replace");
      // The CLI leaves plan mode the instant it sees the plain allow, so the live
      // mode has to leave it too — otherwise every card for the rest of the run
      // still thinks it is mid-plan and withholds the escalation (T:14548-14580).
      setPermissionMode(landed);
    }
    postLanded(res, id, decision);
  }

  function dismissCard(id: string): void {
    // T:14118 `dismiss` is a real `deny` post that RESOLVES the card — the tool
    // call is BLOCKED until something answers it, and the card is the receipt
    // ("✗ Not answered", T:14126-14140). Filtering the row out instead lost the
    // receipt, and stranded a blocked run with nothing on screen whenever the
    // post failed.
    void decide({ decision: "deny", scope: "once" }, id, {});
  }

  // ---- app_state (T:15804-15837) -----------------------------------------

  async function answerAppState(id: string, block: string): Promise<void> {
    if (disposed) return;
    // The run that ASKED (T:16260 passes the loop's own `run_id`): a respawn in
    // between must not have this snapshot answered at it for a request it never
    // made.
    const runId = state.appState.find((r) => r.id === id)?.runId || activeRun;
    if (!runId || answeredStates.has(id)) return;
    answeredStates.add(id); // claimed before the await: polls overlap
    trim(answeredStates);
    // NO LINE OF THIS PAGE'S OWN (owner E2E R1, 2026-09-10). T appended a
    // "read app state" note at the end of the log when it answered — and the
    // reply kept streaming ABOVE it, so the note trailed the finished answer
    // like a stuck status, and a reload lost it. agent.py now emits the read
    // as a notice segment where it happened (`native=1` on poll/history →
    // `app_reads`), so it streams and restores in place.
    emit({ appState: state.appState.filter((r) => r.id !== id) });
    let res: AppStateResponse | null = null;
    try {
      res = (await run(
        "app_state",
        // A JSON string, not a nested object: params cross into python
        // string-shaped, and never the bare `null` a snapshot can be — agent.py
        // reads a non-dict as a permanent failure (T:15819-15825).
        { run_id: runId, request_id: id, state: block },
      )) as AppStateResponse;
    } catch {
      // The tool call is still blocked, so this has to be retried — un-claim the
      // id and let the next poll (400 ms) have another go.
      answeredStates.delete(id);
      return;
    }
    // A RESOLVED error is the same news as a throw WHEN IT SAYS SO: agent.py
    // flags which of its errors another go could ever help (T:15829-15836).
    if (res && "error" in res && res.error && res.retry) answeredStates.delete(id);
  }

  // ---- history / sessions -------------------------------------------------

  /**
   * ONE EMIT for a restored conversation: turns, and — when the answer names a
   * live run (`_history_live`) — its cards and the mode it is running in, with
   * the adoption gate DOWN in the same frame. The gate exists so the transcript
   * never paints once without its card (see `openSession`); with the card in
   * hand there is nothing left to hold it for. An answer without `live_run`
   * (older server, tests) keeps the gate up and the adopt watch discovers as
   * before. The first poll of the adopted run replays the same rows and
   * `syncPermissions` dedupes them by id.
   *
   * `fromCache` keeps `historyLoading` up: the fetch is still out.
   */
  /**
   * A PRESS ON A ROW THAT NO LONGER EXISTS (Akshil, 2026-09-15). The server
   * used to answer an erased session with the same empty payload a chat that
   * has not written its first row gets, and the page opened a blank
   * conversation with nothing to say why; it marks the erased case `deleted`
   * now, and this is the one place both history roads (`openSession`,
   * `refreshHistory`) turn that into words.
   *
   * ONLY WHEN NOTHING IS LIVE. A run can be in flight for a tombstoned key
   * (erase, then send again), and the answer says so in `live_run`; that run
   * is this chat's and gets adopted like any other, not shouted down.
   *
   * NOT CACHED, and the cached copy GOES: the answer is about a task that is
   * gone, and a warm paint of the destroyed transcript on the next open — this
   * chat was open before it was erased — would show it as if it stood.
   *
   * Returns whether it took the answer.
   */
  function landDeleted(res: HistoryResponse): boolean {
    if (!res.deleted || res.live_run) return false;
    const sid = restoredSid || "";
    deps.historyCache?.delete?.(FILE || "", sid);
    landHistory(res, false);
    // A fact, not a warning: it stays whatever lands below it (D1715).
    reportTrouble(
      troubleFromMessage(
        "This task was deleted. Its conversation is gone; pick another chat or start a new one.",
        false,
        undefined,
        curBackend(),
      ),
      { keep: true },
    );
    return true;
  }

  /** THE LIMIT CARD A RELOAD BRINGS BACK (QA 2026-12-07). A conversation that
   *  ends on the plan-limit row with its window still ahead gets the card the
   *  live chat drew — the reset time and Retry now — not only the red row: a
   *  weekly or monthly limit books no comeback, so the card is the only place
   *  Retry now lives in the chat. `scheduled` is the card's own claim, and
   *  `comebackPending` (the schedule poll) still decides whether it is said.
   *  A per-model limit ("You've hit your Fable limit … Switch to another
   *  model") carries no rejected window and is the limit by its words alone.
   *  Null for every other tail. */
  function limitCardOf(turns: readonly Turn[]): Trouble | null {
    const last = turns[turns.length - 1];
    if (!last || last.role !== "error" || !isPlanLimit(last)) return null;
    const quota = last.quota;
    return {
      ...troubleFromMessage(last.text, false, undefined, curBackend()),
      kind: "limit",
      ...(limitHit(quota) ? { quota, scheduled: comebackWanted(quota, wallClock()) } : {}),
    };
  }

  function landHistory(res: HistoryResponse, fromCache: boolean): void {
    const live = typeof res.live_run === "string";
    if (live) {
      // THE FETCH REPLACES THE WARM PAINT, cards included: `syncPermissions`
      // only adds and updates by id, so a cache paint's card would survive an
      // answer that says the run is over (`live_run: ""`, no rows) and sit
      // there answerable, posting `decide` to a run that has ended (Bugbot, PR
      // #1112). Only the UNDECIDED cards the answer no longer names go: the
      // warm paint's gate is down, so a click can land while the fetch is out,
      // and a verdict that already reached the server must not come back as an
      // open card because this answer was built a moment before it (Bugbot,
      // round 2). `syncPermissions` keeps a landed decision over an incoming
      // row without one, so the decided card survives either way.
      if (!fromCache) {
        const named = new Set((res.permissions || []).map((p) => p && p.id));
        for (const [id, row] of permCards) {
          if (!named.has(id) && !row.decision) permCards.delete(id);
        }
      }
      syncPermissions(
        res.permissions,
        res.live_run || "",
        (res.mode || undefined) as PermissionMode | undefined,
        false,
      );
    }
    // THE LIVE RUN'S UNDRAINED INBOX, ON THE READ A RELOADING CHAT MAKES FIRST.
    //
    // The poll's copy keeps these bubbles up while a page stays open; a page that
    // comes BACK reads `history` before it has a run to poll, and that window is
    // exactly when the reader is looking for the follow-up they typed. Asked only
    // beside `live_run`, which is the field that says whether anything is running
    // at all — and `live_run: ""` publishes the empty list, because nothing is
    // held when nothing is running.
    if (live) landInbox(Array.isArray(res.inbox) ? res.inbox : []);
    noteTaken(res.inbox_taken);
    // THE SESSION'S LAST RUN'S TASKS (SPEC T-1/T-5): a reload shows the panel
    // it left. An empty answer about the run already drawn keeps the list —
    // the poll owns a live run's tasks.
    landHistoryTasks(res);
    // THE HINT THE TRANSCRIPT ENDS ON (`_history`'s walk), so a reload keeps
    // the chip. After `clearTasks()` (openSession ran it before the fetch).
    landWorktreeHint(res.worktree_hint);
    noteBackend(res.backend);
    emit({
      turns: historyToTurns(res),
      transcript: res.transcript ?? null,
      // THE CONTEXT READING TRAVELS WITH THE TRANSCRIPT, `null` included: this
      // payload IS the conversation now on screen, so an answer that carries no
      // reading (a chat whose first reply has not landed, an older server) must
      // take the previous chat's meter down with it rather than leave somebody
      // else's percentage under the box.
      context: res.context ?? null,
      ...(fromCache ? {} : { historyLoading: false }),
      ...(live ? { permissions: permissionRows(), adopting: false } : {}),
    });
    // A PLAN LIMIT STILL ON SCREEN IS OPEN (`limitOpenSid`): the reply that
    // ends it cancels its comebacks, whatever takes the row down first.
    const sid = state.sessionId;
    if (sid && state.turns.some((t) => t.role === "error" && isPlanLimit(t))) limitOpenSid = sid;
    // A live run owns the tail; it reports its own trouble.
    if (!res.live_run) {
      const card = limitCardOf(state.turns);
      const row = state.turns[state.turns.length - 1];
      cardAnchor = card && sid ? { sid, at: (row && row.role === "error" && row.at) || wallClock() / 1000 } : null;
      cardKeeps = false;
      cardSeen = null;
      emit({ trouble: card });
    }
  }

  async function openSession(sessionId: string, opts: { backend?: string } = {}): Promise<void> {
    if (disposed) return;
    // Reuse the `sending` gate: a message sent during the await would be
    // appended first and the older history turns dumped after it (T:17994).
    if (sending) return;
    sending = true;
    const seat = ++sendSeq;
    // LEAVING A CONVERSATION DETACHES FROM ITS LIVE RUN (Bugbot, PR #2097):
    // left attached, `status` stays "running" and a line typed in the arriving
    // chat is routed as a follow-up into the OLD run's inbox. The run keeps
    // going server-side; the arriving session's own live run, if any, is
    // adopted below. Re-opening the SAME session leaves its run alone.
    const leaving = sessionId !== state.sessionId;
    if (leaving) {
      logGen++;
      activeRun = null;
      activeSeat = 0;
      activeTurnKey = null;
    }
    const gen = logGen;
    permCards.clear();
    notedSkills.clear();
    answeredStates.clear();
    notedStates.clear();
    nullStatePolls.clear();
    // THE OTHER ROAD THAT REPLACES THE VISIBLE CONVERSATION (Bugbot 3974975055
    // — see `shownRuns`). The rows about to arrive come from `history`, which
    // knows nothing of this page's run ids, so every recorded "already shown"
    // is about a transcript that is being thrown away. Cleared here rather than
    // relying on the `transcriptGen` bump, because the id an entering reader
    // most needs re-adopted is the one this frame streamed a moment ago.
    shownRuns.clear();
    streamedEnd.clear();
    claimingRuns.clear();
    // Published, not just emptied: the hint under the box belongs to the
    // conversation that is leaving.
    clearQueued();
    clearInbox();
    clearTasks();
    setParam({ session_id: sessionId });
    // The `backend` param is a NEW chat's pick (D18) and names nothing about
    // the conversation arriving, which carries its own agent.
    setParam({ backend: null }, "replace");
    backendSeeded = !!opts.backend;
    emit({
      sessionId,
      ...(leaving ? { status: "idle" as const, runId: null } : {}),
      // The agent belongs to the conversation that is leaving. The ARRIVING
      // one's, when the opener knows it (the row it was opened from), is
      // named at once — so a restore that fails, or is slow, never shows the
      // previous chat's agent or the default's. The fetch below confirms it.
      backend: opts.backend || "",
      historyLoading: true,
      // THE VISIBLE CONVERSATION IS BEING REPLACED, and this counter is how the
      // React side hears about it — T calls `scheduleResetForNewTranscript()`
      // here, in `loadHistory`'s non-refresh branch and nowhere else (T:18000).
      // A counter rather than the session id: the id also changes when the
      // FIRST poll of a brand-new chat reports one (`noteSessionId`), mid-run,
      // and a reset there re-arms the schedule baseline so the next tick
      // silently writes off a scheduled run that fired in the window.
      transcriptGen: state.transcriptGen + 1,
      // Set HERE rather than in `adoptLiveRun`, which this function only
      // reaches after the history round-trip: the gate has to be up before the
      // first frame, or the transcript paints once without the card and the
      // flag arrives too late to have prevented it.
      adopting: true,
      turns: [],
      fork: null,
      forkClamped: false,
      // The meter belongs to the conversation that is leaving. Cleared with the
      // turns rather than left to the fetch, so the window between the two does
      // not show the last chat's fill under an empty log.
      context: null,
      permissions: [],
      autoApproved: {},
      appState: [],
      skills: [],
      trouble: null,
      // A restored conversation has no live run, so the picker's param is the
      // only honest answer until the next poll reports one.
      permissionMode: curPermissionMode(),
      // AND NO RUN OF OURS HAS ENDED IN IT. The stamp belongs to the
      // conversation that is leaving; carried across, it tells the live-watch
      // follower that this page wrote the tail of a transcript it has never
      // written a row into, and the own-echo guard then swallows the first
      // outside turn to arrive (Bugbot, PR #1075). `newChat` clears it through
      // `emptyState`; this is the other way a transcript is replaced.
      ownRunEndedAt: 0,
      // AND THE RUN ID GOES WITH IT, for the same reason and one of its own: the
      // queue's admission names `lastRunId` to be recognised as the caller that
      // owns this folder's live run, and a run belonging to the conversation
      // just closed is not that. `newChat` clears it through `emptyState`.
      lastRunId: null,
    });
    // WHAT THIS PAGE ALREADY KNOWS ABOUT THE CONVERSATION paints before the
    // fetch is even sent: the Tasks wall loaded this chat into a tile, and the
    // Peek opened on that tile is a second controller with nothing of its own.
    // Transcript and cards together, gate down — the fetch below replaces it.
    restoredSid = sessionId;
    const cached = deps.historyCache?.get(FILE || "", sessionId);
    if (cached) {
      landHistory(cached, true);
    }
    try {
      const res = await fetchHistoryVia(sessionId);
      if (logGen !== gen || disposed) return;
      if (res.error) throw new Error(res.error);
      if (landDeleted(res)) return;
      deps.historyCache?.set(FILE || "", sessionId, res);
      landHistory(res, false);
    } catch (err) {
      // A failed restore is not a trouble card in T either — it warns and leaves
      // an empty log (T:18057-18059).
      emit({ historyLoading: false });
      if (typeof console !== "undefined") {
        console.warn("history restore failed:", err instanceof Error ? err.message : err);
      }
    } finally {
      if (sendSeq === seat) sending = false;
    }
    // AND THEN ASK WHETHER THE SESSION IS BUSY. Not awaited: the adoption
    // watch is up to ~3 s of laps and the caller's next step is painting the
    // restored transcript and telling its host it is ready — neither of which
    // should wait on the answer. A `run` already on the URL is `resumeRun`'s
    // job and the `activeRun` guard inside makes the overlap harmless.
    if (!deps.params.get("run")) void adoptLiveRun(sessionId);
  }

  /**
   * IS ANYTHING STILL RUNNING FOR THIS CHAT? (T:17506-17663 `adoptLiveRun`.)
   *
   * A run id lives on the URL, and only there. Opening a conversation from the
   * session list, a folder listing, the cards wall or Peek hands over a
   * `session_id` and nothing else — so a turn that was mid-flight rendered as
   * a finished transcript with no working line, and, the way QA hit it
   * (feedback #25), a tool call blocked on a permission showed "waiting for
   * approval" with NO CARD to answer it, because cards only ever arrive on a
   * poll and nothing was polling.
   *
   * So the session is asked directly. `live_run` matches on the target first
   * and on either of the two ids that can name one chat (the session the run
   * resumed and the one the CLI minted for it — `--fork-session` makes those
   * different), and answers `""` when there is nothing going.
   *
   * PR1's SUBSET, deliberately: this is the WINDOW around opening a chat. The
   * standing watch that adopts a turn started later in the life of the page
   * (T:17553-17663, D415) is PR4.
   *
   * Every guard here is one of T's, and each is a way this can adopt into the
   * wrong transcript:
   *   * `logGen` — the reader went home; nothing on this page is ours.
   *   * `activeRun` — somebody attached already (this call, or the user's own
   *     send). The watch is over, not merely skipped.
   *   * `sending` — the gate is held THIS tick (history still restoring, a send
   *     in flight); look again next lap rather than give up.
   * A failed lookup ends the watch and leaves the transcript exactly as it
   * rendered: a missing working line is a smaller lie than a run adopted onto
   * a conversation this is no longer showing.
   */
  async function adoptLiveRun(sessionId: string, opts: AdoptOptions = {}): Promise<void> {
    if (disposed) return;
    // ONE WATCH AT A TIME. `openSession` starts one for every restore and the
    // boot starts one for the path where `openSession` bailed on the gate, so
    // the ordinary reopen asks twice — two lookups every 400 ms, and two
    // callers that could each reach `resumeRun` for the same id.
    if (adopting) return;
    adopting = true;
    emit({ adoptingRun: true });
    const gen = logGen;
    try {
      await adoptWatch(sessionId, gen, opts);
    } finally {
      adopting = false;
      emit({ adoptingRun: false });
      // THE BACKSTOP, not the ordinary road. Every early exit lands here — a
      // thrown lookup, a disposed controller, a generation bump, the laps
      // running out — so the renderer's gate can never be left up by a watch
      // that simply stopped. The ordinary clears happen earlier and sooner:
      // the first answer with no run in it, and the adopted run's first poll.
      setAdopting(false);
    }
  }

  async function adoptWatch(
    sessionId: string,
    gen: number,
    opts: AdoptOptions,
  ): Promise<void> {
    // ONE LAP is the STANDING WATCH's posture (T:17615): it is re-armed every
    // 5 s and by three events of its own, so laps here would only duplicate a
    // timer that already exists. The open-a-chat window keeps all eight.
    const laps = Math.max(1, opts.laps ?? ADOPT_LAPS);
    for (let tries = 0; tries < laps; tries++) {
      if (tries) await sleep(POLL_MS);
      if (logGen !== gen || disposed) return;
      if (activeRun) return;
      if (sending) continue;
      let live: RunIdResponse | null = null;
      try {
        live = (await run(
          "live_run",
          { file: FILE || "", session_id: sessionId || "" },
        )) as RunIdResponse;
      } catch {
        return;
      }
      // Both can have changed across the await.
      if (logGen !== gen || disposed || activeRun) return;
      const id = live && live.run_id;
      if (!id) {
        // NOTHING IS LIVE, AND THAT IS AN ANSWER — the transcript can paint.
        // The remaining laps exist to catch a run that starts a moment later
        // (a hand-off, another viewer's send), which is not something a first
        // paint should be held for: waiting them out would hide a restored
        // conversation for ~3 s every time it is reopened idle.
        setAdopting(false);
        continue;
      }
      if (sending) continue;
      /**
       * A RUN THIS FRAME ALREADY STREAMED IS NOT ADOPTED AGAIN (Bugbot, this
       * batch). `shownRuns` was being WRITTEN here and never read, which left
       * the half of its own contract undone — "a streamed run is attached,
       * never re-resumed".
       *
       * The window is real and now reliably reachable: `noteChatActivity`
       * announces at both turn boundaries, and at the END one the `busy()` gate
       * is already down, so the tile that ran the turn hears its own poke,
       * `live_run` still answers the id for a few seconds, and this frame
       * re-adopts the reply it just streamed — the done branch strips and
       * rebuilds the turn, bumps `repaired` (a forced scroll) and takes the
       * caret back. The 5 s interval could already hit the same window; the
       * in-document poke (P4-06) only made it certain.
       *
       * `continue`, not `return`: the remaining laps of the open-a-chat window
       * should go on looking for a DIFFERENT id, and the transcript follower
       * below is the coarser fallback for any tail this skips — which is exactly
       * the division of labour `tick` is built on ("run dirs first, always …
       * the transcript is the blinder fallback and only speaks for the turns no
       * run dir can account for").
       */
      // `claimingRuns` beside it for the OTHER half: an attach already in
      // flight for this id (the boot's `?run=`, the schedule poller) owns it
      // until it either attaches or lets go — see the declaration.
      // A shown run is attached again only when a row that OPENS a turn
      // (`turn_at`) sits at or past where this page stopped streaming
      // (`streamedEnd`): the host's wake or send-now line. Trailing rows after
      // the final `result` (rate limits, hooks) are growth, not a turn.
      const newTurn =
        shownRuns.has(id) &&
        typeof live!.turn_at === "number" &&
        live!.turn_at >= (streamedEnd.get(id) ?? Infinity);
      if (newTurn) shownRuns.delete(id);
      if (shownRuns.has(id) || claimingRuns.has(id)) {
        setAdopting(false);
        continue;
      }
      setRunParam(id);
      // `quiet` rides through to the reconciliation: the watch may be adopting a
      // turn whose user line this transcript is already showing (the woken run
      // whose first turn this frame streamed) or one it has never shown (a send
      // made in another tab). Only `resumeRun` can tell those apart.
      await resumeRun(id, { quiet: !!opts.quiet });
      // `resumeRun` resolves at the END of the turn, so a completed call means
      // the run was handled — its own done branch cleared the param. The one
      // call that resolves with the param still reading `id` is a bail on a
      // gate grabbed between these two lines, and only that earns another lap.
      if (deps.params.get("run") !== id) return;
    }
  }

  /**
   * Re-attach to a run id — a `run` param at boot, a run the standing watch
   * found, a scheduled message that just fired. It retries a run dir that is
   * not visible yet, writes off a stale param, and either repairs a finished
   * turn from the probe payload or streams a live one.
   *
   * PR4 completes it (T:17798-17862): `matches` / partial-row stripping,
   * `neverShown`, and the follower's `quiet` / `onScreen` test — all of which
   * exist to reconcile a run this frame never started against turns history
   * already restored.
   */
  /**
   * IS THIS RUN ANOTHER CONVERSATION'S? (`ResumeOptions.ownSession`, boot only.)
   *
   * A run names a conversation twice: `session_id` is the id its OWN turn is
   * in, `resumed_from` the one it continued. Either matching is ownership —
   * a follow-up that has not spoken yet has only the second, and a backend
   * that mints a new id on resume has only the second for good.
   *
   * NEITHER matching is the other case, and it does not wait for the run to
   * name itself: a run that did not resume this session cannot turn out to BE
   * it, because the session on the URL was learned from a poll that had
   * already written the name down. So an unnamed run (a Copilot or Codex run
   * in its first seconds) is decided here too, before its message or its id
   * can land in this transcript.
   *
   * An older agent.py sends no `resumed_from`; then only a NAMED mismatch is
   * proof, which is the rule this guard shipped with.
   */
  const foreignRun = (own: string | undefined, poll: PollResponse): boolean => {
    if (!own) return false;
    const sid = String(poll.session_id || "");
    if (sid === own || poll.resumed_from === own) return false;
    return sid ? true : poll.resumed_from !== undefined;
  };

  async function resumeRun(runId: string, opts: ResumeOptions = {}): Promise<void> {
    if (disposed) return;
    try {
      await resumeAttach(runId, opts);
    } finally {
      // THE ADOPTION GATE COMES DOWN ON EVERY ROAD OUT OF HERE (Bugbot PR
      // #1061). `openSession` raises `adopting` before the first frame, and on
      // the URL-`run` road NOTHING else lowers it: `adoptLiveRun` is skipped
      // (that is `resumeRun`'s job) and only a live `pollLoop`'s first poll
      // clears the flag. So every exit that never reaches the loop — a stale
      // param, a run that finished while the frame was away, a bail on the
      // send gate, a thrown probe — used to return with the gate still up,
      // and the transcript kept `is-settling` (`visibility: hidden`) for the
      // life of the page: a restored conversation, rendered and invisible.
      //
      // Idempotent and cheap: `setAdopting` only emits on a real change, so
      // the ordinary live road (where the first poll already cleared it) pays
      // nothing here.
      setAdopting(false);
      // AND THE CARET GOES BACK IN THE BOX, on every road out (T:17866 —
      // `focusBox(box)` in T's own `finally`). Boot's `?run=` was covered
      // incidentally by the composer's `autoFocus`; an adoption mid-session and
      // a scheduled attach were not, and a reader who was handed a streaming
      // reply then had to click to answer it (P4-17).
      if (!disposed) deps.focusComposer?.();
    }
  }

  async function resumeAttach(runId: string, opts: ResumeOptions): Promise<void> {
    if (sending) return;
    const neverShown = !!opts.neverShown;
    const quiet = !!opts.quiet;
    /**
     * OPT-IN, AND ONLY BOOT OPTS IN (T:17749, 17776-17786). PR1 retried
     * unconditionally, which is right for the case the retry exists for — "a
     * frame handed a run id by its EMBEDDER can boot before the freshly created
     * run dir is visible to the agent" — and wrong for the two roads that
     * arrive here with an id nobody typed: the standing watch and the schedule
     * poller. Those ids come from `live_run`, so a "not visible yet" answer is
     * not a race with a spawn, it is a run that has since been PRUNED — and
     * waiting it out cost 5 × 700 ms inside the `sending` gate, during which
     * the composer refuses a send and the watch cannot lap.
     *
     * Keyed on the flags those roads already carry (`quiet` from `adoptWatch`,
     * `neverShown` from the scheduled attach), so nothing new has to be
     * threaded and an explicit `retryUnknown` still wins either way. Boot's
     * `?run=` carries neither flag and keeps the retry (P4-18).
     */
    const retryUnknown = opts.retryUnknown ?? !(quiet || neverShown);
    sending = true;
    const seat = ++sendSeq;
    const gen = logGen;
    /** WHICH TRANSCRIPT THIS ATTACH IS WRITING INTO, for the `ownRunEndedAt`
     *  stamp below — the same guard `pollLoop` takes, for the same reason: the
     *  stamp is a fact about ROWS, so an attach whose conversation is gone has
     *  nothing to say about the one that replaced it. */
    const tGen = state.transcriptGen;
    // Past the gate this run is ours to TRY, which is not the same as ours to
    // have shown (batch review F1). The claim keeps every other road off the id
    // for the length of the attempt (Bugbot PR #1075) and is released in the
    // `finally` below, so an attempt that ends without attaching — a thrown
    // probe, a stale id — leaves the run adoptable on the watch's next lap.
    // Tagged with this attach's seat so only this attach can let it go.
    if (runId) claimingRuns.set(runId, seat);
    try {
      let probe = (await run("poll", { run_id: runId, file: FILE || "", native: "1", queue: queueEnabled() ? "1" : "0" })) as
        | PollResponse
        | { error: string; done: true };
      if (logGen !== gen || disposed) return;
      // A frame handed a run id by its EMBEDDER can boot before the freshly
      // created run dir is visible to the agent — a race, not a stale bookmark.
      // A few short retries tell the two apart (T:17777-17787).
      for (
        let i = 0;
        retryUnknown &&
        i < UNKNOWN_RUN_RETRIES &&
        (probe as { error?: string }).error === "unknown run_id";
        i++
      ) {
        await sleep(UNKNOWN_RUN_RETRY_MS);
        probe = (await run("poll", { run_id: runId, file: FILE || "", native: "1", queue: queueEnabled() ? "1" : "0" })) as
          | PollResponse
          | { error: string; done: true };
        if (logGen !== gen || disposed) return;
      }
      if (isUnknownRun((probe as { error?: string }).error)) {
        // Stale param — nothing to attach to (T:17788-17796). NOT `onRunEnded`:
        // no run of this frame's ended here, so the checkpoint chain is exactly
        // as fresh as it was. T's own branch calls `annResolveSent()` and
        // nothing else (T:17792 vs 17812-17814); the annotations still have to
        // be handed back, because a bookmarked mid-run URL is the one road on
        // which they would otherwise be stranded `sent` forever.
        clearRunParam();
        deps.onRunAbandoned?.();
        // A CARD ONLY FOR AN ID THE CALLER SUPPLIED (T:17787-17795, P4-05). The
        // card is right for a bookmarked mid-run URL — the reader put that id
        // there and is owed an answer about it. The same road is taken by the
        // standing watch and the schedule poller, whose ids come from
        // `live_run`: the run ends and its dir is pruned before the probe
        // lands, and a reader who touched NOTHING got "That turn is no longer
        // running" over a healthy transcript. T recovered from those in
        // silence, and the flags those roads already carry are the difference.
        if (!quiet && !neverShown) {
          reportTrouble(troubleOf("unknown-run", String((probe as { error?: string }).error)));
        }
        return;
      }
      // AND HERE THE RUN IS GENUINELY OURS (batch review F1). Past the stale-id
      // branch every road on either streams the turn through `pollLoop` or
      // repairs it from this payload, so the id is one this transcript shows
      // and the schedule poller must never re-attach to it. Marked at this one
      // point rather than in each of the branches below, so no reconciliation
      // road can be added later that forgets to.
      const poll = probe as PollResponse;
      // ANOTHER CONVERSATION'S RUN (`ResumeOptions.ownSession`): the param
      // outlived the chat it belonged to. Dropped like a stale one — never
      // adopted over the session this mount restored — and quietly: the
      // reader asked for THIS chat and got it; there is nothing to report.
      if (foreignRun(opts.ownSession, poll)) {
        clearRunParam();
        deps.onRunAbandoned?.();
        return;
      }
      if (runId) shownRuns.add(runId);
      if (poll.session_id) noteSessionId(String(poll.session_id));
      if (Array.isArray(poll.tasks) && poll.tasks.length) publishTasks(poll.tasks, runId || null);
      const probeMsg = stripBlocks(poll.message || "");
      // A scheduler-started opener: the server wrote it as an inbox entry with
      // its own uuid and the wire text (pane-shot block included). Draw it
      // with both, or it also stands in the queued strip and loses its image.
      const probeRaw = poll.message || undefined;
      const openerId = typeof poll.message_uuid === "string" ? poll.message_uuid : "";
      const probeClientId =
        openerId ||
        (Array.isArray(poll.inbox) ? poll.inbox : state.inbox).find(
          (r) => r && r.uuid && inboxKey(r.text) === probeMsg,
        )?.uuid ||
        undefined;
      /**
       * IS THIS BUBBLE THE RUN'S OPENING LINE BY ID? The transcript turn carries
       * the opener's inbox entry id as its uuid, and a bubble this page drew
       * carries it as `clientId`. Words alone cannot say it for a slash command:
       * the transcript rebuilds that line from the CLI's own record, which drops
       * the whitespace typed after the command name (`_slash_turn_text`).
       */
      const isOpenerById = (u: UserTurn) =>
        !!openerId && (u.uuid === openerId || u.clientId === openerId || !!u.aliases?.includes(openerId));
      const addOpener = () => addUser(probeMsg, probeRaw, undefined, false, undefined, probeClientId);
      const users = state.turns.filter((t): t is UserTurn => t.role === "user");
      const lastUser = users.length ? users[users.length - 1] : null;
      /**
       * IS THE LAST BUBBLE THIS RUN'S OWN LINE? (T:17809-17810.)
       *
       * A marker-only message never counts as a match: every such send collapses
       * to the same text, so it cannot identify a specific turn — and a false
       * match trims another turn's assistant rows. Worst case for refusing is a
       * duplicated marker row, which is harmless by comparison.
       *
       * `neverShown` first: with it, identical text is a COINCIDENCE (the same
       * prompt sent twice), never this run's own line, so no match is legitimate.
       */
      const matches =
        !neverShown &&
        !!lastUser &&
        (isOpenerById(lastUser) || (!isMarkerOnly(probeMsg) && lastUser.text === probeMsg));
      /**
       * `matches` asks the question of the LAST bubble only, because it also
       * decides whether to STRIP rows. `onScreen` only decides whether to PRINT,
       * so it may look at the whole transcript — and a message the user sent
       * twice reads as already-shown and prints nothing, which is the safe
       * direction and the same coincidence `matches` refuses to resolve
       * (T:17765-17766).
       */
      const onScreen = (msg: string) => !!msg && users.some((u) => isOpenerById(u) || u.text === msg);
      /**
       * IS THIS RUN'S TURN NEWS TO THIS TRANSCRIPT? (Bugbot PR #1075, second
       * pass.)
       *
       * `neverShown` is the CALLER'S BELIEF, not a fact about the log: the
       * schedule poller sets it for any id missing from `shownRuns`, and the
       * standing watch's own `refreshHistory` can have pulled that very turn in
       * from the transcript without ever touching `shownRuns` — `history` rows
       * carry no run id (`HistoryUserTurn` is text + uuid), so there is nothing
       * for a refresh to record. A short scheduled run therefore lands on
       * screen at the 5 s refresh and is attached again at the 15 s tick.
       *
       * So `neverShown` takes the SAME `onScreen` test the `quiet` follower
       * takes: append only what the transcript is not already showing. The two
       * flags differ in what they claim (a turn this frame never rendered vs. a
       * turn made in another tab), never in that question.
       */
      const unseen = (neverShown || quiet) && !!probeMsg && !onScreen(probeMsg);
      /** Already on screen and the caller is one of the two that must not
       *  double it up: print no USER LINE at all (the failure below is a
       *  separate question — see `errorShown`). */
      const shownAlready = (neverShown || quiet) && onScreen(probeMsg);
      /**
       * IS THIS FAILURE ALREADY IN THE TRANSCRIPT? (Bugbot PR #1075, third
       * pass.)
       *
       * The prompt and the failure arrive on screen by DIFFERENT roads, so
       * "the turn is already shown" cannot answer for both: `refreshHistory`
       * renders whatever rows the transcript file holds, while `poll.error` is
       * the RUN DIR's verdict — a CLI that died before it could write a row
       * leaves the prompt on screen and no failure anywhere. Asking the log
       * for the error text itself is therefore the only test that tells the
       * two apart, and it is exact: `historyToTurns` maps a transcript
       * `error` row to `text` verbatim, the same string `addError` would
       * classify.
       */
      const errorShown = (msg: string) =>
        !!msg && state.turns.some((t) => t.role === "error" && t.text === msg);
      /**
       * HAS THE AGENT'S POLL CURSOR ALREADY LEFT THIS RUN'S FIRST REPLY?
       *
       * `poll.window` is the byte offset in `out.jsonl` the payload opens at,
       * and `_read_current_turn` advances it to "the start of the newest row
       * that is provably a fresh, user-authored turn" — so anything above zero
       * means at least one reply in this run has CLOSED and is no longer in any
       * payload. A run is a whole SESSION now (one `claude`, many turns), which
       * is how a page can attach to one whose earlier turns it is already
       * showing.
       *
       * Absent on an older agent.py, and read as zero: the conservative
       * direction, because zero is exactly today's behaviour.
       */
      // Under the flag only: the moved-window road exists for a follow-up that
      // queued behind a live turn; flag off, re-attach is main's strip+append.
      const windowMoved = queueEnabled() && (poll.window ?? 0) > 0;
      /**
       * Drop the partial assistant rows under a matched user line: `pollLoop`
       * re-streams the whole turn, and the done branch re-renders it from the
       * probe payload (T:17831 / 17857).
       *
       * …AND ONLY WHILE THE WINDOW STILL HOLDS THAT TURN (browser QA round 2,
       * 2026-09-12). The whole premise is "what is stripped is re-rendered from
       * this payload", and `matches` cannot carry it: `poll.message` is the
       * run's ORIGINAL first message, so a run that has since absorbed a
       * scheduler follow-up still matches the user line it opened with — while
       * its window has moved on to the FOLLOW-UP's reply, which answers a
       * different line entirely.
       *
       * That is the shape QA hit: a chat adopted by `openSession` after its
       * leader ran (history = the leader's line + "SECOND"), then a queued
       * follower dispatched into the same host. The probe matched the leader's
       * line, stripped "SECOND", and the loop then streamed only "THIRD" —
       * the earlier reply gone from the live DOM and brought back by a reload,
       * because the JSONL had it all along.
       *
       * So a moved window APPENDS instead: the rows on screen are history's,
       * this payload never contained them, and nothing here is entitled to
       * throw away rows it cannot put back.
       */
      const stripAfterLastUser = () => {
        if (!lastUser) return;
        if (windowMoved) return;
        const cut = state.turns.findIndex((t) => t.key === lastUser.key);
        if (cut >= 0 && cut < state.turns.length - 1) {
          emit({ turns: state.turns.slice(0, cut + 1) });
        }
      };
      /**
       * …AND A MOVED WINDOW DOES NOT APPEND UNDER THAT LINE EITHER (round-3
       * review, 2026-09-12).
       *
       * Refusing to STRIP was only half of it. `matches` compares the last
       * bubble against `poll.message`, the run's FIRST message, so the run that
       * absorbed a scheduler follow-up matches the LEADER'S line — and the
       * payload above a moved cursor is the FOLLOW-UP'S reply. Appending it
       * where the match points files "THIRD" under the prompt that produced
       * "SECOND": an orphan reply whose own user line is nowhere on screen, and
       * a reload that silently rearranges the conversation.
       *
       * The transcript already holds both rows — the follow-up's prompt and its
       * answer — because `_history` reads the same JSONL the cursor moved
       * through. So a moved window asks the source of truth instead of
       * guessing: refresh, and let the file put the turn on screen in its own
       * order. Nothing here has to reconstruct a seam it cannot see.
       *
       * `refreshHistory` refuses to draw over a send in flight, and THIS attach
       * is that send, so the seat is let go here rather than only in the
       * `finally` — which takes the same test and is idempotent.
       */
      const refreshFromTranscript = async (): Promise<boolean> => {
        const sid = state.sessionId;
        if (!sid) return false;
        if (sendSeq === seat) sending = false;
        const before = state.turns;
        await refreshHistory(sid);
        // A refresh that failed leaves the transcript exactly as it rendered
        // (it warns and returns), and that is not news to scroll to.
        return state.turns !== before;
      };
      /**
       * The partial rows a refresh brought in under the FOLLOW-UP'S own line —
       * the ones `pollLoop` is about to re-render from the window it was handed,
       * and the reason the unmoved road strips at all.
       *
       * Anchored on the line the refresh put there, never on `lastUser` (which
       * was read before it), and only when that line is NOT the one that
       * matched: a transcript whose follow-up row has not been flushed yet would
       * otherwise have this strip delete the reply above it all over again,
       * which is the whole defect. Refusing costs a duplicated partial that the
       * next refresh tidies; stripping wrongly costs a reply.
       */
      const stripUnderRefreshedUser = () => {
        const rows = state.turns.filter((t): t is UserTurn => t.role === "user");
        const tail = rows.length ? rows[rows.length - 1]! : null;
        if (!tail || isOpenerById(tail) || tail.text === probeMsg) return;
        const cut = state.turns.findIndex((t) => t.key === tail.key);
        if (cut >= 0 && cut < state.turns.length - 1) {
          emit({ turns: state.turns.slice(0, cut + 1) });
        }
      };
      /** The assistant rows the probe payload carries. A `poll` response holds
       *  the turn's SEGMENTS too, so a run that finished while this frame was
       *  away keeps its whole tool timeline rather than losing it until the next
       *  history restore (T:17827-17835). */
      const probeSpans = Array.isArray(poll.turn_breaks) ? poll.turn_breaks : [];
      const probeSegs = Array.isArray(poll.segments) ? poll.segments : [];
      const probeText = poll.text || "";
      const addAssistantFromProbe = () => {
        // SEAMS APPLY TO A REPAIR TOO. A run that absorbed a follow-up and then
        // finished with no frame attached is TWO replies in one window
        // (`turn_breaks`), and one `pollBody` over the lot merged them into a
        // single bubble — the same defect `pollLoop`'s own done branch already
        // slices for. Sliced HERE rather than at the call sites so every repair
        // road (matched, appended, watched) gets it the once.
        for (let j = 0; j <= probeSpans.length; j++) {
          const from = j === 0 ? { segments: 0, text: 0 } : probeSpans[j - 1]!;
          const to = j < probeSpans.length ? probeSpans[j]! : null;
          const view = pollBody(
            to ? probeSegs.slice(from.segments, to.segments) : probeSegs.slice(from.segments),
            to ? probeText.slice(from.text, to.text) : probeText.slice(from.text),
            ++cardSeq,
          );
          if (view.mode === "empty") continue;
          pushTurn({
            role: "assistant",
            key: nextKey("a"),
            text: view.mode === "segments" ? view.view.tailText || "" : view.text,
            ...(view.mode === "segments" ? { segments: view.view.rows.map((r) => r.seg) } : {}),
            ...(j > 0 ? { followup: j } : {}),
          });
        }
      };
      if (poll.done) {
        // Run finished with no frame attached: repair only what the restored
        // transcript can provably be missing (T:17812-17855).
        clearRunParam();
        /**
         * AND THE REPAIR IS A TURN BOUNDARY THIS FRAME OWNS (Bugbot 3975677791).
         *
         * `pollLoop`'s `finally` stamps `ownRunEndedAt` and this road never did
         * — so a run reconciled here left the watermark at whatever it was
         * before (0 on a fresh mount), and `followDecision`'s own-echo guard
         * (`probe.mtime > ownEnd`) then read the rows THIS repair had just
         * accounted for as somebody else's turn and raised the external working
         * line over them. Same guard as `pollLoop`'s, and stamped on every exit
         * from this branch: the error roads append rows too, and a repair that
         * reconciled to "already on screen" has still just established that the
         * run is over.
         */
        const stampOwnEnd = () => {
          if (logGen === gen && state.transcriptGen === tGen) emit({ ownRunEndedAt: now() });
        };
        // The run this frame missed still handled its notes, and may have edited
        // the file while we were away (`annResolveSent` / `snapInvalidate`).
        // Same rule as `pollLoop`'s done branch: this payload is a done poll
        // too, and `tasks_pending` says the host is still running work.
        if (poll.tasks_pending && runId) {
          watchHostTasks(runId);
          // …and that work can still raise a card nobody would see (`cardWatch`)
          // — a reload while a backgrounded subagent runs lands exactly here.
          void cardWatch(runId, gen, tGen);
        } else endRunTasks(runId || null);
        deps.onRunEnded?.();
        /**
         * DID THIS REPAIR ACTUALLY PUT ROWS ON SCREEN? (Bugbot 3974939169 and
         * 3974975062, batch review F9.)
         *
         * The nonce below is an UNCONDITIONAL scroll-to-bottom in the renderer,
         * and it was bumped on one road only — the success one, whether or not
         * that road appended anything. Both halves of that were wrong:
         *
         *  * the error branches append a user line and a failure in one commit
         *    and then returned WITHOUT bumping, so a reader who had scrolled up
         *    never saw a failed scheduled or adopted turn land at all;
         *  * the success branch bumped even when `matches` and `unseen` were
         *    both false and nothing was added — the `shownAlready` case, or a
         *    probe with no `probeMsg`. Native reaches that on roads T does not
         *    (the quiet standing watch after a 5 s `refreshHistory` has already
         *    drawn the turn), so a reader who had scrolled up was yanked to the
         *    bottom for no new content.
         *
         * So the flag, not the road: every branch that appends says so, and the
         * nonce is bumped exactly when there is something to scroll to. T's own
         * call is equally unconditional (T:17851) but cannot reach the no-op
         * case, so this is parity with its behaviour rather than its spelling.
         */
        let appended = false;
        // A LIMIT HIT REPAIRED OFF-FRAME IS STILL A LIMIT HIT (Bugbot #1107):
        // the same card with the reset time, the same scheduled comeback. The
        // three branches below only decide whether a user line is needed
        // first; the error itself goes through here.
        const probeQuota = poll.quota;
        const reportProbeError = (message: string) => {
          if (limitHit(probeQuota) && scheduleComeback(runId, message, probeQuota)) return;
          addError(message);
        };
        // A STOP IS NOT A FAILURE, HOWEVER THIS FRAME CAUGHT UP WITH IT (Akshil,
        // 2026-10-12: a reload moments after Stop on a fresh chat drew the
        // run's "Stopped before the first reply." as a red error AND a
        // "Something went wrong" card). `pollLoop` already routes its own end
        // through `runEnding`, which swallows the error when `cancelled` says
        // the reader asked for it; this road — a run the frame missed — filed
        // `poll.error` as trouble without asking. Same rule here: the stop's
        // note, the transcript's rows, no error. The file may not carry the
        // prompt yet (the interrupt is still on its way to the CLI); the 5 s
        // history refresh brings it in with the marker.
        const stopped = runEnding(poll, false);
        if (poll.error && !stopped.error) {
          if (await refreshFromTranscript()) appended = true;
          // A restored history records a mid-reply stop as `stopped` on the
          // last assistant turn (drawn as the same "Stopped." line), not as a
          // note row — either one means the line is already on screen.
          // THIS RUN'S prompt, not any user turn — and not an EARLIER row that
          // happens to carry the same words (a repeated message): that one is
          // the last prompt in the file only while this run's has not landed,
          // and then a finished reply follows it. Compared whitespace-
          // normalised so an attachment/spacing difference cannot re-add a
          // duplicate on every pass. A run whose window has moved (`poll.window`
          // > 0) is past its first message — `poll.message` is that first one —
          // so its prompt is simply the last user row and none is ever added.
          const norm = (x: string) => x.trim().replace(/\s+/g, " ");
          const ownMsg = (poll.window ?? 0) > 0 ? "" : norm(probeMsg);
          const ownPromptAt = (): number => {
            let at = -1;
            state.turns.forEach((t, i) => {
              if (t.role === "user" && !isInterruptMark(t.text)) at = i;
            });
            if (at < 0) return -1;
            if (!ownMsg) return at;
            const prompt = state.turns[at] as UserTurn;
            if (!isOpenerById(prompt) && norm(prompt.text) !== ownMsg) return -1;
            const after = state.turns.slice(at + 1);
            // The CLI's marker after the prompt IS the stop: whatever reply
            // sits between them was cut by it (history flags `stopped` only
            // on the final turn, which the marker row is not).
            if (after.some((t) => t.role === "user" && isInterruptMark(t.text))) return at;
            const replies = after.filter((t) => t.role === "assistant");
            const lastReply = replies[replies.length - 1];
            return lastReply && !lastReply.stopped ? -1 : at;
          };
          // The stop's own line is already in the file: the CLI's marker row
          // ("Interrupted by you") after the prompt, or `stopped` on the last
          // reply. A restored history records a mid-reply stop the second way,
          // not as a note row.
          const stopInFile = (): boolean => {
            const at = ownPromptAt();
            const after = at >= 0 ? state.turns.slice(at + 1) : [];
            const last = state.turns[state.turns.length - 1];
            return (
              after.some((t) => t.role === "user" && isInterruptMark(t.text)) ||
              (!!last && last.role === "assistant" && !!last.stopped)
            );
          };
          const noteShown = () =>
            !!stopped.note && state.turns.some((t) => t.role === "note" && t.text === stopped.note);
          // THE READER'S OWN WORDS, NOW. A stop pressed before the first turn
          // opened holds its interrupt until the CLI has the prompt, and the
          // CLI writes prompt + marker to the file only then — on a slow
          // start (hooks, MCP servers) that is many seconds. A reload inside
          // that window found an empty file and drew nothing (Akshil,
          // 2026-10-12). The run knows the prompt (`poll.message`), so it goes
          // up the way the `unseen` branch below puts it, with the note under
          // it; the file's own rows replace both once they land.
          if (ownMsg && ownPromptAt() < 0) {
            addOpener();
            appended = true;
          }
          if (stopped.note && !noteShown() && !stopInFile()) {
            addNote(stopped.note, "⏹");
            appended = true;
          }
          if (appended) emit({ repaired: state.repaired + 1 });
          stampOwnEnd();
          // …and the file is re-read until it has them. Each read is
          // `refreshHistory`, which keeps an optimistic screen over an empty
          // file while the run is live and refuses to overwrite a newer
          // transcript. Bounded like the server's own wait for the first turn
          // (30 s). Done only when the file carries the prompt (with its
          // transcript uuid) AND the stop itself: the echo lands BEFORE the
          // marker, and a prompt-only read replaces the optimistic rows, so
          // the note is put back until the marker is there.
          const fileHasStop = () => {
            const at = ownPromptAt();
            return at >= 0 && !!(state.turns[at] as UserTurn).uuid && stopInFile();
          };
          if (!fileHasStop()) {
            // The loop belongs to THIS chat: a session switch bumps
            // `transcriptGen` (not `logGen`), a new send raises `sending`.
            const loopTGen = state.transcriptGen;
            const loopSid = state.sessionId;
            const same = () =>
              logGen === gen &&
              !disposed &&
              !activeRun &&
              !sending &&
              state.transcriptGen === loopTGen &&
              state.sessionId === loopSid;
            void (async () => {
              for (let i = 0; i < 20; i++) {
                await sleep(1500);
                if (!same()) return;
                await refreshFromTranscript();
                if (!same() || fileHasStop()) return;
                // The read replaced the optimistic rows with a file that does
                // not have them yet (an older session's rows, a prompt-only
                // echo): put back what is still missing, prompt first.
                if (ownMsg && ownPromptAt() < 0) addOpener();
                if (stopped.note && !noteShown() && !stopInFile()) addNote(stopped.note, "⏹");
              }
            })();
          }
          return;
        }
        if (poll.error) {
          if (matches && windowMoved) {
            // A FAILED FOLLOW-UP HANGS UNDER ITS OWN LINE (round-4 review,
            // 2026-09-12). `matches` compares the last bubble against
            // `poll.message` — the run's FIRST message — so a run that absorbed
            // a scheduler follow-up matches the LEADER'S line while the payload
            // above a moved cursor belongs to the follow-up. The success path
            // below already answers that by asking the transcript
            // (`refreshFromTranscript`); the error path did not, and filed the
            // failure under the prompt that produced the reply ABOVE it — an
            // error blamed on the wrong message, and the follow-up's own prompt
            // still nowhere on screen.
            //
            // Same repair, same order: refresh first so the file puts the
            // follow-up's line where it belongs, THEN append the failure, which
            // lands under that line because it is now the last one. And only if
            // the transcript is not already carrying the failure itself
            // (`errorShown`, the rule the `shownAlready` branch below spells
            // out): a refresh that brought an `error` row in with the prompt has
            // said it already.
            if (await refreshFromTranscript()) appended = true;
            if (!errorShown(poll.error)) {
              reportProbeError(poll.error);
              appended = true;
            }
          } else if (matches || !users.length) {
            reportProbeError(poll.error);
            appended = true;
          } else if (unseen) {
            // The turn is not on screen and never was, so the failure needs its
            // own user line to hang under — otherwise the error reads as
            // belonging to whatever the reader last said.
            //
            // `quiet && !onScreen` IS THE SAME CASE AS THE SUCCESS PATH BELOW
            // (Bugbot PR #1075): the standing watch adopts `quiet: true`, so a
            // turn made in another tab that FAILED took neither this branch nor
            // that one and was discarded outright — while its succeeding twin
            // was appended. A failed turn is news in exactly the same way.
            //
            // Gated on `probeMsg` (inside `unseen`), mirroring the success
            // branch: the message is the whole of the evidence about what this
            // transcript is already showing, so with none there is no turn to
            // append and neither flag has anything to be quiet about.
            addOpener();
            reportProbeError(poll.error);
            appended = true;
          } else if (shownAlready && !errorShown(poll.error)) {
            // THE PROMPT IS UP AND THE FAILURE IS NOT (Bugbot PR #1075, third
            // pass). `unseen` above asks whether the TURN is news, and it is
            // the wrong question for a failed run: the two-clock race this
            // code already guards for successful turns — the 5 s
            // `refreshHistory` pulls the prompt in from the transcript, the
            // 15 s watch then attaches the same id — leaves a scheduled or
            // adopted run's error with nowhere to go, because the turn no
            // longer counts as unseen. So the failure is printed on its own,
            // under the line that is already there, and only `errorShown`
            // stops it: if the transcript happened to carry the failure too,
            // the row is there and there is nothing to add.
            reportProbeError(poll.error);
            appended = true;
          }
          // A FAILED TURN IS NEWS TOO (Bugbot 3974939169): same nonce, same
          // reason — one commit, no `running` edge to hang a settle-scroll off.
          if (appended) emit({ repaired: state.repaired + 1 });
          stampOwnEnd();
          return;
        }
        if (matches && !windowMoved) {
          stripAfterLastUser();
          addAssistantFromProbe();
          appended = true;
        } else if (matches) {
          // THE MATCH POINTS AT A LINE THIS PAYLOAD NO LONGER ANSWERS (see
          // `refreshFromTranscript`). The run is over, so the JSONL holds the
          // follow-up's prompt AND its reply: the refresh renders both, in the
          // file's own order, and nothing is appended under the leader's line.
          if (await refreshFromTranscript()) appended = true;
        } else if ((!users.length && probeMsg) || unseen) {
          // Appended, never matched: the log is empty, or the turn is genuinely
          // `unseen` — a scheduled send that fired and finished between polls,
          // or a turn made in another tab this transcript has never shown. A
          // SHORT turn is over before the watch's first look, and dropping it
          // silently was the whole of the second tab's remaining complaint
          // (D415); appending one the refresh had already pulled in was the
          // duplicate on the other side of it (Bugbot PR #1075).
          addOpener();
          addAssistantFromProbe();
          appended = true;
        }
        // AND THE WINDOW IS NOW ON SCREEN, so the next send's loop does not
        // type it a second time (see `landedWindow`). This is the reload road
        // into exactly the R4-3 shape: a finished run, repaired here, then a
        // follow-up into the host that is still holding it open.
        landedWindow = { runId, segments: probeSegs.length, text: probeText };
        // The same "a reply landed" fact as `pollLoop`'s done branch, on the
        // road a comeback takes when it finished while this frame was away:
        // the red rows are over, and a limit's comeback is spent.
        // ONLY A REPLY THIS PROBE PUT AT THE TAIL (`appended`) is below the
        // open limit: one already on screen — an earlier run's, named by a
        // stale `?run=` — proves nothing about the window, and cancelling
        // the newer limit's comeback on it left the chat stuck (CodeRabbit
        // #3062).
        if (appended && (probeText.trim() || probeSegs.length)) replyLanded();
        // A REPAIR IS NEWS THAT HAS TO BE SCROLLED TO (T:17851, P4-10). T calls
        // `scrollBottom()` here unconditionally, and the reason it must be
        // unconditional is that a repair has no `running` → `idle` edge for the
        // settle-scroll to hang off: it appends a whole turn in one commit. So
        // a reader who had scrolled up — which is exactly the reader who came
        // back to a run that finished while the frame was away — saw nothing
        // appear at all. The renderer reads this nonce beside its own
        // follow-tail effect.
        //
        // Gated on `appended` (see above): a repair that reconciled to "already
        // on screen" has nothing to scroll TO, and the scroll would only be a
        // reader losing their place.
        if (appended) emit({ repaired: state.repaired + 1 });
        stampOwnEnd();
        return;
      }
      if (matches && !windowMoved) {
        // In flight and this turn's user line is on screen: keep it, drop the
        // partial assistant rows.
        stripAfterLastUser();
      } else if (matches) {
        // In flight, and the cursor has already left the line that matched: the
        // reply `pollLoop` is about to stream answers a follow-up whose prompt
        // is in the JSONL and not on screen. Refresh first — the file supplies
        // that prompt and everything before it — then drop the partial rows
        // beneath it, which is exactly what the loop re-renders.
        if (await refreshFromTranscript()) stripUnderRefreshedUser();
      } else if (probeMsg && !onScreen(probeMsg)) {
        addOpener();
      } else if (probeMsg && !shownAlready) {
        // THE OPENING LINE IS ON SCREEN BUT IS NOT THE LAST ONE, on a plain
        // re-attach (neither `neverShown` nor `quiet`, so `shownAlready` is
        // false). `poll.message` is the run's FIRST message, and a run that
        // folded a note mid-turn, or queued a second turn behind the first,
        // has a later last bubble — so `matches` refuses it. Typing the line
        // again was a duplicate bubble, and `pollLoop` then replayed the
        // window from offset 0 under the newest reply. The line is up: let the
        // transcript supply whatever followed it, and mark the window as
        // landed so the loop renders only what streams from here on. Not
        // `stripUnderRefreshedUser`: that exists so the loop can re-render the
        // stripped rows, and this loop is told not to.
        await refreshFromTranscript();
        landedWindow = { runId, segments: probeSegs.length, text: probeText };
      }
      sending = false; // pollLoop is not gated on it, and follow-ups need it free
      await pollLoop(runId, gen);
    } catch (err) {
      // A THROWN PROBE IS A TROUBLE CARD, not an unhandled rejection. Every
      // road in here is reached as a bare `void` (the boot's, `adoptWatch`'s,
      // the schedule watcher's), so without this a re-attach that failed — the
      // server gone between mount and the probe — died silently and the reader
      // was left looking at a restored transcript with no run and no
      // explanation. T warns in exactly this place (T:17862-17865); a card is
      // the native surface for it, and it supersedes the bare warn.
      //
      // ON THE ROADS NOBODY ASKED FOR, IT STAYS A WARN (P4-05, batch review
      // F2). Same predicate as the `unknown run_id` branch above, and for the
      // same reason: `quiet` (the standing watch) and `neverShown` (the
      // schedule poller) are ids that came from `live_run`, not from a reader.
      // A dropped socket, a server restart, a sleep/wake — any of which make
      // one `poll` reject — painted a trouble card over a healthy transcript
      // for somebody who touched nothing, which is the exact symptom P4-05
      // exists to remove. T only warns here (T:17862-17865), so a warn is also
      // the parity answer for those two roads.
      if (!disposed && logGen === gen) {
        if (!quiet && !neverShown) reportTrouble(troubleFromError(err, curBackend()));
        else console.warn("re-attach failed:", err instanceof Error ? err.message : err);
      }
    } finally {
      if (sendSeq === seat) sending = false;
      // THE CLAIM IS LET GO ON EVERY ROAD OUT (batch review F1). By here the id
      // is either in `shownRuns` (attached and reconciled) or genuinely free
      // again — a stale id, a thrown probe, a generation bump — and the watch's
      // next lap is entitled to try it.
      //
      // ...but only if it is still OURS (Bugbot 3975433059): a Back in the
      // middle of this attach cleared the claims, and the lap that followed may
      // already have taken a fresh claim on the same id.
      if (runId && claimingRuns.get(runId) === seat) claimingRuns.delete(runId);
    }
  }

  // ---- the transcript follower's two half-methods (PR4, D415) -------------

  /**
   * REFRESH MODE (T:17972-17987): re-ask what the conversation IS. No skeleton,
   * no scroll reset, no card wipe, no `session_id` write — the page does not
   * decide what is new, and `history` is the one party that knows where the turn
   * boundaries are.
   *
   * Gated on the same two facts every follower read is: a live run owns the
   * transcript, and a send in flight is about to add to it.
   */
  /** The transcript restore's transport: the host's in-process road when it
   *  gave one (`deps.history`, owner E2E R1, F5), else the agent's own
   *  `history` action — the tests' fake agent. */
  const fetchHistoryVia = (sessionId: string): Promise<HistoryResponse & { error?: string }> =>
    deps.history
      ? deps.history(FILE || "", sessionId)
      : (run(
          "history",
          { file: FILE || "", session_id: sessionId, native: "1", queue: queueEnabled() ? "1" : "0" },
        ) as Promise<HistoryResponse & { error?: string }>);

  /** When the newest plan-limit row in `turns` happened (its transcript
   *  `at`, epoch seconds), null when it holds none or the row carries no
   *  stamp (a live row, an older server). */
  function limitAt(turns: readonly Turn[]): number | null {
    let at: number | null = null;
    let seen = false;
    for (const t of turns) {
      if (t.role !== "error" || !isPlanLimit(t)) continue;
      seen = true;
      at = typeof t.at === "number" ? t.at : null;
    }
    return seen ? at : null;
  }

  /** Do the rows `next` show the conversation going on past the plan limit
   *  that happened at `at`? An assistant row OPENED after that instant, and no
   *  limit row after it. Never by the clock passing the reset, and false when
   *  the limit's instant is unknown (null) or a reply carries no stamp. */
  function resumedPastLimit(at: number | null, next: readonly Turn[]): boolean {
    if (at === null) return false;
    let lastReply = -1;
    next.forEach((t, i) => {
      if (t.role === "assistant" && typeof t.at === "number" && t.at > at) lastReply = i;
    });
    return lastReply >= 0 && !next.slice(lastReply).some((t) => t.role === "error" && isPlanLimit(t));
  }

  /**
   * DOES THE CARD STILL DESCRIBE THE TAIL of the rows a refresh brought
   * (D1715)? Its own row on file decides alone: the card stays while that row
   * is in the trailing run of warnings. With no row to find (a client-side
   * failure, a limit row the reset dropped), a landed turn stamped after the
   * card's instant (`at`: the limit's, else the card's own) is below it — and
   * so is a reply or a line at the tail that the screen did not have (a
   * network blip dropped the partial bubble, then the run finished: the
   * transcript holds the reply, under a card that says "send it again"). A
   * refresh that brought nothing new keeps the card. Counted for an ordinary
   * failure only: the limit is placed by its instant alone (CodeRabbit #2749).
   */
  function cardPassed(card: Trouble, at: number | null, turns: Turn[], sessionId: string): boolean {
    const limit = isPlanLimit({ text: card.message, quota: card.quota });
    const own = (t: Turn) => t.role === "error" && (limit ? isPlanLimit(t) : t.text === card.message);
    const tail = tailOnly(turns);
    if (turns.some(own)) return !tail.some(own);
    const since = at ?? (cardAnchor && cardAnchor.sid === sessionId ? cardAnchor.at : null);
    if (since !== null && tail.some((t) => isLanding(t) && (landedAt(t) ?? -Infinity) > since)) return true;
    if (limit) return false;
    const last = tail[tail.length - 1];
    return !!last && isLanding(last) && tail.filter(isLanding).length > state.turns.filter(isLanding).length;
  }

  /**
   * A CHAT BORN IN THIS PAGE HAS NO WATERMARK: only `history` writes
   * `state.transcript`, so the live watch (`live/watch.ts`) could never see a
   * turn made elsewhere — another window's Retry, a background task's wake —
   * and a warning stayed at a tail that had moved on (D1715). Learn the file's
   * path once, with an EMPTY stat, so the watch's next lap re-reads the
   * conversation exactly as it does for a reopened chat.
   */
  const learningMark = new Set<string>();
  async function learnTranscriptMark(sessionId: string): Promise<void> {
    if (disposed || !sessionId || state.transcript?.path || learningMark.has(sessionId)) return;
    learningMark.add(sessionId);
    const gen = logGen;
    try {
      const res = await fetchHistoryVia(sessionId);
      if (disposed || logGen !== gen || state.sessionId !== sessionId || state.transcript?.path) return;
      const path = res && !res.error && res.transcript ? res.transcript.path : "";
      if (path) emit({ transcript: { path, mtime: 0, size: 0 } });
    } catch {
      // No watermark this time: the next turn's end asks again.
    } finally {
      learningMark.delete(sessionId);
    }
  }

  async function refreshHistory(sessionId: string): Promise<void> {
    if (disposed || !sessionId) return;
    if (activeRun || sending) return;
    const gen = logGen;
    // WHAT THE LOG LOOKED LIKE WHEN THIS WAS ASKED (Bugbot 3977975835). A
    // scheduled or adopted repair that starts AND finishes inside the round
    // trip leaves `activeRun`/`sending` clear again — but it has drawn rows
    // this payload predates, and stamped `ownRunEndedAt` doing so. Either
    // stamp moving means the answer is about an older conversation than the
    // one on screen: drop it, the watch will ask again.
    const endBefore = state.ownRunEndedAt;
    const tGen = state.transcriptGen;
    try {
      const res = await fetchHistoryVia(sessionId);
      if (logGen !== gen || disposed) return;
      // A run that attached across the await owns the log now; its stream is
      // fresher than this answer.
      if (activeRun || sending) return;
      if (state.ownRunEndedAt !== endBefore || state.transcriptGen !== tGen) return;
      if (res.error) throw new Error(res.error);
      // ERASED WHILE OPEN: the same words `openSession` prints, and no cache
      // write — this refresh used to store the empty answer and blank the
      // conversation in silence.
      if (landDeleted(res)) return;
      const turns = historyToTurns(res);
      // AN EMPTY FILE UNDER A LIVE RUN DOES NOT BLANK THE SCREEN, nor get
      // cached: the rows on screen are then the run's own (a prompt the CLI
      // has not persisted yet, a stop's note — see the stop repair in
      // `resumeAttach`); the file catches up within the run. A session that
      // is genuinely gone is `landDeleted` above, not this.
      if (!turns.length && state.turns.length && res.live_run) return;
      deps.historyCache?.set(FILE || "", sessionId, res);
      // NOTHING IS RECORDED IN `shownRuns` HERE: a `history` row is text plus a
      // transcript `uuid` (`HistoryUserTurn`) and carries no run id, so a
      // refresh cannot say WHICH runs it just rendered. The duplicate-attach
      // guard therefore lives on the other side, in `resumeAttach`'s `unseen`
      // test, which asks the rendered transcript itself (Bugbot PR #1075).
      //
      // THE WATERMARK IS WRITTEN ONLY WHEN THE ANSWER CARRIES ONE
      // (T:17663-17665 `noteTranscript`): a history answer with no stat leaves
      // the mark exactly as it rendered. Publish `null` instead and
      // `followTranscript` bails at "no render to compare against" for the rest
      // of the session — the standing watch goes deaf on the very refresh it
      // just performed.
      // A PLAN LIMIT THE CONVERSATION WENT ON PAST (Akshil, 2026-12-07): a
      // reply OPENED AFTER THE LIMIT'S OWN INSTANT (its transcript stamp, or
      // this window's stamp of the live one) — in another window, the
      // terminal, or a comeback this frame did not adopt. Never by the clock
      // passing the reset (the server drops a limit row then too, a minute
      // before the comeback is due, and a limit hit mid-turn leaves the turn's
      // earlier reply at the tail), and never by a count of rows. It cancels
      // the comebacks, card or no card: a Retry may have taken the card down.
      const card = state.trouble;
      const limitCard = !!card && isPlanLimit({ text: card.message, quota: card.quota });
      const limitOpen = limitCard || limitOpenSid === sessionId;
      const kept = limitAnchor && limitAnchor.sid === sessionId ? limitAnchor.at : null;
      const at = limitOpen ? (limitAt(turns) ?? limitAt(state.turns) ?? kept) : null;
      const limitGone = limitOpen && resumedPastLimit(at, turns);
      limitAnchor = limitGone || at === null ? null : { sid: sessionId, at };
      const cardGoes = !!card && !cardKeeps && (limitGone || cardPassed(card, limitCard ? at : null, turns, sessionId));
      // The rows are the transcript's now: the card that stays is re-read
      // against them (`cardSeen`), not against the live keys they replaced.
      cardSeen = null;
      emit({
        turns,
        trouble: cardGoes ? null : card,
        ...(res.transcript && res.transcript.path ? { transcript: res.transcript } : {}),
        // The rows this refresh just brought in are exactly what moved the
        // window, so the meter moves with them — this is the whole refresh
        // story for the context bar: a turn ends, the standing watch sees the
        // transcript grow, this runs, the percentage steps up. No polling of
        // its own.
        context: res.context ?? null,
      });
      // THE LIVE RUN'S INBOX, on every refresh as on a restore: the `turns`
      // replace above is what used to take the queued lines off the screen.
      if (typeof res.live_run === "string") landInbox(Array.isArray(res.inbox) ? res.inbox : []);
      noteTaken(res.inbox_taken);
      landHistoryTasks(res);
      if (limitGone && limitOpenSid === sessionId) replyLanded();
      else if (limitGone) sweepComebacks(true);
      // A limit row another window or the terminal hit is open here too.
      else if (state.turns.some((t) => t.role === "error" && isPlanLimit(t))) limitOpenSid = sessionId;
    } catch (err) {
      // The transcript stays exactly as it rendered. The watermark is NOT
      // advanced, so the next lap tries again.
      if (typeof console !== "undefined") {
        console.warn("history refresh failed:", err instanceof Error ? err.message : err);
      }
    }
  }

  /** T:17715-17732 `setExternalWorking`. Idempotent, and it never speaks over a
   *  run this frame owns: that line is the real one, with a stop button and a
   *  token count this one cannot honestly offer. */
  function setExternalWorking(on: boolean): void {
    if (disposed) return;
    // The card watch's "Waiting for your approval" is the truer line: the run
    // is blocked on the reader, not running somewhere else (`paintCardWait`).
    if (cardLineUp) return;
    if (on) {
      if (activeRun || sending) return;
      if (state.working && state.working.external) return;
      workingStartedAt = now();
      setStats(0, "external", null, null, true);
      return;
    }
    if (state.working && state.working.external) emit({ working: null });
  }

  // ---- back to home (T:12972-13077) --------------------------------------

  function newChat(): void {
    // The back button bumps the generation: a streaming pollLoop that wakes to a
    // bumped number bails before touching the transcript or the URL params. The
    // run itself keeps going server-side (Akshil, 2026-08-19 — Back is live
    // mid-turn) and re-attaches from the session list.
    logGen++;
    sending = false; // the button releases the gate
    activeRun = null;
    activeSeat = 0;
    activeTurnKey = null;
    permCards.clear();
    restoredSid = ""; // the cache key leaves with the transcript (Bugbot, PR #1112)
    notedSkills.clear();
    answeredStates.clear();
    notedStates.clear();
    nullStatePolls.clear();
    // THE TRANSCRIPT IS GONE, SO NOTHING IS ON SCREEN ANY MORE (Bugbot
    // 3974975055 — see `shownRuns`). Back mid-turn is the gesture this whole
    // feature is built around: the run keeps going server-side and the session
    // list is meant to re-attach to it, which `adoptWatch` refused while the id
    // was still recorded here from `pollLoop`.
    shownRuns.clear();
    streamedEnd.clear();
    // And the CLAIMS with them (Bugbot 3975433059): an attach whose transcript
    // has been replaced is abandoned, and a claim it never gets to release
    // would keep its run unadoptable for the rest of the page.
    claimingRuns.clear();
    clearQueued();
    clearInbox();
    clearTasks();
    // Neither of these is a true default worth stamping — a session id is an
    // identifier and `run` is in-flight bookkeeping — so absent stays the
    // spelling for "none" (T:13031-13036). The DIFFERENCE between the two is in
    // the history knob, and it is expressed in code rather than only in prose:
    // disowning a session id is the reader navigating home (T:13031's bare set),
    // where clearing a REAL run id must not buy the entry (T:13036).
    setParam({ session_id: null });
    // THE AGENT PICK GOES WITH THE SESSION (D2/D18): a fresh chat opens on the
    // catalog's default, the way it opens on the global model pair.
    setParam({ backend: null }, "replace");
    setParam({ run: null }, "replace");
    // `rev` is documented monotonic and offered as a cheap memo key
    // (controller-api.ts:161), so a fresh transcript carries the old number
    // forward rather than jumping back to 1.
    const carried = state.rev;
    backendSeeded = false;
    state = { ...emptyState(FILE), rev: carried };
    emit({});
  }

  return {
    getState: () => state,
    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    sendMessage,
    sendFollowUp,
    postOptimisticUser,
    dropOptimisticUser,
    setOptimisticPending,
    beginFork,
    cancelFork,
    stopRun,
    sendQueuedNow,
    unqueueNewest,
    applyPermission,
    allowDenied,
    deniedRisk,
    decidePermission,
    answerQuestion,
    answerSecret,
    decidePlan,
    lastPostLanded,
    dismissCard,
    answerAppState,
    openSession,
    resumeRun,
    adoptLiveRun,
    refreshHistory,
    setExternalWorking,
    addNote: (text: string, glyph: NoteTurn["glyph"] = "\u25f7", opts: { retire?: NoteTurn["retire"] } = {}) => {
      addNote(text, glyph, opts.retire);
    },
    dismissWarnings,
    // The SAME slot every failed send writes (`sendMessage`'s catch), for the
    // failure that happens before this controller is asked to do anything: the
    // queue's admission (controller-api).
    reportTrouble,
    isBusy: () => !!activeRun || sending,
    hasActiveRun: () => !!activeRun,
    /** Shown OR being claimed: the schedule poller's question is "may I attach
     *  to this?", and an attach already in flight is as good an answer as a
     *  turn already on screen (see `claimingRuns`). */
    hasShownRun: (runId: string) => shownRuns.has(runId) || claimingRuns.has(runId),
    newChat,
    settleAttachments,
    dispose() {
      disposed = true;
      logGen++;
      // The in-flight poll and its `sleep(400)` would otherwise outlive the
      // unmount by up to one lap; `agent.ts` takes the signal.
      life?.abort();
      life = null;
      listeners.clear();
    },
  };
}
