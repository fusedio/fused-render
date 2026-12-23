// The contract between the chat's protocol layer (run-controller.ts) and its
// React UI. Pure types — no React, no DOM. The controller implements
// `ChatController`; the UI reads `ChatState` through useSyncExternalStore and
// calls the methods. Behaviour cites: .claude-design/inventory/04-core-chat.md.
//
// Rule for implementers: extend, never rename. UI agents build against this
// file while the controller is written in parallel.

import type {
  Activity,
  AppStateRow,
  ContextUsage,
  Decision,
  DecisionScope,
  HistoryTurn,
  InboxMessage,
  PermissionMode,
  PermissionRow,
  Phase,
  RetryInfo,
  Segment,
  SkillRow,
  SwitchableMode,
  TaskRecord,
  WorktreeHint,
  TranscriptStat,
} from "./types";
/** PR2: the attachment pipeline's own contract (`shots/types.ts`). Pure types —
 *  the protocol layer never calls into it. */
import type { Receipt } from "../shots/types";

/** One transcript row. History turns and live turns share this shape. */
export interface UserTurn {
  role: "user";
  /** Stable key: history uuid, or `u:<sendSeq>` for a live send. */
  key: string;
  /** Display text — wire blocks (<live-app-state>, <pane-shot>, <annotations>) already stripped (T:10404-10608). */
  text: string;
  /** Raw outgoing text incl. blocks, for the "what was sent" popover (T:10970). */
  raw?: string;
  /**
   * This message carried a `<live-app-state>` description of the app the pane
   * was showing. Recorded only — nothing is drawn for it (the "app state
   * attached" caption went 2026-09-20); the "what was sent" panel reads `raw`.
   */
  appState?: true;
  uuid?: string;
  /** Earlier copies' uuids, folded into this bubble (`HistoryUserTurn.aliases`,
   *  D1707): an anchor naming one lands here. */
  aliases?: string[];
  /**
   * `SendOptions.clientId` of the send that drew this bubble — the same id the
   * server stamps on the run's inbox entry (`InboxMessage.uuid`). It is how the
   * queue strip knows an inbox entry is THIS bubble, already on screen, and not
   * a second message with the same words (`protocol/queued-lines`). Only on the
   * message that OPENS a turn (`sendMessage`): a follow-up's bubble lives in the
   * strip and is matched there as it always was. A restored turn has none.
   */
  clientId?: string;
  /**
   * WHEN this message was sent, epoch SECONDS. A restored turn takes it from
   * the transcript record's `timestamp` (agent.py `_row_ts`); a live send is
   * stamped by the controller the moment the bubble goes up. Optional on both
   * roads: an old transcript carries no stamp, and the UI simply draws no time
   * rather than inventing one.
   */
  ts?: number;
  /**
   * ADDED (PR2): the receipt rows this turn wears — "screenshot attached",
   * "file attached: notes.csv", or the refusal and its reason (T:10815
   * `shotReceipt`).
   *
   * Set only on a turn THIS page sent, because only this page holds the blob
   * URLs its thumbnails were drawn from. A turn read back off disk has none and
   * its receipts are rebuilt from `raw`'s own `<pane-shot>` block instead
   * (T:10903 `shotRestoreReceipt`, `ui/attachApi.restoreReceipts`) — so the two
   * roads meet, and a picture visible while the session lasts is still there
   * when the session is reopened.
   */
  attachments?: Receipt[];
  /**
   * THIS PAGE HAS NOT HANDED THE LINE TO THE RUN YET (the page outbox,
   * `ui/outbox.ts`). `"queued"` — typed while a send was in flight, waiting
   * its turn; `"held"` — Ctrl+Enter: waiting until the session is done;
   * `"notSent"` — handed back (a failed send, an interrupt) and
   * waiting for the reader to decide. `"queued"` and `"held"` lines are drawn
   * in the queued strip above the composer (`protocol/queued-lines`), not in the
   * transcript; `"notSent"` stays a tagged bubble. Comes off when the real send
   * adopts the row (`addUser` rebuilds the turn without it).
   *
   * `"sending"` is a follow-up typed into a LIVE run, from the keypress until the
   * controller has it (the pane's photograph and the app-state read happen in
   * between, and can take seconds): it is drawn in the queue strip at once, with
   * no actions — the page is not holding it, the send is under way.
   */
  pending?: "queued" | "held" | "notSent" | "sending";
}

export interface AssistantTurn {
  role: "assistant";
  key: string;
  /** The transcript record that OPENED this reply, on a restored turn (agent.py
   *  `_history`). The reply's only identity across a history re-read, which is
   *  what its fold is remembered by (`ui/Transcript.foldKey`). Absent on a live
   *  turn, which has no record yet, and on an older server's payload. NOT drawn
   *  as `data-msg`: only a user turn is a position a `?msg=` link may land on. */
  uuid?: string;
  /** Finalised markdown text; while streaming this is the text so far. */
  text: string;
  /** Present when the turn had tool/thinking/notice segments (T:15591). */
  segments?: Segment[];
  /** True only on the last history turn when the run was stopped (agent.py:5049). */
  stopped?: boolean;
  /** True while this turn is the live bubble being polled. */
  streaming?: boolean;
  /** Which followup slice this bubble belongs to (D687, T: followupSeq). */
  followup?: number;
  /** CLIENT-ONLY (never on the wire, never from history): epoch SECONDS this
   *  page saw the reply end, stamped when a live run settles. Live delta rows
   *  carry no clock (types.ts `SegmentClock`), so this is what the "Worked for"
   *  line (ui/run-when `turnWorkedWords`) is measured to when the segments
   *  have none; a restored turn reads its segments' clocks instead. */
  endedAt?: number;
  /** A RESTORED reply's opening instant, epoch seconds (agent.py `_history`).
   *  Not drawn: it is what places the reply before or after a limit row
   *  (run-controller `refreshHistory`). Absent on a live turn. */
  at?: number;
}

/**
 * A ⏹ / ◍ / ◆ note row (T:13718-13734 A12, `addNote`). ADDED to the union: these
 * are transcript rows in `T`, appended at chronological position and kept there
 * after the thing they announce is settled — "Stopped." / "The turn finished
 * before the stop landed." (T:16374), "read app state — <reason>" (T:15797) and
 * "skill · <name>" (T:15779). `ChatState.appState` / `.skills` are the LIVE
 * lists (what the pane must still answer, what the run has reached for); these
 * rows are the log's own record and outlive them.
 *
 * A renderer that only knows `user` and `assistant` must branch on
 * `role === "note"` before its assistant fallback.
 */
