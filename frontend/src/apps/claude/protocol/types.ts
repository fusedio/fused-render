// Wire types for `fused_render/claude_agent/agent.py` as reached through
// POST /api/claude/agent (`{action, ...fields}`). Every request field crosses
// into Python STRING-shaped (the router binds them to the handler's signature);
// nested data (`read_dirs`, `answers`, `custom`, `state`) is JSON.stringify'd
// by the caller. Response shapes are read off each handler's `return` — the
// `agent.py:line` cites point at them. Inventory: 04-core-chat.md §B/§C.

// ---- actions ---------------------------------------------------------------

/** Every `action` main() dispatches (agent.py:5187-5292). Note: there is no
 *  `once` action — "once" is a `decide` SCOPE literal (T:14098, 14548). */
export type Action =
  | "start"
  | "poll"
  | "decide"
  | "allow_denied"
  | "denied_risk"
  | "app_state"
  | "canvas_shot"
  | "canvas_shot_inbox"
  | "canvas_shot_claim"
  | "sessions"
  | "live_run"
  | "defaults"
  | "history"
  | "snapshots"
  | "snapshot_plan"
  | "snapshot_revert"
  | "shots_dir"
  | "image_to_png"
  | "terminal_command"
  | "cancel"
  | "live_host"
  | "send"
  | "send_now"
  | "unqueue"
  | "set_mode"
  | "commands"
  | "task_output"
  | "context_usage"
  | "task_stop"
  | "task_background"
  | "tasks"
  | "cards";

/** A permission mode as the CLI spells it (PERMISSION_MODES, agent.py). */
export type PermissionMode = "plan" | "prompt" | "risky" | "acceptEdits" | "auto";
/** The modes a card may switch INTO (SWITCHABLE_MODES, T:13756). */
export type SwitchableMode = "acceptEdits" | "auto" | "risky";
export type Decision = "allow" | "deny";
/** "session": every call of this tool for the rest of the chat (file tools only).
 *  "exact": this exact call (Bash: the command string) for the rest of the chat. */
export type DecisionScope = "once" | "session" | "exact";
/** The model-written read of a pending call (agent.py `_risk_fields`). */
export type RiskSeverity = "low" | "medium" | "high";
export type RiskState = "" | "pending" | "severity" | "ready" | "failed";
/** What lands on disk for a permission row: "" = still open. */
export type LandedDecision = "" | "allow" | "deny" | "expired" | "secret_save";

// ---- requests --------------------------------------------------------------

export interface StartRequest {
  file: string;
  message: string;
  /** "" = a new session (T:16605-16623). */
  session_id: string;
  /** WHICH AGENT RUNS THIS CHAT — "claude" (default) | "copilot" | "codex" | "gemini" | "opencode"
   *  (docs/COPILOT_BACKEND.md D2). Chosen at the first turn and immutable: a
   *  send into an existing session must name the session's own. */
  backend?: string;
  model: string;
  effort: string;
  /** `params.permission || "prompt"` (DEFAULT_PERMISSION, T:11911). */
  permission_mode: string;
  /** "0" | "1" — from `noPane` (T:16108-16118). */
  /** `""` is "the page has no opinion, decide it yourself" — agent.py `main`
   *  maps an empty string to `has_pane=None` and falls back to
   *  `_has_pane(file)`. Sent while the pane is still resolving, because the
   *  value is what the session's MCP roster is built off and a guess sticks
   *  for the whole session (R2-10). */
  has_pane: "0" | "1" | "";
  /** JSON array of folders granted for reading (T:16617). */
  read_dirs: string;
  /**
   * THE DRAFT THIS SEND SPENDS — `new:<file>` — and ONLY on a send with no
   * `session_id` (platform/lib/drafts.chatDraftKey).
   *
   * A chat that has never been sent keeps its half-typed message and its TASK
   * number under that key; this send is what creates the session, and the
   * number has to follow it. The page cannot prove afterwards WHICH session its
   * own send made (bugbot, PR #1118 — four rounds of inference, each with a
   * gap), so it tags the run on the way out instead: `agent._start` writes the
   * key into `meta.json` verbatim and `routers/tasks.py::_settle_new_chats`
   * reads it back. Absent on every other start, which is what keeps a
   * scheduler's first fire on the same folder from claiming the draft.
   */
  draft_key?: string;
  /**
   * THE PER-SEND CLAIM `/api/tasks/queue/admit` MINTED, when it admitted this
   * send (Bugbot, PR #1194). Proof this send is the one the project queue
   * already counted, so `routers/run.py::_folder_busy` only looks — a claim
   * it consumes rather than makes a second time. Absent for a flag-off
   * admission, or a start that never asked admission at all.
   */
  queue_claim?: string;
}

export interface PollRequest {
  run_id: string;
  /** Rides along so a poll can refuse another target's run (agent.py:5199-5203). */
  file: string;
  /** `"1"` from the React page: app-state reads come back as in-stream
   *  notice segments instead of being stripped (agent.py `app_reads`). */
  native?: string;
  /** "1" while the project queue is on: the agent then answers `inbox` rows
   *  (a mid-turn follow-up not yet in the transcript); "0" is main's payload. */
  queue?: string;
}

/** `decide` for a permission card (T:13979-13996). */
export interface DecidePermissionRequest {
  run_id: string;
  request_id: string;
  decision: Decision;
  scope: DecisionScope;
  /** "" | "auto" — "let Claude decide from here" (T:13895-13899). */
  mode: "" | SwitchableMode;
}

/** `decide` for an AskUserQuestion card (T:14059-14082). */
export interface DecideQuestionRequest {
  run_id: string;
  request_id: string;
  decision: Decision;
  scope: "once";
  /** JSON `{questionText: "label, label[, typed]"}`; omitted on deny. */
  answers?: string;
  /** JSON `{questionText: typedText}`; always sent alongside `answers`. */
  custom?: string;
}

/** `decide` for an ExitPlanMode card (T:14539-14584). */
export interface DecidePlanRequest {
  run_id: string;
  request_id: string;
  decision: Decision;
  scope: "once";
  /** "" | picker mode ∈ SWITCHABLE_MODES (landing mode on approve). */
  mode: "" | SwitchableMode;
  /** ≤ PLAN_NOTE_LIMIT (2000) chars, sent with "Keep planning". */
  note: string;
}

export type DecideRequest = DecidePermissionRequest | DecideQuestionRequest | DecidePlanRequest;

export interface AppStateRequest {
  run_id: string;
  request_id: string;
  /** JSON snapshot; never a bare null (T:15810-15836). */
  state: string;
}

/** `canvas_shot {run_id, request_id, state}` — the page's answer to a
 *  `canvas_screenshot` tool call. `state` is JSON: `{image, mime, udf}` (the
 *  picture, uploaded into the shots dir) or `{error}`. */
export interface CanvasShotRequest {
  run_id: string;
  request_id: string;
  state: string;
}

/** `canvas_shot_inbox {state}` — a canvas page's poll (D1471): `state` is its
 *  heartbeat JSON `{env, name, page_id, visible, focused, frame_up, error}`. */
export interface CanvasShotInboxRequest {
  state: string;
}

/** One request waiting on THIS page's canvas, from any run. */
export interface CanvasShotInboxRow extends CanvasShotRow {
  runId: string;
  /** This page already holds the claim (a capture in flight, or an answer
   *  that did not land). */
  claimed: boolean;
  /** When the tool stops waiting (epoch s; 0 from an older server). */
  deadline?: number;
}

export interface CanvasShotInboxResponse {
  rows: CanvasShotInboxRow[];
  error?: string;
}

/** `canvas_shot_claim {run_id, request_id, state: {page_id}}`. */
export interface CanvasShotClaimRequest {
  run_id: string;
  request_id: string;
  state: string;
}

export interface CanvasShotClaimResponse {
  claimed: boolean;
  error?: string;
}

export interface SendRequest {
  run_id: string;
  /** Must equal the session's agent; ignored otherwise (§8). */
  backend?: string;
  /** The composed outgoing wire text (T:16094-16102). */
  message: string;
  read_dirs: string;
  model: string;
  effort: string;
  permission_mode: string;
  /** See `StartRequest.queue_claim` — the same per-send proof, forwarded on a
   *  send into a folder's own live host rather than a fresh start. */
  queue_claim?: string;
}

export interface FileRequest {
  file: string;
}
/** `commands {file}` — PER AGENT (docs/COPILOT_BACKEND.md D11): an existing
 *  chat names its session (the server reads the agent off it), a new one the
 *  Agent pill's `backend`. Neither: Claude's menu, as before. */
export interface CommandsRequest {
  file: string;
  session_id?: string;
  backend?: string;
}
export interface FileSessionRequest {
  file: string;
  /** Optional for `live_run` (target as a whole), required for the rest. */
  session_id: string;
  /** `terminal_command` only: the agent whose CLI a FRESH session opens in
   *  (D2); a named session's own agent outranks it. */
  backend?: string;
  /** `"1"` from the React page (history): app-state reads come back as
   *  in-stream notice segments (agent.py `app_reads`). */
  native?: string;
  /** "1" while the project queue is on: the agent then answers `inbox` rows
   *  (a mid-turn follow-up not yet in the transcript); "0" is main's payload. */
  queue?: string;
}
export interface RunIdRequest {
  run_id: string;
}
/** `cancel` — `queued: "1"` when this page had a follow-up in flight for the
 *  turn, so agent.py ends the session tree after the interrupt rather than
 *  letting the CLI answer the queue with nobody watching. */
export interface CancelRequest extends RunIdRequest {
  queued?: string;
}
export interface SnapshotsRequest {
  file: string;
  /** "" | "0" = don't enrich (agent.py:5239-5250). */
  enrich?: string;
  /** "0" | "false" = skip difflib; absent = yes. */
  deltas?: string;
}
export interface SnapshotPlanRequest {
  file: string;
  version_id: string;
}
export interface SnapshotRevertRequest {
  file: string;
  version_id: string;
  /** Only a positive string ("1") counts (agent.py:5253-5258). */
  confirm_unique: string;
}
export interface ImageToPngRequest {
  /** The file the page just uploaded under SHOTS (agent.py:5263-5269). */
  path: string;
}

/** `cards {run_id}` — the open permission cards of a run whose REPLY has ended
 *  while a backgrounded task keeps its host alive (`run-controller`'s card
 *  watch). */
export interface CardsRequest {
  run_id: string;
}

export interface AgentRequests {
  start: StartRequest;
  poll: PollRequest;
  decide: DecideRequest;
  /** Approve the one tool call auto mode refused (agent.py `_allow_denied`). */
  allow_denied: { session_id: string; tool_use_id: string };
  /** The risk read on a call auto mode refused (agent.py `_denied_risk`). */
  denied_risk: { session_id: string; tool_use_id: string };
  app_state: AppStateRequest;
  canvas_shot: CanvasShotRequest;
  canvas_shot_inbox: CanvasShotInboxRequest;
  canvas_shot_claim: CanvasShotClaimRequest;
  sessions: FileRequest;
  live_run: FileSessionRequest;
  /** `session_id` OPTIONAL, exactly as `live_run` takes it: with one the agent
   *  answers for THAT conversation (off its own record and transcript), without
   *  one from the GLOBAL Claude preference — never from the folder. See
   *  `agent._defaults` and `ui/composer-defaults`. */
  defaults: FileRequest & { session_id?: string };
  history: FileSessionRequest;
  snapshots: SnapshotsRequest;
  snapshot_plan: SnapshotPlanRequest;
  snapshot_revert: SnapshotRevertRequest;
  shots_dir: Record<string, never>;
  image_to_png: ImageToPngRequest;
  terminal_command: FileSessionRequest;
  cancel: CancelRequest;
  live_host: FileSessionRequest;
  send: SendRequest;
  /** Ctrl+X on a line the run already holds: the `send_now` interrupt naming it. */
  send_now: { run_id: string; client_uuid: string };
  /** ↑ on a queued line the run holds: drop it before the run reads it. */
  unqueue: { run_id: string; client_uuid: string };
  /** The pill changed on a live run: apply the mode now, no message, no turn. */
  set_mode: { run_id: string; permission_mode: string };
  commands: CommandsRequest;
  task_output: TaskOutputRequest;
  /** The context popover's `/context` split, asked of the run's live host. */
  context_usage: { run_id: string } | { session_id: string };
  task_stop: TaskOutputRequest;
  task_background: TaskBackgroundRequest;
  tasks: RunTasksRequest;
  cards: CardsRequest;
}

// ---- segments (agent.py:3253 _segments_from_rows; T:15591-15635) -----------

/** WHEN a segment began — the transcript row's `timestamp` as epoch SECONDS
 *  (agent.py `_row_ts`). Absent where the row carried no clock: the live
 *  stream's delta rows never do, the persisted transcript always does. The
 *  page turns a run's stamps into "Worked for 12s · 3m ago" on `show more`
 *  (ui/run-when.ts). */