export interface NoteTurn {
  role: "note";
  key: string;
  text: string;
  /** ⏹ a stop, ◍ an app-state read, ◆ a skill (T:13722) — and ◷ a scheduled
   *  message, which is PR4's own row: "Your scheduled message is running now."
   *  and its foreign-session twin (T:17427-17434). Added to the union rather
   *  than spelled at the call site so a renderer's glyph switch stays total. */
  glyph: "\u23f9" | "\u25cd" | "\u25c6" | "\u25f7" | "\u260e";
  /** `text` is markdown (☎ an ended call's line, from history `role: "call"`). */
  md?: true;
  /** A NOTE ABOUT THE USAGE LIMIT (`"limit"`): the comeback's wait line, a
   *  Retry now's answer, "Could not retry: …", "Your scheduled message is
   *  running now." for a comeback. A warning, like a failure note ("Could not
   *  …"): it lives only at the tail and goes the moment a turn lands below it
   *  (D1715, run-controller `isWarning`). Any other note stays. */
  retire?: "limit";
}

/**
 * A failure that landed IN the transcript (T:13698 `addError`). `T` appends one
 * row per failure and leaves it where it happened; the controller's
 * `ChatState.trouble` slot holds only the LATEST one, which is right for the
 * actionable card at the tail but loses the record of every failure before it —
 * so a turn that failed, was retried and failed differently read as one problem.
 *
 * ADDED to the union for that record. `text` is the message verbatim (a text
 * node, never markdown), and `kind` is the classification the slot would carry,
 * so a renderer can dress the row the way the card would.
 *
 * A renderer that only knows `user` and `assistant` must branch on
 * `role === "error"` before its assistant fallback, exactly as for `note`.
 */
export interface ErrorTurn {
  role: "error";
  key: string;
  text: string;
  kind: TroubleKind;
  /** The plan window the failure carried (kind `limit` only). */
  quota?: import("./types").Quota;
  /** A RESTORED failure's instant, epoch seconds (agent.py `_history`). */
  at?: number;
  /** A fact about the chat rather than a failure ("This task was deleted…"):
   *  not a warning, so nothing landing below it takes it away (D1715). */
  keep?: true;
}

/** A context compaction: drawn as a divider with the summary folded away. Not
 *  a user message, so recaps and anchors ignore it. */
export interface CompactTurn {
  role: "compact";
  key: string;
  /** The summary, markdown. */
  text: string;
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
}

export type Turn = UserTurn | AssistantTurn | NoteTurn | ErrorTurn | CompactTurn;

/** Kinds the trouble card knows (T:13531-13602 TROUBLE_*). Reuse platform/lib/trouble.ts ids where identical. */
export type TroubleKind =
  | "cli-missing"
  | "cli-broken"
  | "login"
  /** ADDED (protocol/trouble.ts): the plan's usage limit — the third failure the
   *  template draws real copy for (T:13548 TROUBLE_SAID.limit). Renders through
   *  `platform/ui/TroubleCard.tsx` like `login` / `cli-missing`. */
  | "limit"
  | "engine"
  | "unknown-run"
  | "network"
  /** ADDED (P3R1-8): the chat could not BOOT — no target, or the folder's
   *  template never resolved (a stalled `/api/fs/stat`, the 8 s backstop). Its
   *  own kind because the copy is the only one the reader can act on without
   *  knowing anything about the app's insides: `ui/TroubleView`'s `SAID` gives
   *  it two plain sentences and no verbatim block. */
  | "boot"
  /** ADDED (docs/COPILOT_BACKEND.md D17): the agent this chat names is
   *  switched off in Preferences — `start`/`send` answered 400
   *  `{reason: "backend_disabled"}`. The card's one action is the switch. */
  | "disabled"
  | "generic";

export interface Trouble {
  kind: TroubleKind;
  message: string;
  /** For `disabled`: which agent the refusal named. */
  backend?: string;
  /** Verbatim traceback / stderr when present. */
  detail?: string;
  /** For `limit`: the window that refused the turn, so the card can say WHEN
   *  it reopens (and that the comeback is already scheduled) instead of
   *  pointing the reader at the CLI's own sentence for the time. */
  quota?: import("./types").Quota;
  /** For `limit`: the comeback is on the schedule (server confirmed). */
  scheduled?: boolean;
}

/** Working-line input (T:14782-14943 activityVerb/activityDetail/retryVerb). */
export interface Working {
  phase: Phase;
  activity: Activity | null;
  retry: RetryInfo | null;
  tokens: number;
  /** ms since the run started, drives the elapsed clock (1 s tick, T:14903). */
  startedAt: number;
  /** "Claude is …" line for a run owned by another tab/host (T:17506 setExternalWorking). */
  external?: boolean;
  /** The card watch's line (run-controller `paintCardWait`): the reply ended,
   *  a background task's card is open, and this says "Waiting for your
   *  approval" — external (no turn to stop), but not "running outside". */
  cardWait?: boolean;
}

export type RunStatus = "idle" | "starting" | "running" | "stopping";

/** "Fork from here": the user turn being re-asked and everything after it,
 *  parked out of `turns` until the send starts the new session (or Cancel). */
export interface ForkState {
  /** The user prompt's transcript uuid — the server resolves the resume point. */
  uuid: string;
  /** The prompt's editable text (what the composer is prefilled with). */
  text: string;
  /** That turn and every later one, in order. */
  hidden: Turn[];
}