export interface SegmentClock {
  ts?: number;
  /** WHEN it ended (epoch seconds): a tool's `tool_result` row, or the
   *  finalized row that closes a streamed text (agent.py). With `ts`, how
   *  long it ran; the LAST `ended` in a reply is where the turn's "Worked
   *  for" is measured to. Absent while running or where the row had no clock. */
  ended?: number;
}
export interface TextSegment extends SegmentClock {
  kind: "text" | "update";
  text: string;
  /** Set by the server on a text that ended a run (a main-turn `result` came
   *  right after it). The fold keeps it visible even when the run is woken
   *  again with no notice at the seam. */
  final?: boolean;
}
export interface ThinkingSegment extends SegmentClock {
  kind: "thinking";
  /** Never all-whitespace — those are dropped (agent.py:3486-3487). */
  text: string;
}
export type ToolStatus = "running" | "ok" | "error";
export interface ToolImage {
  media_type: string;
  /** base64 (agent.py:3207-3208). */
  data: string;
}
export interface ToolSegment extends SegmentClock {
  kind: "tool";
  /** tool_use id, "" when the block had none. */
  id: string;
  name: string;
  /** The raw tool input; `{}` when it was not a dict. */
  input: Record<string, unknown>;
  status: ToolStatus;
  /** null while running; capped at SEGMENT_OUTPUT_CAP=4000 chars once settled. */
  output: string | null;
  images: ToolImage[];
  /** SPEC T-2: the subagent's own transcript, built by the same reader — rows
   *  whose `parent_tool_use_id` is this tool_use. One level: a subagent's own
   *  subagents are flattened into its group. Absent when it has none. */
  children?: Segment[];
  /** The `[from, to]` epoch-seconds interval this call sat on the user's
   *  approval/answer (agent.py perm-waits store); the turn's "Worked for" merges
   *  every such interval, subtracts the union and shows it as "waited". */
  waited?: [number, number];
  /** SPEC T-2: the task registry's id for the background task this call
   *  started (`Task`/`Agent`/`Monitor`/backgrounded `Bash`) — the key into
   *  `TaskRecord.id`. */
  task_id?: string;
  /** SPEC T-2: a SYNTHETIC parent — its tool_use was before this window, so
   *  only the children are real (`name: "Agent"`, `input: {}`). */
  orphan?: boolean;
  /** Only on a synthetic orphan parent (always ""). */
  detail?: string;
  /** Set when auto mode's classifier refused this call (agent.py
   *  `_classifier_denial`): its `reason`, and `allowed` once the user has
   *  approved it (`_allow_denied`). */
  denied?: { reason: string; allowed?: boolean };
}
export interface NoticeSegment extends SegmentClock {
  kind: "notice";
  text: string;
  /** From the row, may be "". */
  status: string;
  /** The background task this notice reports (absent on old transcripts). */
  task_id?: string;
  tool_use_id?: string;
  source?: "task" | "compact" | "peer" | "wake";
  /** The server's verdict that this notice re-entered a FINISHED run (a run
   *  ended, then this woke it with no user turn). `false` is a mid-run
   *  completion report. Absent on older servers: a `source: "task"` notice
   *  then counts as a wake (exchanges.ts `isRunWake`). */
  wake?: boolean;
}
/** Unknown kinds render as text (T:15630-15635). */
export type Segment = TextSegment | ThinkingSegment | ToolSegment | NoticeSegment;

// ---- permission / question / plan requests (agent.py:1403-1437) ------------

export interface QuestionOption {
  label: string;
  description?: string;
}
export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}
/** `input` of an AskUserQuestion request (ANSWERABLE_TOOL, T:13767). */
export interface QuestionInput {
  questions: Question[];
  [extra: string]: unknown;
}
/** `input` of an ExitPlanMode request (PLAN_TOOL, T:13761). */
export interface PlanInput {
  /** Markdown. */
  plan: string;
  [extra: string]: unknown;
}

export interface PermissionRow {
  id: string;
  /** Tool name: "Bash", "Edit", …, "AskUserQuestion", "ExitPlanMode". */
  tool: string;
  /**
   * The CLI's own `tool_use_id` for the call that asked — the SAME id a `tool`
   * segment carries, which is what lets a resolved card be filed back against
   * the exact chip it answered rather than matched by tool name and arrival
   * order (`Transcript.parkPlan`, feedback #18).
   *
   * Optional and possibly `""`: `permission_server.py` records whatever the CLI
   * sent, so a request raised without one — or written by an older build — has
   * nothing here and the name-and-order fallback still applies.
   */
  tool_use_id?: string;
  input: Record<string, unknown> | QuestionInput | PlanInput;
  /** 0 when absent. */
  created_at: number;
  decision: LandedDecision;
  scope: "" | DecisionScope;
  mode: "" | SwitchableMode;
  /** Set on a call the Ask-when-risky policy let through without a card: the
   *  note its chip shows ("Auto-approved · low risk"). Such a row is never a card. */
  auto?: string;
  /** The model's severity for this call, "" until `risk_state` is "severity" or "ready". Optional: an older server sends none. */
  severity?: "" | RiskSeverity;
  /** One plain-English sentence on what the call does; "" until ready. */
  risk_summary?: string;
  /** Why the Ask-when-risky policy asked, when it could not read the code the call runs ("bunx runs a package that is not read"). Set means the card shows "Not rated" and this reason, never a severity. "" or absent otherwise. */
  ask_reason?: string;
  /** "pending" while the assessment runs (the card shows a placeholder), "severity" once the severity is known and the summary is still being written, "failed" or "" shows nothing extra. */
  risk_state?: RiskState;
  /** WHY a deny nobody clicked: "abandoned" (the CLI walked away from the
   *  asking call — a subagent told to carry on; agent.py `_close_abandoned`),
   *  "cancelled" (Stop), "timeout" (the permission server gave up). "" on a
   *  click and on every allow. Optional: an older server does not send it. */
  reason?: string;
  /** `{questionText: chosenLabels}` once a question was answered, else `{}`. */
  answers: Record<string, string>;

  // -- CLIENT-ONLY annotations (run-controller.ts). Never sent to agent.py. --
  /** `tool_use_id` in this file's own camelCase, stamped once by
   *  `syncPermissions`. The wire field is snake_case because agent.py's is; the
   *  transcript reads this one because every other annotation here is
   *  camelCase, and a card-placement rule reading two spellings of one id is
   *  how the wrong one gets used. */
  toolUseId?: string;
  /** Where the card sits: `open` cards are pinned last, as one contiguous block
   *  above the status line (T:14680 pinOpenCards); a `parked` one was answered
   *  and belongs where it was answered (T:14728 parkResolvedCard). */
  placement?: "open" | "parked";
  /** The assistant turn a parked card was filed into, or null when there was no
   *  live turn to file it in (T:14732 — then it keeps its place). */
  parkedIn?: string | null;
  /** The live permission mode as of the poll that delivered this row — decides
   *  whether "let Claude decide from here" is offered (T:13895). */
  liveMode?: PermissionMode;
  /** "Could not send that: …" — the decide failed, so the controls come back
   *  (T:14113, 13999). */
  sendError?: string;
  /** THE RUN THE CARD WAS BUILT WITH (T:16325 hands `run_id` to
   *  `buildPermCard`, which closes over it). A decide posts THIS, not whatever
   *  run happens to be live at click time: a follow-up's respawn re-points the
   *  live run, and the same click would then land on a process that never asked
   *  the question. */
  runId?: string;
  /**
   * THE ANSWER IS HELD, not delivered (the project queue, `/api/tasks/queue/
   * decide`). The reader decided; the folder was busy with another task, so the
   * server stored the decision and will write it the moment the folder frees —
   * at the head of the line, ahead of every message, because an answer somebody
   * is already waiting on outranks new work.
   *
   * The value is the holder's task id ("TASK-041"), or "" when the server could
   * not name it. Present at all is what makes the card say so; the card is
   * `resolved` either way, because from the reader's side the decision is MADE —
   * it is latched, first-writer-wins, and a second click is ignored exactly as
   * it is on a delivered one.
   *
   * CLIENT-ONLY, like every annotation above it: agent.py has never heard of it,
   * and the poll that eventually reports the delivered decision simply replaces
   * the row.
   */
  queuedAhead?: string;
  /**
   * THE SAME FACT, FROM THE SERVER — and a second field rather than the one
   * above for what the one above cannot do: `queuedAhead` is stamped by the
   * click that made the decision, so it lives exactly as long as this document
   * does. Reload, or open the conversation in another tab, and the card came
   * back UNANSWERED with live buttons over a decision that is already stored and
   * waiting its turn — buttons a second reader would then press.
   *
   * `held` rides on the poll's own permission row (the server writes it for a
   * request that has an entry in `held_answers.json`), so it survives the
   * reload the annotation cannot. True means to the card exactly what
   * `queuedAhead` means: latched, no buttons, "◷ Answer queued".
   *
   * IT CARRIES NO NAME. The store is keyed by folder, not by whatever happens to
   * be holding it when a page is rebuilt, so a restored card says which folder
   * it is waiting on rather than which task — and `queuedAhead` is what names
   * the holder for as long as the page that clicked is still open.
   */
  held?: boolean;
}

/** An UNANSWERED app-state request (agent.py:1970-1996). */
export interface AppStateRow {
  id: string;
  reason: string;
  created_at: number;

  // -- CLIENT-ONLY annotations (run-controller.ts). --
  /** How many polls this request has been seen unanswered for (T:15729). */
  pollsSeen?: number;
  /** `pollsSeen` passed APP_STATE_NULL_POLLS (5, ~2 s): this is not a pane
   *  mid-reload, it is a project with no app to read, so the pane should answer
   *  with the explicit sentence rather than keep waiting (T:15726-15740). */
  waitedOut?: boolean;
  /** The run that ASKED (T:16260 passes the loop's own `run_id`). The snapshot
   *  is posted back to this run, not to whatever is live when the pane answers
   *  — a respawn in between would otherwise answer a request the new run never
   *  made. */
  runId?: string;
}

/** One parked `canvas_screenshot` call (agent `_canvas_shot_requests`): what
 *  the model asked to see. Answered by the canvas page off its own inbox
 *  (`canvas-page-shot-responder`, D1471); the chat reads none of these. */
export interface CanvasShotRow {
  id: string;
  what: "canvas" | "udf";
  /** The UDF name the model named, "" for "this chat's node". */
  udf: string;
  reason: string;
  created_at: number;
  /** The run that asked (the page's inbox rows carry it). */
  runId?: string;
}

export interface SkillRow {
  id: string;
  skill: string;
}

// ---- poll (agent.py:3799; full return 4288-4316) -------------------------

/** `"external"` is not agent.py's — it is the page's own, written by
 *  `setExternalWorking` for a turn running in someone else's process
 *  (T:17721). The working line branches on `Working.external` for its verb, so
 *  this only has to be a phase the union admits. */
export type Phase =
  | "thinking"
  | "composing"
  | "tooling"
  | "requesting"
  | "retrying"
  | "awaiting"
  | "external";

export interface RetryInfo {
  attempt: number;
  max_retries: number;
  delay_ms: number;
  status: number;
  error: string;
}

/**
 * The plan window as of the last API response (agent.py `_quota_info`, off the
 * CLI's own `rate_limit_event` row — one per response). `status` is the CLI's
 * word: `allowed`, `allowed_warning` (it crossed its own threshold; `utilization`
 * says how far), `rejected` (the turn just died on the limit; `resets_at` is the
 * epoch second the window reopens, and the comeback is scheduled on it).
 * `windows` is every window at once, keyed `five_hour` / `seven_day`.
 */
export interface Quota {
  status: "allowed" | "allowed_warning" | "rejected" | string;
  type: "five_hour" | "seven_day" | string;
  resets_at: number;
  utilization: number | null;
  windows: Record<string, { utilization: number; resets_at: number }>;
}

export interface ActivityTool {
  id: string;
  name: string;
  detail: string;
  /** Agent/Task only, and only once the streaming input has named it. */
  subagent_type?: string;
  /** Agent/Task only, when the call set them explicitly. */
  model?: string;
  effort?: string;
  /** Agent/Task only: true from `content_block_start` until the finalized
   *  input arrives, i.e. while the brief is still being written. */
  streaming?: boolean;
}
/** Latest hint that work moved into a git worktree (agent.py `_worktree_hint`).
 *  `via: "exit"` is the "work left the worktree" marker; the page clears on it. */
export interface WorktreeHint {
  path: string;
  branch: string;
  via: "bash" | "enter" | "agent" | "exit";
  label?: string;
  /** On `via: "exit"` from `git worktree remove <path>`: the absolute path
   *  removed. A different hint path stays standing. */
  removed?: string;
  /** On `via: "agent"`: the absolute worktree hint (bash/enter) the main agent
   *  was standing in when the isolated task started. The chat falls back to it
   *  once no isolated task is live. */
  prev?: WorktreeHint;
}
export interface ActivityTask {
  id: string;
  description: string;
}
/** agent.py:4307-4315. */
export interface Activity {
  tool: ActivityTool | null;
  tools_open: number;
  tool_input_bytes: number;
  thinking_tokens: number;
  hook: string;
  tasks: ActivityTask[];
  agent_rows: number;
}