export interface ChatState {
  file: string | null;
  sessionId: string | null;
  /**
   * WHICH AGENT THIS CONVERSATION RUNS ON — "claude" | "copilot" | "codex" | "gemini" | "opencode" — as the
   * server reported it (poll, history, defaults), or "" while nothing has
   * (docs/COPILOT_BACKEND.md D2). Immutable once a session has a turn: the
   * Agent pill fixes on it, and a send names it. "" for a brand-new chat,
   * whose pill reads the `backend` param and the catalog's default instead.
   * Optional on the type so a host or a test that builds a state by hand
   * predating the field still compiles; the controller always writes it.
   */
  backend?: string;
  runId: string | null;
  /**
   * THE LAST RUN THIS CONVERSATION HAD, and unlike `runId` it OUTLIVES the turn.
   *
   * `runId` is in-flight bookkeeping: it is cleared the moment the turn ends
   * (`setRunningUi(false)`), which is correct for everything that draws it and
   * wrong for the one question the project queue asks — "is the thing holding
   * this folder this very page?". A reply finishes, the host is still tearing
   * down and the registry still says busy, and the second message the reader
   * types lands in that window: with `runId` already null and a session id the
   * chat may not have in state yet, the admit body was ANONYMOUS, so the server
   * had nothing to recognise its own caller by and queued the message behind the
   * reader's own finished run (Akshil, browser QA 2026-09-12).
   *
   * Set where a run goes live (`pollLoop`, the one place a run is ever in
   * flight, which covers a re-attached and a scheduled one for free) and cleared
   * only where the CONVERSATION changes — `openSession` and `newChat` — because
   * a run id belongs to the chat it ran in.
   */
  lastRunId: string | null;
  status: RunStatus;
  /** Ordered transcript. The last assistant turn is the live bubble while running. */
  turns: Turn[];
  /** Open + parked permission/question/plan cards, in arrival order (T:14659-14781). */
  permissions: PermissionRow[];
  /** tool_use_id -> the chip note for a call Ask when risky ran without a card. */
  autoApproved: Record<string, string>;
  /** Unanswered app-state requests the pane must answer (T:15758-15869). */
  appState: AppStateRow[];
  skills: SkillRow[];
  working: Working | null;
  trouble: Trouble | null;
  /**
   * The permission mode the RUN is actually in — never the picker's param, which
   * applies to the next spawn (T:13884-13886). Seeded from the mode the run was
   * started with, replaced by `poll`'s own `mode`, and moved forward by the two
   * things that change a live run's mode: "Allow, and let Claude decide from
   * here" (T:13988-13992) and approving a plan (T:14548-14580).
   *
   * It is what gates a perm card's escalation button: without it `permChoices`
   * falls back to `DEFAULT_PERMISSION` and offers "let Claude decide from here"
   * to a run already in `auto`, or mid-plan, where T offers neither.
   */
  permissionMode: PermissionMode;
  /** Follow-ups typed while a run is live, not yet acknowledged (T:16024 sendFollowUp). */
  queued: string[];
  /** The transcript keys of those follow-ups' bubbles (same order as `queued`). */
  queuedKeys: string[];
  /**
   * THE SAME MESSAGES AS THE RUN SEES THEM — the live host's undrained inbox
   * (`PollResponse.inbox`), reported by the poll and therefore SURVIVING A
   * RELOAD, which `queued` above cannot: that list is this document's memory of
   * what it sent, and a replaced transcript or a refresh takes it with it while
   * the CLI goes on holding the words.
   *
   * Drawn as ordinary user bubbles under the transcript, deduped against
   * `queued` and against the turns (`protocol/inbox.inboxBubbles`), and empty
   * between runs: a run that has ended has drained or died with its inbox.
   */
  inbox: InboxMessage[];
  /** The uuids the CLI has taken off its queue (`PollResponse.inbox_taken`),
   *  kept for the run: what retires a `queued` entry and what a reload's dedupe
   *  counts as known. */
  taken: string[];
  historyLoading: boolean;
  /**
   * A RESTORE IS NOT FINISHED UNTIL ADOPTION HAS SPOKEN. True from the first
   * frame of a session restore until either nothing turns out to be live or
   * the adopted run's first poll has landed (cards included).
   *
   * `historyLoading` alone goes false the instant the transcript arrives, and
   * a task parked on an AskUserQuestion then painted twice: the prose first,
   * scrolled to the bottom, and the card a poll later on top of it with a
   * second scroll — the "double flash" on the cards wall, where the tile is
   * small enough that the jump is the whole tile (feedback R2-11/R2-13).
   * A renderer holds its enter animation (`is-settling`) while this is true so
   * the transcript and the card paint in ONE frame.
   */
  adopting: boolean;
  /**
   * THE LIVE-RUN ADOPTION WATCH IS IN FLIGHT (`adoptLiveRun`), through the
   * adopted run's own end. `adopting` clears when the history lands, before the
   * watch has found the run, so a restored chat reads `status: "idle"` for a
   * live run in that gap; a line that must wait for the session to be done (a
   * held one) waits on this too.
   */
  adoptingRun: boolean;
  transcript: TranscriptStat | null;
  /**
   * HOW FULL THE CONTEXT WINDOW IS — the latest usable `usage` the API
   * reported for this conversation (`HistoryResponse.context`, agent.py
   * `_context_usage`). The composer's context meter draws it.
   *
   * TWO WRITERS, ONE OF THEM ALLOWED TO CLEAR IT. History owns the field: it
   * lands the reading, a refresh replaces it, opening another session clears
   * it, and a brand-new chat has `null`. The live poll only ever RAISES a
   * fresher reading onto it — the CLI updates its own statusline after every
   * API response, and a turn that calls six tools is seven responses, so a
   * meter that waited for the turn to end would sit still through the exact
   * stretch in which the window fills. A poll with nothing to say leaves the
   * value alone rather than blanking it.
   *
   * `null` is "nothing to draw": no meter, rather than a truthful-looking 0%.
   */
  context: ContextUsage | null;
  /**
   * SPEC T-5: THE BACKGROUND TASKS OF THE RUN ON SCREEN — subagents, shells,
   * monitors — as the poll's `tasks` (or, on a restore, history's) reports
   * them, running first. Drives the tasks panel, the working line's verb and
   * the agent chips' live status.
   *
   * STICKY FOR THE RUN: a poll that carries no list (an older agent.py, or an
   * empty registry on the same run) leaves the last non-empty one standing, so
   * the panel does not flicker; a poll of a DIFFERENT run with none clears it,
   * and so does replacing the conversation. `[]` = nothing to show.
   */
  tasks: TaskRecord[];
  /** The run `tasks` belongs to — what `task_output` is asked of. `null` when
   *  the list came from a history read with nothing live (its host is gone). */
  tasksRunId: string | null;
  /** The latest `worktree_hint` a poll carried for this conversation (agent.py
   *  `_worktree_hint`); `null` until one lands, cleared with the conversation. */
  worktreeHint?: WorktreeHint | null;
  /** T:16411 `ownRunEndedAt` — the clock reading at which a run THIS frame was
   *  streaming last ended, or 0 if none has. D415's transcript follower (PR4)
   *  compares against it so rows this page just wrote are not read back as
   *  somebody else's turn arriving over the top of them. */
  ownRunEndedAt: number;
  /**
   * ADDED (PR4, P4-10): how many turns have been REPAIRED into this transcript
   * from a probe payload — a run that finished while no frame was attached.
   *
   * T scrolls to a repaired turn UNCONDITIONALLY (T:17851 `scrollBottom()` at
   * the end of the done branch), and it has to: the repair appends a whole turn
   * with no `running` → `idle` edge for the settle-scroll to hang off, so a
   * reader who had scrolled up saw nothing appear at all. A nonce rather than a
   * boolean, because two repairs in a row are two scrolls and a flag that is
   * already `true` emits nothing.
   */
  repaired: number;
  /**
   * ADDED (PR4): how many times the VISIBLE CONVERSATION has been replaced —
   * bumped by `openSession` and by nothing else, which is where T calls
   * `scheduleResetForNewTranscript()` (T:18000, `loadHistory` non-refresh).
   *
   * A counter rather than the session id, because the id is not the same fact:
   * it also changes when the first poll of a brand-new chat reports one
   * (`noteSessionId`), mid-run, where a reset re-arms the schedule baseline and
   * the next tick then writes off a scheduled run that fired in that window.
   * Starts at 0, so a reader can skip the mount.
   */
  transcriptGen: number;
  /** Set between "Fork from here" and the send (or Cancel). Optional so a
   *  hand-built state predating the field still compiles; the controller
   *  always writes it (`null` when there is no fork). */
  fork?: ForkState | null;
  /** Set once by a fork start whose response carried `fork_clamped`
   *  (the server forked at the last compaction); never cleared for the life of
   *  the controller. */
  forkClamped?: boolean;
  /** Monotonic; bumps on every state change so cheap memo keys work. */
  rev: number;
}