/** The steady-state poll body. */
export interface PollResponse {
  text: string;
  done: boolean;
  session_id: string;
  /** The session this run resumed — "" for a fresh chat or a fork. Absent on
   *  an older agent.py. Beside `session_id` (the run's OWN id, "" until the
   *  CLI speaks on a backend that mints none) it is what tells a boot whose
   *  run this is (`run-controller` `foreignRun`). */
  resumed_from?: string;
  /** The run's agent (D2 §8). Absent on an older agent.py. */
  backend?: string;
  /** "" normally; non-empty does NOT narrow the shape. */
  error: string;
  tokens: number;
  phase: Phase;
  /** Epoch seconds the current turn began (server stamp); 0 or absent on an
   *  older agent.py. */
  turn_started_at?: number;
  /** `out.jsonl`'s length at this poll. */
  out_size?: number;
  /** The run's original first user message. */
  message: string;
  /** That message's inbox entry id — the uuid its transcript turn carries.
   *  Absent on an older agent.py. */
  message_uuid?: string;
  permissions: PermissionRow[];
  /** [] once done. */
  app_state: AppStateRow[];
  /** Live permission mode (`_live_mode`). */
  mode: PermissionMode;
  skills: SkillRow[];
  retry: RetryInfo | null;
  retry_total: number;
  retry_status: number;
  /** Absent on an older agent.py. */
  quota?: Quota | null;
  cancelled: boolean;
  /** Absent on an older agent.py; null when this window held no hint. */
  worktree_hint?: WorktreeHint | null;
  /** Absolute paths of worktree calls whose result errored in this window:
   *  the folder was never made, so the page withdraws them from its hint. */
  worktree_failed?: string[];
  tasks_pending: boolean;
  activity: Activity;
  segments: Segment[];
  /** Byte offset in out.jsonl where this payload's window starts — the poll
   *  cursor. A change while a follow-up is outstanding IS the cursor stepping
   *  past its seam (agent.py `_poll`, Bugbot #1099). Absent on an older
   *  agent.py. */
  window?: number;
  /**
   * THE CONTEXT READING MID-TURN, off the newest `message_start` (or finished
   * `assistant` row) in THIS poll's window — the same `usage` shape history
   * reports, and the same thing the CLI does with its statusline: it updates
   * after every API response, and one turn that calls six tools is seven
   * responses.
   *
   * `null` (or absent, on an older agent.py) when this poll's window held no
   * API response at all, which is most polls of a long tool call. That is
   * "nothing new to say", NEVER "no context": the page keeps the reading it
   * has. Only history is allowed to clear the meter, because only history
   * knows which conversation is on screen.
   */
  context?: ContextUsage | null;
  /**
   * Where a mid-stream follow-up was ABSORBED into the reply already streaming
   * (agent.py `_absorbed_turn_breaks`). One entry per seam, in file order,
   * each the `segments` count and the `text` length of everything BEFORE that
   * seam — so `[]` (every ordinary poll) means the payload is one turn, and
   * `[{segments: 5, text: 900}]` means `segments.slice(0, 5)` / `text.slice(0,
   * 900)` answered the previous user message and everything after it answers
   * the follow-up.
   *
   * Optional because an older agent.py does not send it, in which case the
   * loop falls back to treating the payload as one turn.
   */
  turn_breaks?: TurnBreak[];
  /**
   * FOLLOW-UPS THE LIVE RUN HAS TAKEN AND THE MODEL HAS NOT ANSWERED YET —
   * the CLI's undrained inbox, in the order they were typed (agent.py `_poll`).
   *
   * THE GAP IT CLOSES. A line typed into a running chat is absorbed by the live
   * host: it goes into the CLI's queue and is answered when the current turn
   * ends. Until then it exists in exactly two places — the CLI's stdin queue,
   * and this page's own optimistic bubble — and the second of those is client
   * memory. So a reload, or the standing watch's `refreshHistory`, replaced the
   * transcript with the JSONL, which does not have the message either (nothing
   * has consumed it), and the reader's own words simply vanished until the
   * model got to them (Akshil, 2026-09-12).
   *
   * The run has the list, so the run reports it. Absent on an older agent.py,
   * which is the same as an empty one: the optimistic bubbles are all there is.
   */
  inbox?: InboxMessage[];
  /** The uuids of the stdin lines the CLI has TAKEN (a `command_lifecycle`
   *  `started`/`completed` receipt or the `isReplay` echo), newest last. Absent
   *  on an older agent.py. */
  inbox_taken?: string[];
  /** True on a window that held an `init` or `commands_changed` row: the
   *  slash-command list may have moved, so the page re-fetches `commands`
   *  once (SPEC C-2). Absent on an older agent.py. */
  commands_changed?: boolean;
  /** SPEC T-1: every background task this run has seen — subagents, shells,
   *  monitors — running first, then by `started_at`. Absent on an older
   *  agent.py. */
  tasks?: TaskRecord[];
}

/**
 * One undrained follow-up (`PollResponse.inbox`).
 *
 * `id` is the send's own identity, stable across polls, so a bubble drawn for it
 * is the SAME bubble on the next lap rather than a new one in the same place.
 * `text` is what the reader typed. `at` is when the host took it — an ISO stamp
 * or an epoch, whichever the server sends, and this page only ever ORDERS by it.
 */
export interface InboxMessage {
  id: string;
  text: string;
  at?: string | number;
  /** The entry's identity on the wire — the page's own `client_uuid` when the
   *  send named one (a reload matches its stored lines against this). */
  uuid?: string;
  /**
   * THE HOST HAS TAKEN IT OFF THE PILE — but the transcript has not echoed it
   * back yet (the project queue's inbox, agent.py). The server lists these ANYWAY
   * and the client draws them exactly as it draws an undrained one: for the
   * reader they are the same fact, "my words are with the run", and a bubble that
   * blinked out at the drain and back in when the turn echoed would be the app
   * narrating its own plumbing. It is the echo — a real user turn — that retires
   * the bubble, and nothing else.
   */
  drained?: boolean;
}

/** One seam in a poll payload — see `PollResponse.turn_breaks`. */
export interface TurnBreak {
  /** Number of `segments` entries before the seam. */
  segments: number;
  /** Number of `text` characters before the seam. */
  text: number;
}

/** The narrow early-exit body: unknown run_id / another target (agent.py:3802,3824). */
export interface PollRefused {
  text: "";
  done: true;
  session_id: "";
  error: string;
  permissions: [];
  app_state: [];
  skills: [];
  retry: null;
  retry_total: 0;
  retry_status: 0;
  segments: [];
}

// ---- other responses ---------------------------------------------------------

/** Handlers that answer `{error}` and nothing else on failure. */
export interface ErrorOnly {
  error: string;
}

/** agent.py:2452 / 2350 (+ main()'s own guards 5188-5191).
 *
 * `session_id` is THE ID THIS TURN RUNS IN, answered at spawn: the resumed one,
 * or the uuid the server minted for a brand-new chat. Optional because an older
 * server omits it — the first poll's `session_id` is the fallback, and always
 * agrees with this one (`run-controller.ts` `noteSessionId` is a no-op the
 * second time). Having it HERE is what lets the url param, the state and the
 * running mark all happen at the send instead of one poll later. */
export type StartResponse =
  | {
      run_id: string;
      session_id?: string;
      /** The chosen fork turn predates the chat's last compaction; the server forked at that compaction row instead. */
      fork_clamped?: boolean;
      error?: undefined;
    }
  | ErrorOnly;

/** `allow_denied`'s answer: the grant is recorded, and `message` is what asks
 *  the agent to run the call again — the page sends it like any other line. */
export type AllowDeniedResponse = { allowed: string; message: string } | ErrorOnly;

/** `denied_risk`'s answer: the severity as soon as it is known, then the
 *  one-sentence summary. `state` is final at "ready" or "failed". */
export type DeniedRiskResponse =
  | { state: "pending" | "severity" | "ready" | "failed"; severity: string; summary: string }
  | ErrorOnly;

/** agent.py:2971-3038 — exactly one of the three. */
export type SendResponse = { sent: true } | { respawn: true } | ErrorOnly;
/** `set_mode`'s answer: `mode` is the page spelling now in force. */
export type SetModeResponse = { ok: true; mode: PermissionMode } | { respawn: true } | ErrorOnly;

/** agent.py:1601-1607; error branches carry only `error`. */
export type DecideResponse =
  | {
      decided: string;
      decision: "allow" | "deny" | "expired" | "secret_save";
      scope: "" | DecisionScope;
      mode: "" | SwitchableMode;
      answers: Record<string, string>;
      /** A secret card's latched deny reason (timeout, cancelled), when it has one. */
      reason?: string;
      error?: undefined;
    }
  | ErrorOnly;

/** agent.py:2015-2038. `retry: true` = un-claim and retry next poll (T:15810-15836). */
export type AppStateResponse = { answered: string } | { error: string; retry: boolean };

/** agent.py:5075-5176. `still_queued` only when the live host answered the
 *  interrupt in time; its element shape is session_host's (opaque here). */
export interface CancelResponse {
  cancelled: string;
  still_queued?: unknown[];
  /** `{uuid: typed words}` for the uuid names in `still_queued` the server can
   *  account for; a uuid it cannot is absent. */
  still_queued_text?: Record<string, string>;
}

/** agent.py:2759-2802 / 2902-2927 — "" when none. */
export interface RunIdResponse {
  run_id: string;
  /** Byte offset in `out.jsonl` of the first row that opened the run's current
   *  turn (an echo, an assistant or stream row, an init) after its last
   *  `result`; null when the open state is only trailing bookkeeping rows. */
  turn_at?: number | null;
}

/** agent.py:4396. */
export interface DefaultsResponse {
  model: string;
  effort: string;
  /** The conversation's agent, off its record (§8). Absent on an older
   *  agent.py; "" for a chat with no record. */
  backend?: string;
  source: "" | "record" | "session" | "settings";
  /** THE APP'S OWN RECORD of what this conversation runs with — written by
   *  every spawn, every send and every pill pick (`tasks_store`'s
   *  `session_settings.json`), and `""` on both for a chat that has none.
   *
   *  It rides back BESIDE the resolved pair above, rather than only inside it,
   *  because the composer has to rank it above its own `?model=`/`?effort=`
   *  params: those are a SEED for a brand-new chat (the New task card's deep
   *  link, "Fix with AI"), and a seed that outranked the record would undo a
   *  pill the reader changed mid-chat every time the page was reopened. */
  recorded: { model: string; effort: string };
}

/** agent.py:4625-4627 (`_cli_sessions`), newest first. */
export interface SessionRow {
  id: string;
  /** First human message, ≤80 chars. */
  preview: string;
  created_at: number;
  last_used: number;
  cwd: string;
  /** File the pane was opened on, "" if none. */
  pane: string;
  running: boolean;
  // ── the three below are NOT the agent's. ────────────────────────────────
  //
  // A chat whose first message was QUEUED has no transcript — nothing of it has
  // run — so `sessions` cannot list it and the landing had no row for it at all
  // (`sched/waiting-chats`). Its row is built from the `/api/tasks` listing and
  // folded into this same list, because a waiting chat is not a different kind
  // of thing from one that ran: it is the same conversation, earlier.
  //
  // Absent on every row the agent produced, which is what tells the two apart.
  /** The leader entry this conversation is waiting AS — its only name until the
   *  scheduler gives it a session (`platform/lib/queue.QUEUED_PARAM`). */
  queuedEntry?: string;
  /** Its number, for the row: the task exists the moment the entry does. */
  taskId?: string;
  /** The Claude session its leader's run has opened, when the tasks read already
   *  knows one — "" otherwise. Only the MERGE reads it (`mergeWaitingChats`): a
   *  conversation whose transcript has landed is listed by that session id and
   *  by this entry key at the same time for one lap, and this is what lets the
   *  two be recognised as one chat. */
  leaderSession?: string;
  /** Where the row opens — the queued chat URL, built once where the task's own
   *  target is in hand rather than re-derived by the component drawing it. */
  href?: string;
}
export interface SessionsResponse {
  sessions: SessionRow[];
}

/** agent.py:5024-5025 / 4990-5050. */
export interface HistoryUserTurn {
  role: "user";
  /** App-state block stripped. */
  text: string;
  uuid: string;
  /** The uuids of earlier copies of this message that the usage limit made
   *  us send again, folded into this one (agent.py `_collapse_limit_resends`,
   *  D1707). */
  aliases?: string[];
  /** The transcript record's own `timestamp`, as epoch SECONDS (agent.py
   *  `_row_ts`). ABSENT — never `0` — on a row with no parseable stamp, which
   *  is why it is optional rather than defaulted: `0` is a real instant and the
   *  hover would confidently show 1970. User turns only. */
  ts?: number;
}
export interface HistoryAssistantTurn {
  role: "assistant";
  text: string;
  /** The transcript record that OPENED this reply (agent.py `_history`). The
   *  only identity a restored reply keeps across a re-read, which is what the
   *  chat's fold state is remembered by (`ui/Transcript.foldKey`). Optional: an
   *  older server sends none and the turn falls back to its position key. */
  uuid?: string;
  /** Absent on a text-only turn (agent.py:5041). */
  segments?: Segment[];
  /** Only on the LAST turn and only when true (agent.py:5049-5050). */
  stopped?: true;
  /** When the reply OPENED, epoch seconds (its first record's `_row_ts`).
   *  Not `ts`: nothing draws it. Absent on an older server or an unstamped row. */
  at?: number;
}
/** A turn that FAILED — Claude Code's own `isApiErrorMessage` record (no
 *  network, a 429, an exhausted usage limit), which agent.py `_history` lifts
 *  out of the assistant stream so a restored conversation shows the failure in
 *  red exactly as the live run did (agent.py `_is_api_error_row`). */
export interface HistoryErrorTurn {
  role: "error";
  text: string;
  /** The transcript's `quotaLimits` on a failed row — only a limit hit has it. */
  quota?: Quota;
  /** When it failed, epoch seconds (`_row_ts`). Absent on an older server. */
  at?: number;
}
/** Claude Code's compaction summary (`isCompactSummary` user record), lifted
 *  out of the user stream by agent.py `_history` so it draws as a divider and
 *  not a screenful-tall bubble. Token counts are absent when the boundary did
 *  not carry them. */
export interface HistoryCompactTurn {
  role: "compact";
  /** The summary body, preamble stripped. */
  text: string;
  uuid?: string;
  trigger?: string;
  pre_tokens?: number;
  post_tokens?: number;
}
/** An ended call in a browser tab bound to this chat: ONE app-written markdown
 *  line ("Call on <site> · <duration> · [Transcript](…) · [Notes](…)") whose
 *  link hrefs are percent-encoded absolute local paths. Stored beside the
 *  transcript, merged in chronologically by the server. */
export interface HistoryCallTurn {
  role: "call";
  text: string;
  /** Epoch seconds. */
  at?: number;
  /** "call:<id>". */
  uuid?: string;
}
export type HistoryTurn =
  | HistoryUserTurn
  | HistoryAssistantTurn
  | HistoryErrorTurn
  | HistoryCompactTurn
  | HistoryCallTurn;