export interface SendOptions {
  model?: string;
  effort?: string;
  permission?: PermissionMode;
  /** Pre-composed wire blocks appended by attachments/annotations/app-state (PR2/PR3).
   *  Order is the reading order T composes in: app-state, pictures, annotations. */
  blocks?: string[];
  /** ADDED: the directories THIS message's attachments live in, beyond the
   *  shots dir the spawn line always allows — one Read rule each, granted for
   *  the SESSION (Task 6, T:16657-16668). JSON-encoded onto the wire. */
  readDirs?: string[];
  /** ADDED (PR2): the receipts the turn this send posts should wear. The
   *  controller only carries them onto the bubble — the pipeline builds them,
   *  and the same list goes back to the tray if the send never lands. */
  attachments?: Receipt[];
  /**
   * ADDED (PR3): an opaque id for THIS send, minted by the caller and echoed
   * back verbatim in `onSendReturned`.
   *
   * The hand-back used to be attributed by COUNTING: the caller sampled a
   * "sends returned so far" counter before its send and compared it after. A
   * second submit inside the first send's window bumped that counter — the
   * controller refuses a second send out loud, which is a hand-back — and the
   * FIRST send, already delivered, read the bump as its own failure and rolled
   * its notes and its overview back (Bugbot, PR #1074). An id per send asks the
   * question of the right send.
   */
  sendId?: string;
  /**
   * THE PAGE'S DURABLE ID FOR THIS LINE (a uuid, unlike `sendId` which restarts
   * at 1 on every load). Sent to the server as `client_uuid`, which stamps the
   * inbox entry with it, so a page that reloaded with the line still in its
   * sessionStorage can ask the history "is this id here?" instead of guessing
   * by text. Echoed in `onSendDelivered`, `onSendReturned` and `StrandedLine`.
   */
  clientId?: string;
  /**
   * ADDED (PR3): a user bubble ALREADY on screen that this send's bubble should
   * ADOPT rather than duplicate.
   *
   * A send carrying annotations photographs the pane before it can compose the
   * wire, and the composer's box is empty from the keystroke: for the width of
   * that capture the transcript held nothing and the message read as dropped.
   * So the caller posts the typed words optimistically (`postOptimisticUser`)
   * and hands the key down here; `addUser` fills that very row in place, so
   * there is exactly one bubble however slow the capture was. A refused send
   * drops it (`returnSend`).
   */
  optimisticKey?: string;
  /**
   * ADDED (Bugbot, PR #1194): the per-send claim token `/api/tasks/queue/admit`
   * minted for THIS send, when the project queue admitted it. Forwarded on the
   * run request as `queue_claim` so the server gate can tell a send that was
   * admitted (look only — `queue_manager.consume_claim`) from one that skipped
   * admission (claim the folder itself, refusing another owner). Absent for a
   * flag-off admission, a send that never asked admission (a follow-up
   * dispatched into a run already live), or an older server with nothing to
   * mint one.
   */
  queueClaim?: string;
  /**
   * A FOLLOW-UP THAT MAY OPEN A FRESH TURN INSTEAD. `sendFollowUp` waits a
   * bounded moment for a live run and, finding none, hands the words back with
   * "no run to attach this message to". A line the page PARKED behind a send
   * (`ui/outbox.ts`) is different: it was typed to be said whatever the run
   * does, and the run it was parked behind may well have ended in the seconds
   * before the drain reached it. With this set, that road falls through to
   * `sendMessage` — same words, same bubble — rather than giving up.
   */
  orStart?: boolean;
  /**
   * Called when an `orStart` follow-up has found no run and is about to open
   * the turn itself (`sendMessage`), before that `start` is sent. The page
   * shut its send latch only for a send it saw as a fresh turn, and opened it
   * again at once for a follow-up into a live run; this turns it back into one,
   * so a line typed while the `start` is in flight is parked rather than
   * refused by the controller's `sending` gate (Bugbot, PR #2938).
   */
  onOpensTurn?: () => void;
}

/** One follow-up a stop handed back (`ChatControllerDeps.onStranded`). */
export interface StrandedLine {
  text: string;
  /** The page's own id for the send (`SendOptions.sendId`), when it gave one. */
  sendId?: string;
  /** `SendOptions.clientId`: the line's durable id, when the page gave one. */
  clientId?: string;
  /** This send's `returnSend` already fired for THIS stop — its pictures went
   *  back through `onSendReturned` in the same tick. The words still come
   *  through here (a page that keys rows by `sendId` may already have posted
   *  one for it, and skips). */
  returned?: boolean;
}