export interface TranscriptStat {
  path: string;
  mtime: number;
  size: number;
  /** Revision counter of the session's call lines; absent = 0. Compared by
   *  the live watch (`followDecision`) next to mtime/size. */
  calls?: number;
}
export interface HistoryResponse {
  turns: HistoryTurn[];
  transcript: TranscriptStat;
  /** The conversation's agent, by the root its transcript lives under (§8).
   *  Absent on an older agent.py. */
  backend?: string;
  /** The worktree hint the transcript's tool calls end on (agent.py `_history`). */
  worktree_hint?: WorktreeHint | null;
  /** agent.py `_history_live`: the run still going for this chat, with its
   *  cards, so transcript and card paint in one frame. `""` = nothing live (an
   *  answer too); absent = an older server, and the page discovers as before. */
  live_run?: string;
  /** agent.py `_session_task_registry`: the run whose HOST is still alive,
   *  when no turn is open (`live_run` ""), so Stop/Output can address `tasks`. */
  tasks_run?: string;
  /** The transcript is gone AND the task was deleted (`/api/tasks/erase`
   *  tombstoned it): a stale row was pressed. Absent for a chat that has not
   *  written its first row yet — the other way a transcript can be missing. */
  deleted?: boolean;
  permissions?: PermissionRow[];
  mode?: PermissionMode | "";
  /**
   * THE LIVE RUN'S UNDRAINED FOLLOW-UPS — the same list `PollResponse.inbox`
   * carries, on the read a RELOADING chat makes first (agent.py `_history_live`).
   *
   * This is the half that actually fixes the reload. The poll's copy keeps the
   * bubbles up while a page stays open; a page that comes BACK reads `history`
   * before it has a run to poll, and without the list here the reader's held
   * follow-ups would be missing for the whole of that window — which is exactly
   * the moment they are looking for them. Only meaningful beside `live_run`:
   * nothing is held when nothing is running.
   */
  inbox?: InboxMessage[];
  /** The uuids of the stdin lines the CLI has TAKEN (a `command_lifecycle`
   *  `started`/`completed` receipt or the `isReplay` echo), newest last. Absent
   *  on an older agent.py. */
  inbox_taken?: string[];
  /**
   * HOW FULL THE MODEL'S CONTEXT WINDOW IS, off the LATEST USABLE assistant
   * record's `message.usage` (agent.py `_context_usage` / `_usage_row`).
   *
   * `null` when no reply has carried usage yet (a brand-new chat, an older
   * transcript, a compaction whose `postTokens` the boundary row did not
   * record): the composer draws no meter at all rather than a truthful-looking
   * 0%, which is what the CLI's own statusline does too — `current_usage` is
   * `null` until the next API call. Optional on the wire for an older server,
   * same reading.
   */
  context?: ContextUsage | null;
  /** SPEC T-1: the task registry of this session's LAST run, while its run
   *  dir is still on disk; `[]` otherwise. Absent on an older server. */
  tasks?: TaskRecord[];
}

/**
 * ONE REPLY'S `usage`, as the API reported it — the four counts RAW, not summed.
 *
 * Raw because the two readings drawn off it have different numerators: the
 * pill's percentage is input-only (`input + cache_creation + cache_read`, the
 * statusline's own definition, which the docs state does NOT include output)
 * and the auto-compact arithmetic behind the warning line adds `output_tokens`
 * in. Summing on the wire would force one of the two to be wrong;
 * `ui/context-window.ts` owns both sums.
 *
 * `model` is the id that reply was made with, which is what decides the
 * window's SIZE (`[1m]`, Sonnet 5, Fable, Opus 5 → a million; everything else
 * 200k) — "" when the row does not say, and the composer falls back to the
 * picker's value. `compacted` marks a reading taken from a `compact_boundary`
 * row's own `postTokens` rather than from the API: an ESTIMATE the compactor
 * made, which the meter labels as one.
 */
export interface ContextUsage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  model: string;
  /** The model's context window in tokens AS THE CLI REPORTED IT (the
   *  `result` row's `modelUsage.<model>.contextWindow`, learned by agent.py).
   *  `null`/absent when no reply has named this model yet — the page's own
   *  table stands in. Wins over the table, which is the one that goes stale.
   *  A Copilot session's comes from its host instead (ACP
   *  `usage_update.size`, docs/COPILOT_BACKEND.md §4). */
  window?: number | null;
  /** The auto-compact window the USER configured (the
   *  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env var or the `autoCompactWindow`
   *  setting, resolved by agent.py for the run's folder). Absent when none is
   *  set; the CLI compacts at `min(window, compact_window)`. */
  compact_window?: number | null;
  compacted: boolean;
}

/** agent.py:904 / 868,883. */
export type TerminalCommandResponse = { command: string; cwd: string; error?: undefined } | ErrorOnly;

/** agent.py:1136. */
export type ShotsDirResponse = { dir: string; error?: undefined } | ErrorOnly;

/** agent.py:1344. */
export type ImageToPngResponse =
  | {
      path: string;
      width: number;
      height: number;
      bytes: number;
      source_w: number;
      source_h: number;
      error?: undefined;
    }
  | ErrorOnly;

// ---- snapshots (shared/file_history.py via agent.py:4650-4830) --------------

export interface SnapshotCurrent {
  exists: boolean;
  size: number;
  lines: number | null;
}
export interface SnapshotVersion {
  id: string;
  session: string;
  version: number;
  existed: boolean;
  path: string | null;
  mtime: number;
  size: number;
  lines: number | null;
  differs: boolean;
  added: number;
  removed: number;
  exact: boolean;
}
export interface SnapshotBlocker {
  session: string;
  version: number | null;
  mtime: number | null;
  reason: string;
}
/** file_history.timeline() (857-892). */
export interface SnapshotsTimeline {
  file: string;
  hash: string;
  available: boolean;
  writable: boolean;
  writable_reason: string;
  current: SnapshotCurrent;
  versions: SnapshotVersion[];
  position: string | null;
  revert: string | null;
  offer: boolean;
  offer_reason: string;
  at_earliest: boolean;
  unconfirmed: boolean;
  blocking: SnapshotBlocker[];
  enriched: boolean;
  unique_current: boolean;
  skipped: SnapshotBlocker[];
  note: string;
}
export type SnapshotsResponse = SnapshotsTimeline | ErrorOnly;

export interface SnapshotDiff {
  lines: string[];
  changed: number;
  truncated: boolean;
  reason: string;
}
export interface SnapshotPlanOk {
  ok: true;
  id: string;
  session: string;
  version: number;
  action: "restore" | "delete";
  added: number;
  removed: number;
  exact: boolean;
  diff: SnapshotDiff;
  mtime: number;
  current: SnapshotCurrent;
  position: string | null;
  target: { size: number; lines: number | null; existed: boolean };
  unique_current: boolean;
  at_earliest: false;
  unconfirmed: false;
  blocking: [];
  skipped: SnapshotBlocker[];
  writable: true;
  writable_reason: "";
}
export interface SnapshotPlanRefused {
  ok: false;
  at_earliest: boolean;
  unconfirmed: boolean;
  blocking: SnapshotBlocker[];
  skipped: SnapshotBlocker[];
  current: SnapshotCurrent;
  error: string;
}
export type SnapshotPlanResponse = SnapshotPlanOk | SnapshotPlanRefused | ErrorOnly;

/** agent.py:4786-4827. */
export type SnapshotRevertResponse =
  | {
      ok: true;
      action: "restore" | "delete";
      id: string;
      bytes: number;
      /** Absent when the post-revert timeline re-read failed. */
      timeline?: SnapshotsTimeline;
    }
  | SnapshotPlanRefused
  | { error: string; plan?: SnapshotPlanOk };