/**
 * ESCAPE IS NOT THE PROTOCOL'S, and there is deliberately no method here for it.
 *
 * T's `escapeAction` (T:15948-15953) answers close-viewer / close-composer /
 * exit-annotate and nothing else — three UI states, all of them PR2/PR3, each
 * owned by the component that is open and each stopping the event itself. It has
 * NO branch that touches a run: Escape used to kill the turn whenever nothing
 * else wanted the key, and a reader reaching for it out of habit lost the whole
 * turn to a keystroke never aimed at it (Akshil, 2026-09-03).
 *
 * So the precedence rule lives where it can be honoured — Esc closes the
 * innermost thing open, DOM order decides which that is — and a controller
 * method here would only be a stub with an inert guard around it, overstating a
 * contract the run loop has no part in. A future claimant that needs a
 * protocol-level answer adds the method together with the state it reads.
 */

/** T:17509 — `adoptLiveRun`'s two knobs. The standing watch takes ONE lap
 *  (it is re-armed every 5 s and by three events, so laps of its own would only
 *  duplicate the timer) and asks quietly. */
export interface AdoptOptions {
  laps?: number;
  quiet?: boolean;
}

/** T:17747-17765 — `resumeRun`'s three postures.
 *
 *  `neverShown`: this frame has never had THIS run's turn on screen, which is
 *  something only the caller can know (a scheduled send that fired after the
 *  render). It turns OFF the `matches` heuristic: with it, identical text is a
 *  COINCIDENCE — the same prompt sent twice — never this run's own line.
 *
 *  `quiet`: print the run's message UNLESS this transcript is already showing
 *  it. The standing watch adopts turns nobody on this page started, and those
 *  split two ways — a run whose message IS on screen (re-printing it would be
 *  the page inventing a turn) and one whose message is NOT (a send made in
 *  another tab, whose words belong here as much as the reply does).
 *
 *  `retryUnknown`: a frame handed a run id by its EMBEDDER can boot before the
 *  freshly created run dir is visible to the agent — a race, not a stale
 *  bookmark. OPT-IN, and only boot opts in (T:17749): unset, it follows
 *  `!(quiet || neverShown)`, because an id that came from `live_run` rather than
 *  from a caller is not racing a spawn — it has been pruned, and the wait is 5 ×
 *  700 ms spent inside the `sending` gate for nothing (P4-18). */
export interface ResumeOptions {
  neverShown?: boolean;
  quiet?: boolean;
  retryUnknown?: boolean;
  /**
   * THE CONVERSATION THIS MOUNT ALREADY HAS ON SCREEN (boot, with both
   * `session_id` and `run` on the URL). A run whose first poll neither names
   * this session nor resumed it (`foreignRun`) is not this chat's: the param was left behind by an earlier
   * conversation on the same page — the canvas page's "Fix with Claude" run
   * re-handed to every later mount — and adopting it swapped the header, the
   * composer's settings and the URL onto that other task while the transcript
   * stayed on this one (Sina, 2026-11-10: T004 opened as T006). Such a run is
   * written off like a stale param instead. Only boot passes it: the standing
   * watch and the scheduled attach never carry a foreign id.
   */
  ownSession?: string;
}

export interface ChatController {
  getState(): ChatState;
  subscribe(cb: () => void): () => void;

  /** Start a run (T:16460 sendMessage). Resolves when the run is started or refused. */
  sendMessage(text: string, opts?: SendOptions): Promise<void>;
  /**
   * PR3: post the typed words as a user bubble NOW — before a caller's own
   * async send window (an annotation round's pane capture) — and answer the key
   * to hand back as `SendOptions.optimisticKey`, which is what makes the real
   * bubble adopt this row instead of adding a second. Empty text posts nothing
   * and answers "".
   */
  postOptimisticUser(text: string, pending?: UserTurn["pending"]): string;
  /** Drop an optimistic bubble whose send never reached `sendMessage` at all. */
  dropOptimisticUser(key: string): void;
  /** Re-tag an optimistic bubble (queued → not sent, or clear the tag) without
   *  moving it. No-op for a key that is not a user row. */
  setOptimisticPending(key: string, pending: UserTurn["pending"] | undefined): void;
  /** Queue/send a follow-up into the live run (T:16024). `opts` ADDED: notes
   *  and pictures fold into a follow-up exactly as into a fresh turn. */
  sendFollowUp(text: string, opts?: SendOptions): Promise<void>;
  /**
   * "Fork from here": park the user turn `turnKey` and everything after it,
   * and answer its editable text for the composer. Null — and nothing parked —
   * while a run is active or a send is in flight, off Claude, or for a turn
   * with no transcript uuid. The next `sendMessage` starts a NEW session
   * (`fork_at`); the original is untouched.
   */
  beginFork(turnKey: string): string | null;
  /** Put the parked turns back and clear the fork. */
  cancelFork(): void;
  /** Stop the live run (T:15870-16023 stopRun). No-op when idle. */
  stopRun(): Promise<void>;
  /**
   * SEND NOW, the one interrupt of a Ctrl+X: the `send_now` interrupt naming the
   * oldest line the run holds, so the CLI ends the MAIN agent's turn and runs
   * every queued line next. No stop: background
   * subagents, Bash and Monitors keep running. Resolves true when an interrupt
   * was sent, false when no landed line could be named.
   */
  sendQueuedNow(): Promise<boolean>;
  /**
   * ↑ ON A QUEUED LINE THE RUN HOLDS: take the newest one back before the run
   * reads it (`unqueue` — an undrained inbox entry is removed, a drained one is
   * cancelled in the CLI's own queue). Resolves the words as typed, its bubble
   * and queue entry gone; null when nothing could be taken back (the run
   * already read it, no live run, another backend).
   */
  unqueueNewest(): Promise<string | null>;
  /** The Approvals pill changed: when a run is live, switch ITS mode now through
   *  the `set_mode` action (no message, no turn) and follow the reply into
   *  `ChatState.permissionMode`. No live run → nothing; the value rides the next send. */
  applyPermission(mode: PermissionMode): Promise<void>;

  /** Permission card (T:13899 buildPermCard → decide). */
  decidePermission(id: string, decision: Decision, scope?: DecisionScope, mode?: SwitchableMode): Promise<void>;
  /** The Allow button on a tool auto mode refused: record the approval of that
   *  one call on the run, then ask the agent to run it again. */
  allowDenied(toolUseId: string): Promise<void>;
  /** The risk read on a call auto mode refused (severity, then summary),
   *  fetched once per tool_use_id and replayed from the cache after. */
  deniedRisk(toolUseId: string, onRead: (read: { severity: string; summary: string; failed?: boolean }) => void): () => void;
  /** Question card (T:14056 buildQuestionCard → decide with answers/custom). */
  answerQuestion(id: string, answers: Record<string, string[]>, custom?: Record<string, string>): Promise<void>;
  /** Secret card: `value` is saved to a private file (`secret_save`), `null`
   *  declines. Resolves true when the server latched a decision (the card then shows its receipt), false when the request failed. The value
   *  goes straight to the agent's decide door: never through the project queue,
   *  never into chat state. */
  answerSecret(id: string, value: string | null): Promise<boolean>;
  /** Plan card (T:14476 buildPlanCard). `note` ADDED: the free text beside
   *  "Keep planning", <= PLAN_NOTE_LIMIT (2000) chars (T:14601, D146). */
  decidePlan(id: string, decision: Decision, mode?: SwitchableMode, note?: string): Promise<void>;
  /** Did the LATEST `decidePermission` / `answerQuestion` / `decidePlan` on card
   *  `id` land as THIS post's own decision — not a failed post, not another
   *  click or answer that got there first (first-writer-wins on disk)? Read it
   *  right after awaiting the door; the composer uses it to tell an answer that
   *  landed from a line it must hand back to the box. */
  lastPostLanded(id: string): boolean;
  /** Dismiss without deciding (T:14118 dismiss). */
  dismissCard(id: string): void;

  /** Answer an app-state request with a snapshot block (T:15804 answerAppState). */
  answerAppState(id: string, block: string): Promise<void>;

  /** Load a session's history and make it current (T:17984 loadHistory). */
  /** `backend`: the arriving conversation's agent, when the opener knows it
   *  (a task row's) — named before the history lands (D2/D18). */
  openSession(sessionId: string, opts?: { backend?: string }): Promise<void>;
  /** Re-attach to a run id from the URL (T:17792 resumeRun). `opts` ADDED in
   *  PR4 — the three postures the standing watch and the scheduled-run poller
   *  need (see `ResumeOptions`). */
  resumeRun(runId: string, opts?: ResumeOptions): Promise<void>;
  /**
   * Ask the SESSION whether a turn is in flight and attach to it if so
   * (T:17506 `adoptLiveRun`) — the answer for every host that opens a chat by
   * `session_id` alone: the sidebar, the content mode, the cards wall and
   * Peek. Without it a live run only ever showed when a `run` param happened
   * to be on the URL, so an open permission card had nothing polling to
   * deliver it (feedback #25).
   *
   * `openSession` already calls this itself when no `run` param is set, so a
   * host that restores a conversation gets it for free; it is exported for the
   * boot paths that attach without going through a history load.
   *
   * Resolves when the watch ends — either something was adopted and its turn
   * finished, or ~3 s of laps found nothing.
   */
  adoptLiveRun(sessionId: string, opts?: AdoptOptions): Promise<void>;

  /**
   * RE-ASK WHAT THE CONVERSATION IS (T:17972-17987 `loadHistory(id,{refresh:1})`).
   * ADDED in PR4 for the transcript follower: a turn driven from outside this
   * app writes no run dir, so the only honest repair is the one the reader was
   * doing by hand — reload the transcript.
   *
   * REFRESH MODE, and the difference from `openSession` is the whole point: no
   * skeleton, no scroll reset, no card/memo wipe, no `session_id` write. The
   * turns and the watermark are replaced; everything else about the visible
   * conversation stays exactly as it was.
   */
  refreshHistory(sessionId: string): Promise<void>;

  /**
   * The working line for a turn happening SOMEWHERE ELSE (T:17715-17732
   * `setExternalWorking`). Reuses the one the poll loop uses so a reader does
   * not have to learn a second shape of "busy", minus the two things this page
   * cannot honestly offer: a stop button (the process is not ours) and a token
   * count (we are reading a file, not a stream).
   *
   * A no-op while a run this frame owns is live: that line is the real one.
   */
  setExternalWorking(on: boolean): void;

  /** A ◷ / ⏹ / ◍ / ◆ row in the transcript (T:13722 `addNote`). ADDED so the
   *  scheduled-run poller can say what it just attached to. */
  addNote(text: string, glyph?: NoteTurn["glyph"], opts?: { retire?: NoteTurn["retire"] }): void;

  /**
   * TAKE EVERY WARNING DOWN NOW (D1715): every red error row, every failure or
   * limit note, and the trouble card. For a gesture that answers them without
   * a turn landing yet — a Retry accepted, a queued line admitted with no
   * bubble. Comebacks are not touched: only a reply cancels those.
   */
  dismissWarnings(): void;

  /**
   * Put a failure in the chat's own error slot — `ChatState.trouble`, the card
   * a failed send already lands on (`sendMessage`'s catch).
   *
   * ADDED for the one failure that happens OUTSIDE this controller: the project
   * queue's admission is asked by the composer, ahead of `start`/`send`, so a
   * send it refuses never reaches the code that would have reported it. Saying
   * so anywhere else would be a second error affordance in this pane for a
   * failure the reader cannot tell apart from the first.
   */
  reportTrouble(trouble: Trouble): void;

  /** `activeRun || sending` — the one question both PR4 watchers ask before
   *  touching the transcript (T:17429, 17604). Read live, never memoised: it is
   *  checked adjacent to the call it guards. */
  isBusy(): boolean;
  /** `!!activeRun` alone — narrower than `isBusy`, which also counts a send in
   *  flight. PR4's transcript follower needs the narrow one for the external
   *  working line's OFF edge (T:17709 gates on `!activeRun`). */
  hasActiveRun(): boolean;
  /**
   * HAS THIS PAGE ALREADY TAKEN THIS RUN? True for a run this controller sent,
   * re-attached to from the URL, or adopted through the standing watch.
   *
   * ADDED for the schedule poller, which reads a listing rather than the
   * transcript and so cannot otherwise tell a run that fired from one it has
   * already shown. The two watchers poll at different rates (5 s vs 15 s), so
   * the watch normally adopts a fired scheduled run first; without this the
   * poller re-attached to it after the turn ended and appended the turn twice
   * (Bugbot PR #1075). Same SCHEDULE_ATTACHED semantics as the poller's own
   * baseline (T:16746-16765) — an attached run is never resumable.
   */
  hasShownRun(runId: string): boolean;
  /** Back to home: clear transcript, drop session_id/run params (T:13031 enterChat/back). */
  newChat(): void;