export interface AgentResponses {
  start: StartResponse;
  poll: PollResponse | PollRefused;
  decide: DecideResponse;
  allow_denied: AllowDeniedResponse;
  denied_risk: DeniedRiskResponse;
  app_state: AppStateResponse;
  canvas_shot: AppStateResponse;
  canvas_shot_inbox: CanvasShotInboxResponse;
  canvas_shot_claim: CanvasShotClaimResponse;
  sessions: SessionsResponse | ErrorOnly;
  live_run: RunIdResponse | ErrorOnly;
  defaults: DefaultsResponse | ErrorOnly;
  history: HistoryResponse | ErrorOnly;
  snapshots: SnapshotsResponse;
  snapshot_plan: SnapshotPlanResponse;
  snapshot_revert: SnapshotRevertResponse;
  shots_dir: ShotsDirResponse;
  image_to_png: ImageToPngResponse;
  terminal_command: TerminalCommandResponse;
  cancel: CancelResponse;
  live_host: RunIdResponse | ErrorOnly;
  send: SendResponse;
  send_now: { sent: boolean } | ErrorOnly;
  /** `text` is the line as typed, present when `cancelled`. */
  unqueue: { cancelled: boolean; text?: string } | ErrorOnly;
  set_mode: SetModeResponse;
  commands: CommandsResponse | ErrorOnly;
  task_output: TaskOutputResponse | ErrorOnly;
  context_usage: ContextBreakdown | ErrorOnly;
  task_stop: TaskStopResponse | ErrorOnly;
  task_background: TaskBackgroundResponse | ErrorOnly;
  tasks: RunTasksResponse | ErrorOnly;
  cards: CardsResponse | ErrorOnly;
}

/** `cards {run_id}`. `permissions` and `mode` are exactly `poll`'s (agent.py
 *  `_permissions` / `_live_mode`); `mode` is "" when the run dir has none. */
export interface CardsResponse {
  /** The run's host is still up. */
  alive: boolean;
  /** A backgrounded shell / Monitor / subagent is still running on it. */
  tasks_pending: boolean;
  permissions: PermissionRow[];
  mode: PermissionMode | "";
}

/** One slash command the CLI (or the disk scan) knows (SPEC C-2). */
export interface CommandRow {
  name: string;
  description: string;
  source: string;
}

/** `commands {file}` — the folder's slash-command list. `from: "cli"` when the
 *  last session's `init` row was captured, `"disk"` for the fallback scan. */
export interface CommandsResponse {
  commands: CommandRow[];
  agents: string[];
  stale: boolean;
  from: "cli" | "disk";
}

// ---- sibling scripts ---------------------------------------------------------

/** `./app.py {dir}` (T:5417): the folder's entry html, "" / absent when none. */
export interface AppEntryResponse {
  entry?: string;
  error?: string;
}

/** `./artifacts.py` (T:18482-18553): `{action:"list", file}` and friends. */
export interface ArtifactsListResponse {
  artifacts?: unknown[];
  error?: string;
}

// ---- background tasks (SPEC T) -----------------------------------------------

export type TaskKind = "shell" | "agent" | "monitor" | "other";
/** `unknown`: the run that owned the task is gone while the task was still
 *  active (agent.py on a restore; the page itself when a run ends) — its real
 *  outcome was never reported. `ended_at` is null then. */
export type TaskStatus = "running" | "completed" | "failed" | "killed" | "paused" | "pending" | "unknown";
export interface TaskUsage {
  total_tokens: number;
  tool_uses: number;
  duration_ms: number;
}
/** One entry of `<run_dir>/bg_tasks.json` (agent.py task registry, SPEC T-1). */
export interface TaskRecord {
  id: string;
  description: string;
  kind: TaskKind;
  /** The raw CLI `task_type` (`local_bash`, `local_agent`, `monitor_mcp`…), "" when unknown. */
  type: string;
  /** "" unless an agent. */
  subagent_type: string;
  /** "worktree" when the agent was started with isolation: "worktree", else "". */
  isolation: string;
  /** The Agent call's explicit `model` / `effort`, "" when it set none (inherits). */
  model?: string;
  effort?: string;
  /** "" unless known — the `ToolSegment.id` this task was started by. */
  tool_use_id: string;
  status: TaskStatus;
  /** Wall clock, epoch SECONDS. */
  started_at: number;
  ended_at: number | null;
  backgrounded: boolean;
  usage: TaskUsage | null;
  error: string;
  /** The last `task_notification` summary. */
  summary: string;
  /** Notifications seen — a monitor's line count. */
  events: number;
}
/** `task_output {run_id, task_id}` (SPEC T-3). */
export interface TaskOutputRequest {
  run_id: string;
  task_id: string;
}
/** `tasks {run_id}` (agent.py `_run_tasks`): the panel of a run whose TURN
 *  is over while its session host runs background work on. */
export interface RunTasksRequest {
  run_id: string;
}
export interface RunTasksResponse {
  /** The run's registry, caught up from `out.jsonl` while the host lives;
   *  still-active records read `unknown` once it is gone. */
  tasks: TaskRecord[];
  /** The host is alive AND a record is still active. */
  tasks_pending: boolean;
  host_alive: boolean;
  error?: undefined;
}
/** `task_stop {run_id, task_id}`: `{ok: true}` once the CLI accepted it. */
export interface TaskStopResponse {
  ok: true;
  error?: undefined;
}
/** `task_background {run_id, tool_use_id}` (agent.py `_task_background`): send
 *  the running foreground Bash call to the background. */
export interface TaskBackgroundRequest {
  run_id: string;
  tool_use_id: string;
}
/** `task_background`: `{ok: true, backgrounded}` once the CLI answered; the
 *  Bash tool then returns "manually backgrounded" and the turn carries on. */
export interface TaskBackgroundResponse {
  ok: true;
  backgrounded: boolean;
  error?: undefined;
}
/** What a `/context` row is (CLI `kind`): `deferred` rows are tool schemas
 *  loaded on demand, outside the window and the usage math. */
export type ContextCategoryKind = "used" | "free" | "buffer" | "deferred";
/** One `/context` row (agent.py `_context_breakdown`). `color` is the CLI's
 *  theme key (`promptBorder`, `cyan_FOR_SUBAGENTS_ONLY`, ...). */
export interface ContextCategory {
  id: string;
  name: string;
  tokens: number;
  color: string;
  kind: ContextCategoryKind;
}
export interface ContextDetailItem {
  name: string;
  tokens: number;
  /** MCP rows are per server: how many tools it holds. */
  count?: number;
}
/** A row's drill-down: the top eight by tokens, the rest tallied. */
export interface ContextDetail {
  items: ContextDetailItem[];
  more: number;
  more_tokens: number;
}
/** `context_usage {run_id}`: `get_context_usage` (detail "summary"), trimmed. */
export interface ContextBreakdown {
  categories: ContextCategory[];
  /** Keyed by the category id each list splits. */
  details: Record<string, ContextDetail>;
  total_tokens: number;
  max_tokens: number;
  model: string;
  /** The host has gone; this is the last answer it gave, saved server-side. */
  stale?: boolean;
  error?: undefined;
}
export interface TaskOutputResponse {
  /** The tail, capped at 64 KiB (`truncated` says when it was cut). */
  output: string;
  status: string;
  truncated: boolean;
  error?: undefined;
}