  /**
   * ADDED (PR2): swap the receipts under the user turn that was sent with
   * `receipts` for `next` — the rows re-pointed at the copy on disk once the
   * send landed, so the blob URLs they were drawn with can be revoked
   * (`shots/attach.settleReceipts`). The ARRAY IS THE ADDRESS, like the
   * hand-back's; a send whose bubble is gone settles nothing.
   */
  settleAttachments(receipts: Receipt[], next: Receipt[]): void;

  /** Release timers/aborts. */
  dispose(): void;
}

/** Deps the controller needs from its host; keeps it testable without DOM. */
export interface ControllerDeps {
  file: string | null;
  params: import("../params/store").ParamsStore;
  /**
   * BREAKOUT POSTURE: this controller drives a research-only side chat that
   * starts as a fresh session. Its first send starts it (`breakout: "1"`,
   * carrying `breakoutContext`), it never probes or attaches to another live
   * run, and every later start is `breakout: "resume"`. See server
   * `agent._start`.
   */
  breakout?: boolean;
  /** With `breakout`: the `<breakout-context>` block the first send carries. */
  breakoutContext?: string;
  /** With `breakout`: the breakout ALREADY EXISTS (a call question's, opened
   *  from its block or the call-end line). Its session is the store's
   *  `session_id`; no context is sent and every start is `breakout: "resume"`. */
  breakoutResume?: boolean;
  /** Extra fields merged into every `start` / `send` body (an expert
   *  session's `{expert: "<id>:main"}`, docs/experts.md). */
  extraStartParams?: Record<string, string>;
  /** For the working-line clock and tests. MONOTONIC as far as this file is
   *  concerned: every reader of it measures a DURATION (elapsed run time, a
   *  retry budget, a poll deadline), a test is free to hand it `() => 1_000`,
   *  and nothing may read it as a date. */
  now?: () => number;
  /**
   * WALL CLOCK — what time it is in the world, for the one thing that is not a
   * duration: the stamp a sent message wears (`addUser`'s `ts`, drawn by the
   * chat's hover clock beside a restored turn's `_row_ts`). Split off `now`
   * (PR4 review #9) because a fake or monotonic clock made that a date in 1970
   * — a test's `now: () => 1_000` stamped every bubble "1 Jan 1970, 00:00:01",
   * and `performance.now()` behind `now` would do the same in production.
   *
   * Defaults to `Date.now`, and a test that needs a deterministic STAMP sets
   * this one rather than bending the duration clock.
   */
  wallClock?: () => number;
  /** Fired after a run starts/ends so hosts can poke task lists (T:16435 chat-activity). */
  onActivity?: () => void;
  /** ADDED: the transport, injectable so bun tests drive the loop with a fake
   *  agent.py. Defaults to `protocol/agent.ts`'s `runAgent`. */
  run?: typeof import("./agent").runAgent;
  /** ADDED (owner E2E R1, F5): the transcript restore, as its own road. The
   *  host passes `protocol/history.ts`'s `fetchHistory` — the in-process
   *  `/api/claude-sessions/history` route — so a chat opens without waiting
   *  on the agent pool. Absent (tests), the
   *  loop asks `run("history")` as before. */
  history?: (
    file: string,
    sessionId: string,
  ) => Promise<import("./types").HistoryResponse & { error?: string }>;
  /** ADDED (Akshil 2026-09-11, Tasks cards → Peek): the last history answer
   *  per conversation, shared across every controller on the page. `openSession`
   *  paints from it synchronously — transcript AND cards — before the fetch
   *  lands, so a modal opened on a card the wall already loaded is instant, and
   *  the fetch that follows replaces it. Absent (tests): no cache. */
  historyCache?: {
    get(file: string, sessionId: string): import("./types").HistoryResponse | undefined;
    set(file: string, sessionId: string, res: import("./types").HistoryResponse): void;
    /** Forget one conversation — its history answer said `deleted`. Optional:
     *  a host cache without it simply keeps the entry. */
    delete?(file: string, sessionId: string): void;
  };
  /** ADDED: the comeback after a usage limit. Injectable so bun tests see the
   *  body without a server; defaults to `@platform/lib/api`'s `scheduleMessage`
   *  (POST /api/schedule). */
  schedule?: (body: {
    target: string;
    message: string;
    due: string;
    session_id: string;
    title: string;
    /** The session's agent (D2). */
    backend?: string;
  }) => Promise<unknown>;
  /** ADDED: the schedule as the server holds it, for `retireLimit` to find
   *  every comeback still booked on the session — the server's list and not a
   *  memory of what this frame posted, so a reload or a second limit hit
   *  cannot orphan one. Defaults to `getSchedule`. */
  listSchedule?: () => Promise<{
    entries: Array<{
      id: string;
      session_id: string;
      message: string;
      state: string;
      /** The comeback's other mark, beside its prompt (`CONTINUE_TITLE`). */
      title?: string;
      created?: string;
      /** A Retry now's continue / an "Ask again" copy: a person's press, never
       *  a booked comeback (`scheduled.schedComebackBookedAt`). */
      retry_of?: string;
      resent_from?: string;
    }>;
  }>;
  /** ADDED: cancels one booked comeback (`retireLimit`). Defaults to
   *  `cancelScheduledMessage`. */
  cancelSchedule?: (id: string) => Promise<unknown>;
  /** ADDED: when the newest usage-limit comeback the chat's schedule poll
   *  lists as pending on this session was booked (epoch ms, 0 none). A reply
   *  NEWER than it cancels it even when no limit row of this frame's went with
   *  it (a reload already dropped them, another window drew them) —
   *  `replyLanded`; an older run's reply (a reload re-attaching to the run
   *  before the limit) does not. Absent: only a retired limit row sends the
   *  cancel. */
  comebackBookedAt?: () => number;
  /** ADDED: `sleep` for the 400 ms poll cadence and the follow-up wait —
   *  injectable so a test runs the loop without real time (T:16377). */
  sleep?: (ms: number) => Promise<void>;
  /** ADDED: the permission mode the pickers currently show, and the model /
   *  effort they show, read at SEND time (T:16621-16623 curModel/curEffort).
   *  Falls back to the `permission` param and "" when absent. */
  model?: () => string;
  effort?: () => string;
  /** ADDED (D2): the agent the pickers currently show, read at SEND time for
   *  a chat with no session yet; a session's own `backend` outranks it. */
  backend?: () => string;
  /** ADDED: `has_pane` is the PAGE's answer, sent on every turn (T:16609). */
  /**
   * The page's answer to `has_pane`, and it is TRI-STATE: `true` a pane is
   * there, `false` there is provably none, `null` NOT DECIDED YET.
   *
   * `null` is the one that matters. `has_pane` is what decides the spawned
   * session's MCP roster — agent.py builds `mcp.json` and `--allowed-tools`
   * off it once, at spawn, and `_send` cannot repair a live host afterwards
   * (`host.json` does not even record the pane) — so a `false` sent while the
   * pane's stat was still in flight took the `app_state` tool away for the
   * whole session, and the CLI reported it as unreachable (feedback R2-10).
   * `null` sends the field EMPTY, which is agent.py's own "you decide": it
   * falls back to `_has_pane(file)`, the authority that does not race.
   */
  hasPane?: () => boolean | null;
  /** ADDED: follow-ups the CLI never delivered, handed back to the composer on
   *  a stop (`still_queued`, T:15911). Each line names its send when the page
   *  gave it one (`SendOptions.sendId`), so the page can tell a line it
   *  already took back through `onSendReturned` from one it has not — by id,
   *  never by text (Bugbot round 3, PR #1323). A line the CLI named that this
   *  page has no entry for carries no id. */
  onStranded?: (lines: StrandedLine[]) => void;
  /** ADDED: the server ACKNOWLEDGED this line — the inbox took a follow-up, or
   *  `start` / the live host's `send` answered for a turn's opening message.
   *  From here the server owns it and a reload needs nothing from the page.
   *  Named by `SendOptions.clientId`. */
  onSendDelivered?: (clientId: string) => void;
  /** ADDED: every 8th poll (~3.2 s) and once at the run's end — where PR4 hangs
   *  its artifacts read (T:16229, 16330). */
  onArtifactsTick?: () => void;
  /** ADDED: the run ended — PR2/PR3/PR4 hang `annResolveSent` / `snapInvalidate`
   *  here (T:16321-16330). */
  onRunEnded?: () => void;
  /** ADDED: the `run` param pointed at a run that does not exist — a bookmarked
   *  mid-run URL, a pruned tmp. NOT a run ending, so it is deliberately not
   *  `onRunEnded`: nothing was streamed and nothing on disk changed, so the
   *  snapshot chain is as fresh as it was. What DOES have to happen is the
   *  annotation hand-back, which is all T's own branch does (T:17792). */
  onRunAbandoned?: () => void;
  /**
   * ADDED (PR4, P4-17): put the caret back in the composer at the end of a
   * re-attach — T's `focusBox(box)` in `resumeRun`'s own `finally` (T:17866),
   * which runs on every road: a boot `?run=`, an adoption by the standing
   * watch, a scheduled message's attach. Native focused only from `autoFocus`
   * at mount, so boot-with-`run` was covered incidentally and a mid-session
   * adoption was not.
   *
   * A dep rather than a `ChatState` field because it is an ACTION with no
   * lasting truth behind it: a nonce would have to be spent, and a spent nonce
   * is a second piece of state for a gesture that is over.
   */
  focusComposer?: () => void;
  /**
   * ADDED: the `<live-app-state>` block for THIS send, or `""` when there is
   * nothing to say (no pane, or a pane that has told us nothing).
   *
   * Read at SEND time, once per outgoing message, exactly where T reads it
   * (`appStatePush()` at the top of `sendMessage`, T:16483) — the state the
   * user is describing is the state at the moment they typed, not whatever the
   * pane has drifted to by the time the run starts. Async because the DOM
   * outline is offloaded to a file first when it is large enough
   * (`AppStateWatcher.blockForSend`, T:5177-5218).
   *
   * The PULL channel (`answerAppState`) is the other half and is unrelated:
   * this is what goes out unasked with every message.
   */
  appStateBlock?: () => Promise<string>;
  /**
   * The FIRST message's file marker for a chat with no pane at all (the
   * workspace's panel): a `<live-app-state>` naming only the file the chat
   * was opened on (appState `fileOnlyBlock`), or "". Sent at `start` only,
   * and only when `appStateBlock` answered nothing. The server records a
   * chat's FILE target off the leading block alone (agent.py `_pane_file`),
   * so without it a chat opened on a canvas node's file was filed under the
   * canvas folder (Akshil, 2026-11-29).
   */
  startFileBlock?: () => string;
  /**
   * ADDED: the status-bar terminal hint for THIS send — a JSON string of
   * metadata only (focused id, title, cwd, last command/exit, age) or `""`
   * when the drawer holds no live terminal. Sent as the `terminal_hint` param
   * of `start`/`send`; agent.py turns it into one leading `<terminal-hint>`
   * line. Never terminal contents (Claude reads those with `terminal_read`).
   */
  terminalHint?: () => Promise<string>;
  /**
   * ADDED (PR2): a send whose BUBBLE WAS DROPPED — the run never launched, or a
   * follow-up never reached a live one — so the agent saw none of it and the
   * composer takes its attachments back (T:16091-16093, 16693-16720).
   *
   * The pictures are NOT revoked on this road and must not be: they are handed
   * back as pending chips showing those very thumbnails. The user attached them
   * deliberately — a capture of a moment that has passed, or a file they went
   * and found — and a failed send is not a reason to make them do it again, nor
   * could they, if what they photographed is gone.
   *
   * A DELIVERED follow-up stranded by a stop is not this: `onStranded` hands
   * those words back, and their pictures are already in the agent's hands.
   */
  onSendReturned?: (info: {
    text: string;
    attachments?: Receipt[];
    /** `SendOptions.sendId`, echoed: WHICH send came back (see its own note). */
    sendId?: string;
    /** `SendOptions.clientId`, echoed. */
    clientId?: string;
    /**
     * The send was turned away BEFORE any bubble went up (disposed, the
     * `sending` gate, nothing to send) — so `text` is not in the transcript,
     * not in the follow-up queue, and not in the composer's box, which cleared
     * on the keystroke. The caller owes those words back to the box (Bugbot,
     * PR #1074). Absent for a send that reached a bubble and then failed: that
     * one left the failure in the chat, where the reader is.
     */
    refused?: boolean;
  }) => void;
  /** A poll window held an `init` or `commands_changed` row
   *  (`PollResponse.commands_changed`, SPEC C-2): the folder's slash-command
   *  list may have moved, so the host re-fetches it once. */
  onCommandsChanged?: () => void;
}

export type { HistoryTurn };

/** A request to open a breakout; the type lives in platform (see there). */
export type { BreakoutContext, BreakoutRequest } from "@platform/lib/breakouts";
