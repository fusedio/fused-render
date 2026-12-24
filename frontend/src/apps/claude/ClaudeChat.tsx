// THE ROOT of the native chat: the token-scoped `.chat-root` box, the layout
// variants, the boot branch, and the wiring between `protocol/run-controller`
// and everything in `ui/` and `pane/`.
//
// Sources: T's boot IIFE (T:19178-19296) for the branch and its 1.5 s ask race,
// T:16336 for the end-of-run `typer.finish` → `attachCodeCopy` ordering,
// T:15947-15978 for Escape, T:14652-14663 for the narrow hard block, and
// inventories 00 §1e / 01 §A+§G / 04 §F / 05 §G. Nothing here talks to the
// shell: hosts hand facts down as props and get hops back through `onNavigate`.
//
// WHAT THE IFRAME USED TO BUY, and where each of those now lives (00 §1e):
//   * param isolation   → `params/store.ts` (a memory store per mount)
//   * its own scroller  → `.chat-root` is a full-height flex column and
//                         `Transcript`'s `.chat-logwrap` is the one scroller
//                         (the host cards are `overflow: hidden`)
//   * focus             → `autoFocus`, threaded to the composer's textarea
//   * CSS cuts          → `styles/chat.css`'s `.chat-compact` / `.chat-only` /
//                         `.chat-peek` blocks
//   * the ready signal  → `onReady`, which replaces `dataset.chatReady`
//   * the activity poke → `onActivity`: the controller announces on THIS
//                         document, `stampChatActivity` tells every other one
//                         (T:16435)
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { IS_EMBED, confirmLeave, navigateUrl, registerDraftHold, registerLeaveGuard } from "@platform/lib/router";
import { canonFsPath } from "@platform/lib/path-url";
import { currentPageUrl, openInNewTab, takeNewTabClick, topWorkspaceHost } from "@platform/lib/workspace-bridge";
import { focusIsElsewhere, registerChatComposer, writeBoxText, type NewTaskHere } from "@platform/lib/chat-focus";
import { useWebPlace, webStartFor, type WebTabStart } from "@platform/lib/web-chat";
import { useBrowserAssist } from "@platform/lib/browser-flag";
import { profilesOn, useBrowserProfilesWhile } from "@platform/lib/browser-profiles";
import { CHAT_ACTIVITY_KEY } from "@platform/lib/tasksChanged";
import {
  chatDraftKey,
  fetchChatDraft,
  newTaskDraftId,
  saveChatDraft,
  taskDraftKey,
  type TaskDraftForm,
} from "@platform/lib/drafts";
import { spendHeldDraft, subscribeHeldDraft, takeHeldDraft } from "@platform/lib/held-draft-handoff";
import { TaskPrChip } from "@platform/ui/TaskPrChip";
import { draftUpdatedAt, isDraftTask } from "@shell/tasks-lib";
import { COMPOSER_DRAFT_EVENT, buildBreakoutContext, exchangeKeys, liveKeys, type BreakoutExpert, type ComposerDraftDetail } from "@platform/lib/breakouts";
import { listExperts } from "@platform/lib/experts";

import { createUrlParamsStore, type ParamsSnapshot, type ParamsStore } from "./params/store";
import { mirrorParams } from "./params/mirror";
import { useChatParam } from "./params/useChatParams";
import { fetchHistory, sharedHistoryCache } from "./protocol/history";
import type { BreakoutContext, BreakoutRequest, ChatController, SendOptions, StrandedLine, Turn, UserTurn } from "./protocol/controller-api";
import type { PermissionMode, TaskRecord } from "./protocol/types";
import { watchStreamTeardown, watchTopOrigin } from "./shots";
import type { Attachment, CaptureResult, Receipt } from "./shots/types";
import { enhanceCodeBlocks } from "./protocol/markdown";
import { createChatController } from "./protocol/run-controller";
import { CHAT_SHARED_KEYS, acquireSharedChat, adoptKey, type HostSeat, type SharedChat } from "./protocol/chat-store";
import { finishedTailText, parseTailKey, streamingTailOf } from "./protocol/segments";
import { createTyper, type Typer } from "./protocol/typer";
import { createFrameClock } from "./ui/frameClock";
import {
  AnnBar,
  AnnChips,
  barFit,
  AnnPins,
  AnnPopover,
  chatNotesKey,
  createChatNotesKeep,
  createRecorder,
  isDoneChord,
  isSendableNow,
  NAV_LOCKED_REASON,
  pathOf,
  recClockText,
  RecControls,
  transcribe,
  ANN_MODE_PARAM,
  useAnnotations,
  walkthroughOwns,
  warmTranscriber,
  type AnnAnchor,
  type AnnBarHandlers,
  type AnnMode,
  type AnnotationsApi,
  type AnnPage,
  type AnnRecorder,
  type Annotation,
  type RecAnchor,
  type RecAnnotation,
  type Recorder,
} from "./ann";
import { captureAudio, captureSources } from "@platform/lib/capture-audio";
import { voiceFailedLine, type VoiceFailure } from "@platform/lib/dictation";
import { terminalHintObject } from "@platform/lib/terminalFocus";
import { annPageName, breakoutContextIn, composeOutgoing, formatAnnotations, isInterruptMark, type AnnotationWire } from "./protocol/wire";
import { getStream, isNativeOff, noteSourcesProbe, shotsDir } from "./shots";
import {
  AppPane,
  createAppStateWatcher,
  fileOnlyBlock,
  homePlaceholderFor,
  LeftModePicker,
  pickerHost,
  SplitDivider,
  useAppStateResponder,
  useNarrowView,
  usePaneState,
  useSplit,
  ViewToggle,
  type PaneNoun,
  type PaneSrcFlags,
  type TargetNoun,
} from "./pane";
import {
  AnnStrip,
  ArtStrip,
  AttachTray,
  BreakoutContextChip,
  Kebab,
  knownTaskId,
  CardPolicyProvider,
  Composer,
  createCardPolicy,
  draftHref,
  Home,
  openCardIds,
  resetCardPolicy,
  liveViewable,
  HeadsUp,
  RecapFold,
  SchedBlock,
  SentPop,
  settleReceipts,
  ShotViewer,
  Topbar,
  Transcript,
  NO_TARGET_SAID,
  TroubleView,
  ATTACH_API,
  mergeSendOptions,
  sendBlocks,
  useArtStrip,
  useAttachments,
  useAwayRecap,
  useHeadsUp,
  countUserTurns,
  useFitStrip,
  useComposerDefaults,
  useRecentTasks,
  useRepairScroll,
  useSessionTask,
  useTaskId,
  useLimitWord,
  type TranscriptTail,
  type Viewable,
  AgentProvider,
} from "./ui";
import { WaitingBar, waitingKind, waitingSecretLabel } from "./ui/WaitingBar";
import {
  answerTextOf,
  composerCardPlaceholder,
  composerSecret,
  composerCardRoute,
  composerCards,
  composerQuestion,
  runComposerCardRoute,
  withAnswerText,
} from "./ui/composerCard";
import { useComposerTypingGuard } from "./ui/composerTypingGuard";
import { advanceQuestion, useQuestionBusy, useQuestionDraft } from "./ui/questionDrafts";
import type { ComposerAnswer } from "./ui/Composer";
import { questionModel } from "./protocol/summaries";
import { BreakoutSelectionBar } from "./ui/BreakoutSelectionBar";
import { EXPERT_BREAKOUT_TOOL } from "./experts/tool-labels";
import { pickDefault, pickPlan } from "./ui/TurnPick";
import {
  AGENT_PREFS_URL,
  agentLabel,
  capsOf,
  effortsForModel,
  isBackendEnabled,
  modelLabelsOf,
  modelsOf,
  useAgentBackends,
} from "@platform/lib/agent-backends";
import { debugSentEnabled } from "./ui/debug-sent";
import { sessionSeed } from "./ui/useRecentTasks";
import { takenAskBackend } from "@platform/lib/pending-claude-ask";
import { classifyCommand, type ClassifiedCommand } from "./protocol/commands";
import { useSlashCommands } from "./ui/useSlashCommands";
import { planLocalCommand } from "./ui/local-commands";
import { REMOTE_CONTROL_CONNECTING, RemoteControlConfirm, RemoteControlNote, useRemoteControl } from "./ui/RemoteControl";
import { notify } from "@platform/lib/notifications";
import { LeaveChatModal } from "./ui/LeaveChatModal";
import { createLeaveQuestion, leaveHeld, type LeaveHeld } from "./ui/leave-ask";
import { WorktreeMenu, paneChatUrl, type WorktreeRequest } from "./ui";
import { isLanHost } from "@platform/lib/host";
import { WorktreeHintChip, breakoutCwdFor, shownWorktreeHint } from "./ui/WorktreeHintChip";
import { PlaceTags } from "@shell/claude-rail/PlaceTags";
import { ComposerTop } from "./ui/composer-top";
import { CallHandoff } from "./ui/call-handoff";
import { PlaceSwitchRow, SwitchBackFace, placeName } from "./ui/PlaceSwitchRow";
// THE HEAD'S GIT MENU (shell/TaskGitMenu; Akshil, 2026-12-02): the branch /
// worktrees, the task's PRs and Open Git behind one icon, in every head.
import { TaskGitMenu } from "@shell/TaskGitMenu";
// THE ONE TASK HEAD (shell/TaskHead; design.md "One task head, everywhere"):
// the strip and the identity line below are one head — the same one every
// other task view draws.
import { TaskHead } from "@shell/TaskHead";
import { openInTasksItem, openInTasksProps } from "@platform/ui/openInTasks";
import { TaskPeekProject } from "@shell/TaskPeekWho";
import {
  StatusIcon,
  lendLimitRetryPick,
  onLimitRetryTaken,
  limitRetryInFlight,
  performLimitRetry,
  useLimitRetrying,
} from "@shell/ScheduleTaskViews";
import { shortTaskId, taskHomeTarget } from "@shell/tasks-lib";
import { AgentMark } from "@platform/ui/AgentMark";
import { queueCaption } from "@platform/lib/queue";
import { chipPath, hasWhereTag, homeSplit, homeTask, isTasksUrl, ownPlace, placeTabHref, railScope, standsInProfile, switchToneOf, webProfileDir } from "@shell/claude-rail/claude-rail-lib";
import { PanelHomeContext } from "./ui/panel-home";
import { notePillClick, SuggestionPills, useSuggestionPills, type Pill } from "./ui/SuggestionPills";
import { CallQuestions } from "./ui/CallQuestionBlock";
import { hasBrowserTools, pillTargetOf } from "./ui/pills-lib";
import { PILL_RUN_EVENT, takePillFollowUp } from "@platform/lib/pill-run";
import { taskInPane } from "./ui/list-rows";
import { AgentPeekContext, AllowDeniedContext, AutoApprovedContext, ChatBusyContext, DeniedRiskContext, TasksChip, TasksContext, tasksPanelScope, useTasksOpen } from "./ui";
import { FilePreviewProvider } from "./ui/filePreview";
import { QueuedStrip } from "./ui/QueuedStrip";
import { TaskStuckBanner } from "./ui/TaskStuckBanner";
import { stripTasksFor } from "./protocol/exchanges";
import { agentModelLabel, statusLabel, taskIndex } from "./protocol/tasks";
import { recapAnchor } from "./protocol/recap";
import {
  queueEnabled,
  queueFlagReady,
  useProjectQueueEnabled,
  useChatRecapEnabled,
} from "./feature-flag";
import { WaitingCard, WaitingRow } from "./ui/Waiting";
import { copyToTaskShots } from "./ui/taskShots";
import type { DraftAttachment } from "@platform/lib/drafts";
import { troubleFromError } from "./protocol/trouble";
import {
  RETRY_PRESS_TIMEOUT_MS,
  limitedModelOf,
  switchModelFor,
  queuedRetryStep,
  retryPressAwaits,
  retryPressStep,
  retryPressTimes,
  type QueuedRetryWatch,
} from "./protocol/quota";
import { retryEntrySpent } from "./sched/scheduled";
import { useSchedule } from "./sched/useSchedule";
import type { QueueFacts } from "@platform/lib/queue";
import { PENDING_KEY_PREFIX, QUEUED_PARAM } from "@platform/lib/queue";
import {
  NO_DROPPED,
  emptyAfterDrop,
  pruneDropped,
  useLiveSeeds,
  headerQueue,
  headerTaskId,
  waitingFacts,
  waitingRows,
} from "./sched/waiting";
import type { WaitingSeed } from "./sched/waiting";
import { leaderSession, useQueuedLeader } from "./sched/queue-leader";
import { queuedLines } from "./protocol/queued-lines";
import { createLiveWatch } from "./live/watch";
import {
  type OutboxEntry,
  type PendingLine,
  loadPending,
  savePending,
  splitPending,
  popNewest,
  pushBack,
  pushFront,
  pushFrontAll,
  shiftOldestSendable,
  takeById,
} from "./ui/outbox";
import {
  admitQueueSend,
  cancelScheduledMessage,
  mutateJson,
  forceStart,
  getClaudeSessionLiveness,
  type Task,
  type TaskWeb,
} from "@platform/lib/api";
import { hasAgentPeeks, openAgentPeek, publishPeekTurns, useAgentPeeks } from "./agent-peeks";
import { GATE_FALLBACK_MS, useFallbackAfter } from "@platform/lib/clock";
import { X } from "lucide-react";
import "./styles/ann.css";
import "./styles/chat.css";
import "./styles/hljs.css";

/** The "Fix with AI" prompt text a host hands over (explorer claude-ask.ts). */
export type ClaudeAsk = string;

/** "url" = the shell URL (sidebar / content / canvas); a store = in-memory
 *  (cards / peek / panel / tab). design.md §2. */
export type ChatParamsSource = "url" | ParamsStore;

/** T:19176 `ASK_DETECTION_TIMEOUT_MS` — the bound on the ask branch's wait for
 *  model/effort detection. Comfortably longer than the warm-venv case this wait
 *  exists for, short enough that a cold one still sends before the reader
 *  wonders whether anything happened. */
export const ASK_DETECTION_TIMEOUT_MS = 1500;

// T:16435 — the cross-document poke, CHAT_ACTIVITY_KEY (one home:
// @platform/lib/tasksChanged, D1386). `storage` fires only on a CHANGED value
// and never in the writing document, which is exactly the shape needed; the
// clock plus a nonce (stampChatActivity) means two panes stamping in the same
// millisecond cannot swallow each other's poke.

/** How often the HOST's app-state frame is looked up again (`annotateTarget`).
 *  The mark moves with the host's own mode switcher and goes when it shows a
 *  listing, so this is a live fact and not a boot one — T re-reads it on the
 *  same kind of tick (`annPollTarget`). Fast enough that the mark is in hand
 *  long before the reader's first message, cheap enough to be a `querySelector`
 *  twice a second. */
export const HOST_PANE_POLL_MS = 500;

export interface BreakoutControl {
  available: boolean;
  picking: boolean;
  toggle: () => void;
}

export interface ClaudeChatProps {
  /** `_file`: folder | file | null. */
  file: string | null;
  /** `chat_only=1` → no left pane. */
  chatOnly: boolean;
  /** `compact=1` (cards wall). */
  compact: boolean;
  /** `peek=1` (TaskPeek modal). */
  peek: boolean;
  /** Draw the slim chat header (worktree menu, hint chip, session id) inside a
   *  `peek` mount. Ignored without `peek`; compact never draws one. */
  headerInPeek?: boolean;
  /** Host-supplied node for the slim header's right-hand seat (a PR chip). */
  headerExtra?: ReactNode;
  /** The host head's git seat (ChatMount `headGitHost`, TaskHead `gitRef`):
   *  the git menu (shell/TaskGitMenu — branch, worktrees, the hint, the
   *  task's PRs, Open Git) and `headerExtra` portal there, and no Topbar is
   *  drawn. */
  headGitHost?: HTMLElement | null;
  /** The host head's status seat (ChatMount `headStatusHost`): the usage-limit
   *  word portals there instead of into the chips. */
  headStatusHost?: HTMLElement | null;
  /** Draw `TaskPrChip` for the open task in the header, ahead of any
   *  `headerExtra` (the explorer's pane; TaskPeek passes its own chip). */
  prChip?: boolean;
  /** Fold `← Chats` and the menu into the identity row (no strip row, no
   *  folder name) when the strip has no annotate seats. The explorer's folder
   *  sidebar opts in. */
  mergedHead?: boolean;
  /** THE PLACE TAGS' facts (shell/claude-rail PlaceTags; owner,
   *  2026-11-06): the page's own place (claude-rail-lib `placeRoot`). Given,
   *  the head draws the tags in place of the project's name. */
  pageRoot?: string | null;
  /** A chat that stands on no page (the workspace's panel, SPEC §56 WS-18):
   *  its head names the place too, as a rail card's does, not only where in
   *  it — the pane's "a pane IS its place" does not hold there. */
  placeInHead?: boolean;
  /** THE ACTIVE TAB'S NEW TASK (the workspace's panel; ui/PlaceSwitchRow):
   *  its place's name and the press that opens a new chat there. Given, a
   *  chat whose place is not the active tab's says so in its composer. */
  newTaskHere?: NewTaskHere;
  /** NO "BACK TO CHATS" IN THE HEAD (D1711; the workspace's panel beside the
   *  Tasks page): the list Back would go to is the page beside the chat. */
  noBack?: boolean;
  params: ChatParamsSource;
  /** A HOST stated this conversation's model/effort through `ChatMount`'s
   *  `model`/`effort` props, so the `model`/`effort` params on this mount's
   *  store are a real seed and not the composer's own leftover — which is what
   *  decides whether they outrank the global pair for a chat with no session
   *  (ui/composer-defaults `seedCounts`). */
  hostSeededSettings?: boolean;
  /** The model and effort pills are shown but not for picking (`ChatMount.settingsFixed`). */
  settingsFixed?: boolean;
  initialSessionId?: string;
  initialAsk?: ClaudeAsk;
  /** `!IS_PREVIEW && !_nofocus`. */
  autoFocus: boolean;
  /**
   * Replaces the `parent.document` lookup for the annotate target (T:6117).
   *
   * It is the APP-STATE frame as well as the annotation one, and in the hosted
   * `?_side=claude` layout it is the ONLY one — see `hostFrame` in the body.
   * PR3 hangs the notes off the same getter.
   */
  annotateTarget?: () => HTMLIFrameElement | null;
  /**
   * THE FOREIGN-TARGET POSTURE (SPEC §56 WS-55) — and its PRESENCE is the
   * switch. The workspace's panel chat marks whatever page the ACTIVE TAB
   * shows, which is not this chat's pane and very often not even its file:
   * any chat may mark any page. So with this given, `annotateTarget` feeds the
   * annotation overlay and the camera ONLY — never `hostFrame`, the app-state
   * block, the console watch or `has_pane` (each of which would file this chat
   * under a page that is not its own and put `app_state` on its session for
   * good) — every note is stamped with this page, and the three seats
   * (`ui/AnnStrip`) move out of the chat's strip into the chat head's first
   * row, before the ⋮ (TaskHead `tools`; Akshil, 2026-12-02) — disabled, never
   * hidden, where the page cannot be acted on.
   */
  annotatePage?: () => AnnPage | null;
  /**
   * With `annotatePage`: a value that changes whenever the active tab or its
   * page does, so the page and the annotation target are looked at at once
   * (the chat's own polls are the net under it).
   */
  pageSignal?: string;
  /**
   * With `annotatePage`: the host's row above the active tab's frame. While a
   * round is on and the page on screen has nothing to mark, the SHOWN chat
   * portals the mode bar into it, with a warning in place of the instruction
   * (SPEC §56 WS-55).
   */
  pageBarHost?: HTMLElement | null;
  /**
   * With `annotatePage`: a chip of ANOTHER page's note was pressed — show that
   * page (the host switches to the tab on it, else opens `url`). Absent, such a
   * chip is not a door and edits as any chip does.
   */
  onShowPage?: (page: { key: string; url: string | null }) => void;
  /**
   * With `annotatePage`: how many UNSENT notes each page key holds, called when
   * the counts change (never per render) and with `{}` on unmount, so the host
   * can mark the tabs that carry them.
   */
  onPageNotes?: (counts: Record<string, number>) => void;
  /** `_preview=1` — this mount is a thumbnail, so the pane's own render is too. */
  preview?: boolean;
  /** No Screenshot / Comment / Annotate seats and no narrow-view toggle: the
   *  host shows this chat where its pane must stay out of reach (a rail
   *  window, a card, the New task form), and the chat is pinned to its narrow
   *  CHAT view at every width (useNarrowView `chatViewOnly`). The pane itself
   *  stays mounted — it is what files the chat under its file — but is never
   *  on screen. */
  noAnnTools?: boolean;
  /** The host's "hide this panel": the chat sits in a collapsible panel the
   *  host owns (the workspace's right panel), and the panel's close control
   *  rides the FIRST seat of this chat's top row (the header's left end, on
   *  the seam the panel collapses toward). Absent: no button. */
  onHidePane?: () => void;
  /** BREAKOUT POSTURE: this chat is a research-only side chat that starts as a
   *  fresh session (see `ControllerDeps.breakout`). It never joins the folder
   *  queue and never shows the fork notice. */
  breakout?: boolean;
  /** With `breakout`: the parent messages it was opened from. A chip above the
   *  composer shows them until the first send carries them. */
  breakoutContext?: BreakoutContext;
  /** With `breakout`: the breakout already exists (a call question's) — its
   *  session is `initialSessionId`, its transcript shows, and every send
   *  resumes it (`ControllerDeps.breakoutResume`). */
  breakoutSession?: string;
  /** With `breakout`: the first message, auto-sent once on mount. */
  breakoutPrompt?: string;
  /** Called once the prompt has gone out, so the card forgets it. */
  onBreakoutPromptSent?: () => void;
  /** "Breakout from here" / the composer's Breakout button: hand the request
   *  to the shell, which opens the card. Absent: no Breakout seats. */
  onBreakout?: (req: BreakoutRequest) => void;
  /** Hosts whose own head hides the chat's ⋮ (the Tasks peek) offer Breakout
   *  from THEIR menu: this reports whether it is available and whether pick
   *  mode is on, with a stable `toggle`; null on unmount. */
  onBreakoutControl?: (ctl: BreakoutControl | null) => void;
  /** With `breakout`: the card's window onto this chat — its own session id
   *  (minted by the first send) and transcript, for Send back. */
  onBreakoutState?: (s: {
    sessionId: string;
    turns: readonly Turn[];
    running?: boolean;
    stop?: () => void;
    /** Send `text` as a new message in this chat, the way a typed one goes. */
    send?: (text: string) => void;
  }) => void;
  /** Fields merged into every `start` body (an expert's chat:
   *  `{expert: "<id>:main"}`). Such a chat opens as a chat and has no
   *  Schedule seat. */
  extraParams?: Record<string, string>;
  /** The page behind this chat, in a few lines, read at each send ("" = none):
   *  an expert's chat floating over another page (platform/lib/screen-context).
   *  Rides the `terminal_hint` param as its `screen` field. */
  screenNote?: () => string;
  /** `/clear` calls this instead of going back to Chats. */
  onClear?: () => void;
  /** Replaces `window.top.location` hops (T:12029, 17054, 18222). */
  onNavigate?: (url: string) => void;
  /** The chat's worktree was removed from its menu. Absent, the chat hops to
   *  the main checkout's folder chat through `onNavigate`; a host that is not
   *  the explorer (the tasks page) passes this to stay where it is. */
  onWorktreeRemoved?: () => void;
  /** Replaces `dataset.chatReady`: fired ONCE, when the view the boot branch
   *  chose has something on screen (T:4520 `markChatReady`). */
  onReady?: () => void;
  /**
   * Escape with nothing of the chat's own open. TaskPeek's close, which used to
   * be a listener the host attached INSIDE the frame's document
   * (TaskCards.tsx:711-733). Never a stop: Escape has no claim on a run
   * (T:15947-15978, and `escapeAction`'s own header).
   */
  onEscape?: () => void;
  /** The composer's textarea, for a host modal's `initialFocus` (TaskPeek's
   *  `Modal initialFocus`, which used to be the iframe element). */
  focusRef?: MutableRefObject<HTMLTextAreaElement | null>;
  /**
   * "WHILE YOU WERE AWAY", OPT-IN — and default OFF is the whole point.
   *
   * A recap is a ~12s model call fired by window `focus`, which every mounted
   * chat on the page hears. The tasks wall mounts one chat PER CARD, the
   * canvases workspace mounts its editor, the explorer mounts the one the
   * reader actually opened: a single return spent seven model calls, six of
   * them for folds inside cards nobody was looking at.
   *
   * So the recap belongs to the PRIMARY chat — the full one the reader opened —
   * and the host has to say so. Off by default means a new embed site cannot
   * inherit the cost by forgetting to think about it, which is the opposite of
   * how this bug arrived. (.claude-design/session-recap.md, "Trigger".)
   */
  recap?: boolean;
  /**
   * KEPT, HIDDEN (a rail card's kept chat, the side panel's kept chat behind
   * another view): this mount stays seated on its shared chat
   * (`protocol/chat-store`) so showing it again is instant, but it is never
   * the FRONT seat — it takes no caret, answers no send-time read, and acts on
   * no fired schedule while another window on the chat is shown.
   */
  seatHidden?: boolean;
  /** The rail cards' composer (ComposerCard `smallCard`). */
  smallCard?: boolean;
  smallCardShown?: boolean;
  /** The composer never folds (ComposerCard `alwaysOpen`): the right panel. */
  composerAlwaysOpen?: boolean;
  /**
   * `/tasks` (SPEC C-1): toggle the background-tasks panel. Optional — the
   * panel's host fills it; absent, the command is answered and does nothing.
   */
  onToggleTasks?: () => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What the foreign posture's page tools draw from (SPEC §56 WS-55). */
interface ForeignSeen {
  page: AnnPage | null;
  /** The page has a marked content frame: the tools act on it. */
  marked: boolean;
  /** A page that can be marked has gone without a marked frame for
   *  `TOOLS_WAIT_MS`: its tools' title says the view cannot be commented on,
   *  not that it is loading. */
  waitedOut: boolean;
}
const NO_FOREIGN: ForeignSeen = { page: null, marked: false, waitedOut: false };
/** How long a page that can be marked may go without a marked content frame
 *  before it is called a view with nothing to mark (the explorer's own swap
 *  gives a frame 4 s to load). */
const TOOLS_WAIT_MS = 4000;
/** A web start's session must be named this soon after its first message
 *  went (D1742): a session learned later is not that start's. */
const WEB_ATTACH_WINDOW_MS = 120_000;

/** What the head's disabled seats and the host's bar say on a page with
 *  nothing to mark (SPEC §56 WS-55). */
const PAGE_CANT_MARK = "This page can't be commented on or captured";

/** THE HOST'S MODE BAR (SPEC §56 WS-55): which face the bar above the tab
 *  wears, or null for none — a live walkthrough's, or a paused comment
 *  round's, while the page on screen has nothing to mark (a system page, or a
 *  view that gave up loading). Never over a markable page: the injected bar
 *  is there. Through a walkthrough's settle, none, as on the page. */
export function hostBarMode(o: {
  recLive: boolean;
  paused: boolean;
  markable: boolean;
  page: { kind: string } | null;
  waitedOut: boolean;
}): AnnMode | null {
  if (o.markable || !(o.recLive || o.paused)) return null;
  if (o.page && o.page.kind !== "page" && !o.waitedOut) return null;
  return o.recLive ? "recording" : "comment";
}

/** A page as the wire names it (`annPageName`): by its label and path, a
 *  canvas as one, a file's view beside its path. */
function pageWireName(pg: {
  label?: string | null;
  path?: string | null;
  kind?: string | null;
  mode?: string | null;
}): string {
  return annPageName({
    ...(pg.label ? { pageLabel: pg.label } : {}),
    ...(pg.path ? { pagePath: pg.path } : {}),
    ...(pg.kind ? { pageKind: pg.kind } : {}),
    ...(pg.mode ? { pageMode: pg.mode } : {}),
  });
}
function sameForeignSeen(a: ForeignSeen, b: ForeignSeen): boolean {
  if (a.marked !== b.marked || a.waitedOut !== b.waitedOut) return false;
  if (!a.page || !b.page) return a.page === b.page;
  return (
    a.page.key === b.page.key &&
    a.page.label === b.page.label &&
    a.page.path === b.page.path &&
    a.page.kind === b.page.kind &&
    a.page.tab === b.page.tab
  );
}

/** WHETHER A WORKTREE MENU IS MOUNTED for this target: any file or folder the
 *  pane has named — the menu then hides itself unless its list says repo. */
export function worktreeMenuTarget(file: string | null, noun: TargetNoun): boolean {
  // Not on the phone: a switch navigates to a folder chat (`paneChatUrl`), a
  // route the phone page does not have, and the LAN door 404s `remove`
  // (lan.py `_DOORS`). The New task card's Worktree toggle is the phone's way.
  return !!file && !!noun && !isLanHost();
}

// `/model` and `/effort` parsing moved to `ui/local-commands.ts`; re-exported.
export { localEffortArg, localModelArg } from "./ui/local-commands";

/**
 * THE FOLDER THE READER IS WORKING IN, for a shell fence's or a Bash chip's
 * "run" button to `cd` into first: the target itself when it is a folder, its
 * parent when it is a file — agent.py's `_workdir` rule, the same cwd the CLI
 * runs in. `null` while the pane has not said which kind the target is (the
 * noun is decided off the same stat), and for no target at all.
 */
export function chatWorkdir(file: string | null, noun: TargetNoun): string | null {
  if (!file || !noun) return null;
  if (noun !== "file") return file;
  const cut = file.replace(/[\\/]+$/, "").search(/[\\/][^\\/]*$/);
  if (cut <= 0) return cut === 0 ? file.slice(0, 1) : file;
  const parent = file.slice(0, cut);
  // A drive root keeps its separator: bare "C:" is cwd-relative.
  return /^[A-Za-z]:$/.test(parent) ? parent + file[cut] : parent;
}

/** T:16435 `noteChatActivity` — best-effort: a blocked store (private mode, a
 *  locked-down webview) costs the poke, never the turn. */
function stampChatActivity(): void {
  try {
    localStorage.setItem(
      CHAT_ACTIVITY_KEY,
      Date.now() + ":" + Math.random().toString(36).slice(2),
    );
  } catch {
    // The shell's 20-30 s task polls remain the fallback.
  }
}

/** A promise that resolves after `ms`, for racing a wait that has no timeout of
 *  its own. Resolves rather than rejects: losing the race is not an error, it is
 *  "stop waiting and show what we have". */
function deadline(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function variantOf(p: Pick<ClaudeChatProps, "compact" | "peek" | "chatOnly" | "headerInPeek">): string {
  return p.compact ? "compact" : p.peek ? "peek" : p.chatOnly ? "chat-only" : "split";
}

/** The host cuts are CLASSES and not a teardown, exactly as in T (T:1405-1438):
 *  compact / chat-only / peek are host FACTS, decided when the mount was built. */
function rootClass(
  p: Pick<ClaudeChatProps, "compact" | "peek" | "chatOnly" | "headerInPeek">,
  extra?: string,
): string {
  return [
    "chat-root",
    p.compact ? "chat-compact" : "",
    p.chatOnly ? "chat-only" : "",
    p.peek ? "chat-peek" : "",
    p.peek && p.headerInPeek ? "chat-peek-head" : "",
    extra ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * TEST-ONLY WINDOW ONTO THE SEND BOOKKEEPING (`inFlight` below).
 *
 * The delete-on-success is invisible from outside: nothing on screen changes
 * either way, the map merely keeps every `Receipt[]` and every `Attachment` the
 * page has ever sent — with their blob URLs — alive for as long as the chat is
 * open. A leak with no symptom needs a seam or it has no test, so the most
 * recently mounted chat parks its map here from an effect (`resetAgentDirCacheForTests`
 * in protocol/agent.ts is the same idiom).
 */
let inFlightForTests: Map<Receipt[], Attachment[]> | null = null;

/** How many sends are still holding their pictures. Tests only. */
export function inFlightSizeForTests(): number {
  return inFlightForTests ? inFlightForTests.size : 0;
}

/**
 * TEST-ONLY WINDOW ONTO THE ANNOTATION SUBSYSTEM (`ann`, below), the same idiom
 * `inFlightForTests` is and for the same kind of reason.
 *
 * A note is MADE by a click inside the framed app — six listeners in a document
 * `react-test-renderer` does not have — so the seams this file owns (the strip's
 * arm, the chip row, the send's `<annotations>` block and its badged overview,
 * Escape's discard, `enterNoPane`) had no way to be driven from a test at all.
 * They are integration wiring: the pieces each have their own suite, and what is
 * left untested is precisely how this file joins them.
 *
 * `ann/*`'s own suites cover the making of a note; this hands the coordinator
 * over so a test can make one and then assert on what THIS file did with it.
 */
let annForTests: AnnotationsApi | null = null;

/** THE PAGE'S KEEP of the panel chats' unsent page notes (`ann/chat-notes`,
 *  D1568): one for every mount, so a chat left in place on one mount and
 *  reopened by a host door on a new one finds its notes (review, PR #2616). */
const pageChatNotes = createChatNotesKeep();

export function annotationsForTests(): AnnotationsApi | null {
  return annForTests;
}

/** How many more times, and how far apart, the capture probe is asked after a
 *  failure (see `probeTry`). */
const PROBE_RETRIES = 3;
/** The machine's last answer on recording (`captureSources().audio`): true /
 *  false, or null while none has come. Seeds the next mount's mic seat. */
let lastAudioProbe: boolean | null = null;
const PROBE_RETRY_MS = 4000;

/**
 * Resolve the param store before the chat itself mounts, so the body's hook
 * list never has to branch. A missing target is the one hard stop: with no
 * `_file` there is nothing to talk about, and saying so is better than an
 * inert composer (T:4653-4656 replaced the body for the same reason).
 */
export function ClaudeChat(props: ClaudeChatProps) {
  const { file } = props;

  // ONE store per mount. A card's params must not survive its remount —
  // `key={cardKey(task)}` is the host's remount rule (TaskCards.tsx:339) — and
  // the URL store is a singleton per mount for the same reason: it installs
  // window listeners and holds a coalescing timer that has to go with it.
  // A LAZY STATE INITIALIZER, not the render body: the URL store installs
  // window listeners and holds a coalescing timer, and constructing it where a
  // render React discards (StrictMode, a concurrent interruption, a Suspense
  // retry) can throw the instance away leaks those listeners for good — the
  // `[]`-dep cleanup only ever sees the last one. And the constructor binds
  // NOTHING — the store binds on demand (its first subscriber, or the `attach()`
  // the effect below makes) — so a store this initializer builds and React
  // throws away costs nothing at all. The effect owns attach/detach, and
  // `attach()` is idempotent so a StrictMode remount re-arms a store it has
  // already disposed rather than going deaf to `fused:urlchange`/`popstate`.
  const [urlStore] = useState(() =>
    props.params === "url" ? createUrlParamsStore() : null,
  );
  useEffect(() => {
    if (!urlStore) return;
    urlStore.attach();
    return () => urlStore.dispose();
  }, [urlStore]);
  const params: ParamsStore = props.params === "url" ? urlStore! : props.params;

  if (!file) {
    return (
      <div className={rootClass(props)} data-variant={variantOf(props)}>
        <div className="chat-logwrap">
          <div className="chat-log">
            {/* TWO PLAIN SENTENCES AND NOTHING ELSE (P3R1-8, owner
                2026-09-10). This branch is reached two ways — no target at
                all, and a folder whose template never resolved, the 8 s
                backstop above included — and it used to say "Something went
                wrong" over a monospace box reading "There is no claude
                template for this folder.": a title that says nothing, a
                sentence naming an internal thing the reader cannot have an
                opinion about, and a claim that is simply false when what
                actually happened is that `/api/fs/stat` never answered. The
                copy lives in `ui/TroubleView`'s table with every other trouble
                sentence; `message: ""` is what takes the verbatim box away,
                because there are no machine words behind this failure to
                quote — and the Copy buttons no longer invent any either
                (R1-3): `troubleReport` used to print `Error:` over
                "(no message)", so this card's clipboard handed on the exact
                string the screen had just stopped saying. It now carries what
                it actually knows — what the app was doing, and where to read
                more.

                AND THE ACTION THE COPY NAMES IS A BUTTON (R1-4). The sentence
                asks the reader to reload the page; without `onRetry` the card
                drew no button at all, so it named an action it did not offer
                (`main.tsx`'s boot card, the other one, has always passed one).
                Only when there IS a target: "there's nothing to open a chat
                on" is answered by opening a file, and a Reload button under
                that sentence would be a door back to the same empty room. */}
            <TroubleView
              trouble={{ kind: "boot", message: "" }}
              said={NO_TARGET_SAID}
              what="opening the chat"
            />
          </div>
        </div>
      </div>
    );
  }
  return <ChatBody {...props} params={params} />;
}

/** What the page outbox keeps beside a parked line's words (ui/outbox.ts):
 *  the send options it was typed with, its optimistic bubble's key (the real
 *  send adopts that row), and the tray pictures taken for it when it was parked. */
/** A fresh durable id for a sent line (`SendOptions.clientId`): always a
 *  canonical v4-shaped uuid, so the controller's `CLIENT_ID_RE` and the server's
 *  `_CANONICAL_UUID_RE` treat it as an id. `crypto.randomUUID` is missing on a
 *  non-secure origin (http on a LAN host); the fallback fills the same shape
 *  from `getRandomValues`, else `Math.random`. */
export function newClientId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  const bytes = new Uint8Array(16);
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  } catch {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * IS A LIVE STATUS THIS PANE'S OWN RUN? (the flag-independent rule for a line
 * typed mid-turn.) `openSession` does not reset `status` when the pane switches
 * conversations, so a stale "running" from the previous chat must not read as
 * this one's. The controller's session and the URL's agree when both are known;
 * while a brand-new chat is still starting NEITHER is known yet, and right after
 * the first reply the URL can still be behind the controller. Both are this
 * chat's own run. A controller that knows no session while the URL names one is
 * the other chat.
 */
export function ownSession(controllerSid: string | null, urlSid: string): boolean {
  if (!controllerSid) return !urlSid;
  return !urlSid || controllerSid === urlSid;
}

interface OutboxPayload {
  opts: SendOptions;
  bubble: string;
  /** The outbox entry this line was parked as, so a Stop landing while the
   *  drain has already TAKEN it (`dispatchSend` in admission / `beginSend`,
   *  before the controller's `queued[]` knows it) can still name it
   *  (Bugbot 4122227255). */
  entryId?: string;
  /** ALWAYS present on a parked line, empty included: "parked" and "has
   *  pictures" are two facts, and reading the second as the first made a
   *  plain-text parked line re-read the LIVE tray at drain time (review). */
  taken: { opts: SendOptions; items: Attachment[] };
  /** The tray was NOT read when this line was parked, because the send in
   *  flight had not taken its own pictures yet — they were its, not this
   *  line's (Bugbot, PR #1323). `beginSend` reads the tray for this line at its
   *  own dispatch instead, taking only what was added since. */
  takeLater?: boolean;
}
const NO_TAKEN: OutboxPayload["taken"] = { opts: {}, items: [] };

/** The chat a send's page notes belong to: the pane epoch it was dispatched
 *  in, and the key (`ann/chat-notes`) its notes are kept under once left. */
interface NotesOwner {
  epoch: number;
  chat: string;
}

interface ChatBodyProps extends ClaudeChatProps {
  params: ParamsStore;
}

/** A mount's HOST SEAT on its shared chat (`protocol/chat-store`): one stable
 *  object per mount, its methods re-pointed at the current render's refs and
 *  callbacks on every render (the registry reads them at CALL time). */
let seatSeq = 0;
type ChatSeat = HostSeat;
function blankSeat(): ChatSeat {
  const none = () => {};
  return {
    id: `chat-seat-${++seatSeq}`,
    model: () => "",
    effort: () => "",
    backend: () => "",
    hasPane: () => null,
    appStateBlock: () => Promise.resolve(""),
    startFileBlock: () => "",
    terminalHint: () => Promise.resolve(""),
    focusComposer: none,
    onStranded: none,
    onSendDelivered: none,
    onSendReturned: none,
    onArtifactsTick: none,
    onRunEnded: none,
    onRunAbandoned: none,
    onCommandsChanged: none,
  };
}

/** The shared store's starting values: this mount's own copy of the shared
 *  keys, with the host's ids where the store has none. An ASK starts a new
 *  conversation, so it carries no ids at all (the boot clears them too). */
function sharedSeed(params: ParamsStore, props: ClaudeChatProps): ParamsSnapshot {
  const seed: ParamsSnapshot = {};
  for (const k of CHAT_SHARED_KEYS) {
    const v = params.get(k);
    if (v) seed[k] = v;
  }
  if (props.initialSessionId && !seed.session_id) seed.session_id = props.initialSessionId;
  if (props.initialAsk) {
    delete seed.session_id;
    delete seed.run;
  }
  return seed;
}

/** Is `sid` ON SCREEN in this shared chat — loaded, loading, live, or showing
 *  the run `runId` the joining mount names — so a mount joining it must not
 *  `openSession` again (that blanks every window's transcript for a round
 *  trip)? A restore that FAILED is not: the session id is set but nothing came
 *  back, and the joining mount retries it (CodeRabbit, PR #2219). */
function sessionShown(ctl: ChatController, sid: string, runId = ""): boolean {
  const st = ctl.getState();
  if (!sid || st.sessionId !== sid) return false;
  return (
    st.historyLoading ||
    st.turns.length > 0 ||
    !!st.runId ||
    st.status !== "idle" ||
    ctl.hasActiveRun() ||
    (!!runId && ctl.hasShownRun(runId))
  );
}

/** How long a count taken by a render that never committed is kept. */
const UNCOMMITTED_RELEASE_MS = 10_000;

function ChatBody(props: ChatBodyProps) {
  const { params, file, chatOnly, compact, peek } = props;
  const showHead = !compact && (!peek || !!props.headerInPeek);
  // THE SHARED HEAD replaces the strip and the identity line wherever the chat
  // draws its own head (not compact, not a host's peek).
  const headUnified = !compact && !peek;
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Pause the chat's CSS animations while the page is hidden (see transcript.css).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const apply = () => {
      const el = rootRef.current;
      if (!el) return;
      if (document.hidden) el.setAttribute("data-hidden", "");
      else el.removeAttribute("data-hidden");
    };
    document.addEventListener("visibilitychange", apply);
    apply();
    return () => document.removeEventListener("visibilitychange", apply);
  }, []);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const ownBox = useRef<HTMLTextAreaElement | null>(null);
  const boxRef = props.focusRef ?? ownBox;
  const onNavigate = props.onNavigate ?? navigateUrl;
  // Bare "/" anywhere in the shell lands here (lib/chat-focus) — only while
  // the box is actually on screen and the focus took.
  useEffect(
    () =>
      registerChatComposer(() => {
        const el = boxRef.current;
        if (!el || el.disabled || el.offsetParent === null) return false;
        el.focus({ preventScroll: true });
        return document.activeElement === el;
      }),
    [boxRef]
  );

  // ── the pane, and everything that reads off it ─────────────────────────────
  const paneFrame = useRef<HTMLIFrameElement | null>(null);
  // STABLE: `AppPane`'s own `setFrame` is a `useCallback` keyed on this, so an
  // inline arrow made React detach and re-attach the iframe's callback ref on
  // every render — every 400 ms poll tick — transiently nulling the element the
  // app-state watcher reads.
  const setPaneFrame = useCallback((el: HTMLIFrameElement | null) => {
    paneFrame.current = el;
  }, []);
  // THE HOST'S OWN PANE, and in the hosted layout it is THE pane (R3-5).
  //
  // `?_side=claude` frames this chat as a sidebar beside the shell's content
  // pane, so `chat_only` takes OUR column away — but the app is still on screen,
  // in the middle column, and that frame's document is the app's document. T has
  // exactly this seam: `annFrame` is `annMarkedFrame()` in CHAT_ONLY (T:6026),
  // and `appWindow()` — the one thing every app-state read goes through — reads
  // off `annFrame` whichever of the two it is (T:4865). So the sidebar's pushed
  // block, its `app_state` answers and its receipt all came from the host's
  // frame, and only OUR layout was gone.
  //
  // Natively that frame arrives as `annotateTarget`, a getter the host owns
  // (Preview.tsx looks its own mark up; CanvasWorkspace hands over its workbench
  // frame). Without it `hasPane` was false in the sidebar, no block was pushed,
  // `has_pane:"0"` took `mcp__fused_render__app_state` out of the run's
  // roster — and, because `agent.py`'s `_pane_file` reads the pane off the
  // LEADING app-state block, every chat had in that layout was recorded as a
  // FOLDER chat and vanished from the file's Recent list (R3-1/R3-3).
  //
  // A REF, and every call GUARDED: the getter is a host callback that may reach
  // across a document (`parent.document` throws cross-origin), and a chat must
  // never fail to send because a host's lookup did.
  const annotate = useRef(props.annotateTarget);
  // NOT IN THE FOREIGN POSTURE (`annotatePage`): there the marked frame is a
  // page this chat does not own, and nothing that reads the host's pane may
  // see it — `hostFrame` answers null, so the app-state block, the console
  // watch and `has_pane` stay exactly what they are without a target.
  annotate.current = props.annotatePage ? undefined : props.annotateTarget;
  // …while the overlay and the camera DO take it, through these, and only in
  // that posture. Refs, read at call time: the host's getters read its live
  // tabs, and a closure from an older render is still a correct reader.
  const foreignRef = useRef({ target: props.annotateTarget, page: props.annotatePage });
  foreignRef.current = { target: props.annotateTarget, page: props.annotatePage };
  const foreign = !!props.annotatePage;
  const foreignPage = useCallback((): AnnPage | null => {
    try {
      return foreignRef.current.page?.() ?? null;
    } catch {
      return null;
    }
  }, []);
  const foreignFrame = useCallback((): HTMLIFrameElement | null => {
    const f = foreignRef.current;
    if (!f.page) return null;
    try {
      return f.target?.() ?? null;
    } catch {
      return null;
    }
  }, []);
  //
  // AND READABLE, OR IT IS NOT A PANE (Bugbot, PR #1061). The mark says "this
  // frame is the content the reader is looking at", not "its document is yours
  // to read" — the canvases workbench frames a CROSS-ORIGIN document. Counting
  // it made the first send claim `has_pane: 1`, which puts `app_state` on the
  // session's `--allowed-tools` for the WHOLE session with no way back, while
  // `blockForSend` could only ever answer "": the model told it could see an
  // app it cannot, and the session still recorded no pane. Unreadable answers
  // the same as absent, and every reader of the host's pane goes through here.
  const hostFrame = useCallback((): HTMLIFrameElement | null => {
    try {
      const frame = annotate.current?.() ?? null;
      if (!frame) return null;
      // A frame still loading answers with its own `about:blank` document,
      // which is readable and no reason to disown it — the watcher polls.
      //
      // A CROSS-ORIGIN frame (the canvas workspace's hosted workbench) answers
      // a WindowProxy but a null `contentDocument`, and that is a frame whose
      // document is NOT ours to read: it used to pass here, which put
      // `has_pane:"1"` on the wire — the `app_state` tool in the roster and
      // the app-folder prompt for a page the model could never read. The
      // annotation overlay is unaffected: it takes the frame straight from
      // `annotateTarget` (useAnnotations `markedFrame`), never through here,
      // because it only needs the frame's BOX, not its document.
      if (!frame.contentDocument) return null;
      return frame;
    } catch {
      return null; // the getter threw, or the document is not ours to read
    }
  }, []);
  /** The frame whose document IS the app: ours when we have a pane, the host's
   *  marked one when we do not. Resolved on every call, never cached — the
   *  host's mark MOVES with its own mode switcher and goes when it shows a
   *  listing (T:6136 `annCapable` is a live fact, not a boot one). */
  const appFrame = useCallback(
    () => paneFrame.current ?? hostFrame(),
    [hostFrame],
  );
  /** The pane's noun, for the app-state block. A REF because `usePaneState` is
   *  called below this line and the watcher outlives every render — and because
   *  the noun RESOLVES late anyway (the `app.py` decision is a round trip), so
   *  even an ordering that allowed a value would be reading a stale one. The
   *  watcher asks at block time (`appState.ts:231`, `:533`), which is what makes
   *  a lazy read the right shape here. */
  const paneNounRef = useRef<PaneNoun>("preview");
  const [watcher] = useState(() =>
    createAppStateWatcher(appFrame, {
      // THE THREE OPTIONS THIS WAS ALWAYS MEANT TO CARRY. `createAppStateWatcher`
      // has taken them since it was written; the call site passed none, so all
      // three defaults were quietly in force.
      //
      // "app", not "preview", for an app folder (T:5352-5411, T:5160-5173): the
      // block was telling the model the user's running app was "the preview".
      paneNoun: () => paneNounRef.current,
      // THE OUTLINE'S NODES CARRY A `path` (T:4977-4990, T:5065-5082). The
      // block's own preamble tells the model `path` is the same anchorPath the
      // pins use (`appState.ts:549-551`) and no node had one — so a pin could
      // not be joined to an outline node, and D146's single-identifier promise
      // was broken from the outline side. `ann/geometry`'s `pathOf` is the
      // builder the pins themselves use, which is what makes the two the same
      // identifier rather than two spellings that happen to agree.
      pathOf,
      // AND THE OUTLINE GOES TO A FILE (T:5177-5218). Without a shots dir the
      // watcher keeps it inline and warns `app-state outline kept inline: no
      // screenshot directory` on EVERY send — so the CLI re-read the whole
      // outline on every later turn, which is the exact cost T:5177-5218 exists
      // to avoid.
      shotsDir: () => shotsDir(),
    }),
  );
  // The framed document's console stays the app's own once we are gone.
  useEffect(() => () => watcher.dispose(), [watcher]);
  // A thumbnail's pane must neither pull the keyboard nor be recorded as the
  // user opening the app — the shell pairs the two flags for the same reason
  // (Preview.tsx `thumbFlags`, D348).
  const flags = useMemo<PaneSrcFlags>(
    () => (props.preview ? { preview: true, noFocus: true } : {}),
    [props.preview],
  );
  const noPaneFlag = useRef(false);
  /**
   * `enterNoPane`'s steps 1, 2 and 5 — the ANNOTATION half of the teardown, and
   * an ORDER rather than a set (AppPane's header spells out why). Steps 3 and 4
   * fall out of `noPane` here — `useNarrowView` answers `""` for a no-pane
   * target and the root's own `nopane` class carries the rest — and step 6 is
   * `AppPane`'s early return.
   *
   * Through `annRef`, because this object is built BEFORE the hook it drives:
   * the pane resolves the target the annotation layer points at, so the pane's
   * state has to exist first. `[]`-dep, so the teardown the pane closed over is
   * never a stale render's.
   */
  const annRef = useRef<AnnotationsApi | null>(null);
  const noPaneSteps = useMemo(
    () => ({
      clearAnnotations: () => annRef.current?.clearAnnotations(),
      renderAnn: () => annRef.current?.render(),
      annSetMode: (on: boolean) => annRef.current?.setMode(on),
      rescueComposer: () => annRef.current?.rescueComposer(),
    }),
    [],
  );
  const pane = usePaneState({
    file,
    chatOnly,
    flags,
    initialLeftMode: params.get("leftmode"),
    noPaneFlag,
    watcher,
    noPaneSteps,
  });
  const narrowView = useNarrowView({
    params,
    noPane: pane.noPane,
    // MEASURE THIS CHAT'S BOX, not the window (FIX-12). Legacy's media query
    // was evaluated inside the chat's own iframe, so it answered about the
    // PANEL; a window-scoped query meant that at a 380px panel in a 1280px
    // window not one narrow rule fired. `.chat-root` is the box the iframe's
    // viewport used to be.
    boxRef: rootRef,
    // `noAnnTools`: the chat alone on screen at every width; the pane stays
    // mounted for the app-state block (see `noAnnTools` on the props).
    chatViewOnly: !!props.noAnnTools,
    // T:8940 — arriving in the narrow CHAT view disarms: the toggle that would
    // undo the mode is hidden there, and an armed mode behind a hidden toggle
    // keeps the frame's click swallower live over a document nobody can see.
    onArriveChat: () => annRef.current?.arriveNarrowChat(),
    onRemeasure: () => annRef.current?.remeasure(),
  });
  // The noun the app-state block reads (see `paneNounRef`'s own note). Written
  // on every render rather than in an effect: the watcher pulls it lazily at
  // BLOCK time, so what matters is that the ref is current whenever a send
  // happens, not that a commit has been observed.
  paneNounRef.current = pane.paneNoun;
  const split = useSplit({
    params,
    narrow: narrowView.narrow,
    noPane: pane.noPane,
    // Every frame of a divider drag moves the frame's box, and every pin is
    // placed against it (T:8849's resize, per tick).
    onDragTick: () => annRef.current?.remeasure(),
  });
  // `has_pane` is the PAGE's answer and is sent on every turn (T:16609). Read
  // through a ref so a pane resolving does not rebuild the controller.
  //
  // TRUE ONLY FOR A PANE THAT IS ACTUALLY THERE — `status === "ready"`, the one
  // status that means a decision resolved to a real `src`. "resolving" used to
  // count, which made the answer a GUESS: the first send of a chat-only mount,
  // or of any target whose stat had not landed yet, told the model it could see
  // the app when there was nothing to see. "error" does not count either — the
  // frame has been swapped for the message (usePaneState's catch).
  // IS THE HOST SHOWING SOMETHING MARKED — polled, because it is a live fact.
  // The mark rides the frame the shell is SHOWING (Preview.tsx `m === shown`),
  // so it appears when that frame paints, moves when the reader switches the
  // pane's mode, and goes when the host shows a listing instead. T polls it for
  // the same reason (`annPollTarget`); this is the app-state half of that.
  //
  // The interval only exists where a host offered a getter at all: a cards tile,
  // a peek modal and the listing pane pass none, and a timer per mount on a
  // six-tile wall for a fact that can never become true is pure cost.
  // Never in the foreign posture (`annotatePage`): that target is not a pane.
  const hasHostTarget = !!props.annotateTarget && !props.annotatePage;
  const [hostPane, setHostPane] = useState(false);
  useEffect(() => {
    if (!hasHostTarget) {
      setHostPane(false);
      return;
    }
    const look = () => {
      const frame = hostFrame();
      setHostPane(!!frame);
      // The host's document is the app's, so its console is the console the
      // agent asks about — wrapped exactly as `AppPane` wraps ours on load
      // (T:8544/8833 → `watchApp`). Idempotent per document, and the re-wrap
      // after a reload is how "that error was there before your edit" stays
      // answerable.
      if (frame) watcher.watchApp();
    };
    look();
    const id = window.setInterval(look, HOST_PANE_POLL_MS);
    return () => window.clearInterval(id);
  }, [hasHostTarget, hostFrame, watcher]);

  // THE FOREIGN POSTURE'S PAGE, as the strip's page tools draw it (SPEC §56
  // WS-55): which page the active tab shows and whether it has a marked
  // content frame (the tools act on it; without one, a system page, there are
  // none). Polled on the same tick as `hostPane`, for the same reason — the
  // active tab is a live fact no event brings here — and looked at at once
  // when the host says the active tab or its page moved (`pageSignal`).
  const [foreignSeen, setForeignSeen] = useState<ForeignSeen>(NO_FOREIGN);
  /** The last page seen, and since when (ms) it has had no marked frame. */
  const foreignLast = useRef<{ page: AnnPage | null; since: number | null }>({ page: null, since: null });
  const foreignLook = useCallback(() => {
    const got = foreignPage();
    // A BEAT WITH NO PAGE (a tab's frame mid-swap) keeps the last one, so the
    // tools do not blink out and back (owner, 2026-12-02: "it is glitchy").
    const last = foreignLast.current;
    const page = got ?? last.page;
    const marked = !!got && !!foreignFrame();
    const t = Date.now();
    if (marked || !page) last.since = null;
    else if (last.since === null || last.page?.key !== page.key) last.since = t;
    last.page = page;
    const next: ForeignSeen = { page, marked, waitedOut: last.since !== null && t - last.since >= TOOLS_WAIT_MS };
    setForeignSeen((was) => (sameForeignSeen(was, next) ? was : next));
  }, [foreignPage, foreignFrame]);
  // A CHAT KEPT HIDDEN in the panel (panel-chats) is inert towards the page:
  // no look at it, no page signal handled. Its target is
  // told there is no page (ChatView), and the hand-over below releases it.
  const foreignHidden = foreign && !!props.seatHidden;
  // THE FIRST LOOK BEFORE THE FIRST PAINT (owner, 2026-12-14: "header of
  // sidebar … flashes"): a layout effect, so a chat mounted as its tab comes
  // on screen (the panel's home following the tab) paints its tools as the
  // page has them — not disabled for a frame or two, then lit.
  useLayoutEffect(() => {
    if (!foreign || foreignHidden) {
      if (!foreign) {
        foreignLast.current = { page: null, since: null };
        setForeignSeen(NO_FOREIGN);
      }
      return;
    }
    foreignLook();
    const id = window.setInterval(foreignLook, HOST_PANE_POLL_MS);
    window.addEventListener("focus", foreignLook);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", foreignLook);
    };
  }, [foreign, foreignHidden, foreignLook]);
  // THE HAND-OVER, IN THE COMMIT THAT SHOWS OR HIDES THIS CHAT. The panel
  // keeps several chats over one tab's frame: the one hidden releases what
  // it put on the page and the one shown adopts it, both now — not on their
  // own 750 ms polls, which left the page wired to the hidden chat (clicks
  // dead under a painted bar) until both had run (`ann/target` `shared`).
  useEffect(() => {
    if (!foreign) return;
    annRef.current?.target.poll();
  }, [foreign, foreignHidden]);
  const pageSignal = props.pageSignal;
  // …and a switch under a chat that stays: the tools change in the frame
  // that shows the new tab, with the head's tags (same reason).
  useLayoutEffect(() => {
    if (!foreign || foreignHidden || pageSignal === undefined) return;
    // THE ANNOTATION TARGET TOO, AT ONCE. It finds a moved frame on its own
    // 750 ms poll, and the tools wait on its answer (`ann.capable`): without
    // this a switch from Home to a file drew the tools most of a second late,
    // and an armed round's bar arrived on the new tab as late (owner,
    // 2026-12-02: "it is glitchy").
    annRef.current?.target.poll();
    // …and the page itself, so a switch undone before the next look still
    // counts against a kept picture being taken (`seePage`).
    annRef.current?.seePage();
    foreignLook();
  }, [foreign, foreignHidden, pageSignal, foreignLook]);

  const hasPane = useRef(false);
  hasPane.current = (!pane.noPane && pane.status === "ready") || hostPane;
  // …BUT "not ready yet" IS NOT "no pane" for the field that goes on the wire.
  //
  // `has_pane` is what agent.py builds the session's MCP roster off, once, at
  // spawn: `pane=False` writes an `mcp.json` with no app-state channel and an
  // `--allowed-tools` without `mcp__fused_render__app_state`, and there is
  // no way back — `_send` never touches argv, and `host.json` does not even
  // record the pane, so nothing can respawn for one appearing. A first message
  // typed before `statPath`/`runAppEntry` landed therefore cost the WHOLE
  // session its app-state tool, and the CLI said the tool was not reachable
  // (feedback R2-10, and the legacy screenshot behind it).
  //
  // `null` while the decision is outstanding sends the field empty, which
  // agent.py reads as "the page has no opinion" and answers with
  // `_has_pane(file)` — the same fact, off the filesystem, without the race.
  // "error" still answers false: the frame really has been swapped for a
  // message, so nothing would respond to an app-state read.
  const paneAnswer = useRef<() => boolean | null>(() => null);
  paneAnswer.current = () => {
    // A frame we can see RIGHT NOW settles it, ours or the host's.
    if (hasPane.current || appFrame()) return true;
    // Our own decision is outstanding.
    if (!pane.noPane && pane.status === "resolving") return null;
    // Or the HOST has an app-state slot it has not marked yet — the sidebar's
    // copy of the same race, and the one with the same price: the mark lands
    // when the content frame paints, and a message typed before that would
    // otherwise cost the whole session its `app_state` tool. `null` sends the
    // field empty and lets agent.py answer off the filesystem (`_has_pane`),
    // which for the file targets this layout is built on is the same answer.
    if (hasHostTarget) return null;
    return false;
  };

  // ── the controller ─────────────────────────────────────────────────────────
  // Rebuilt only for a new target: the model / effort / pane answers it reads at
  // SEND time all go through refs, so a keystroke in a picker cannot restart the
  // run loop.
  const liveModel = useRef("");
  const liveEffort = useRef("");
  /** The Agent pill's pick, read at send time like the two above (D2). */
  const liveBackend = useRef("");
  /** PR4's run-clock seats, filled below once the stores that answer them
   *  exist. Refs for the reason every other send-time read here is one: the
   *  controller closes over them and is built first. */
  const artTick = useRef<(() => void) | null>(null);
  const snapInvalidate = useRef<(() => void) | null>(null);
  /**
   * PR2's two send-time refs, declared HERE because the controller closes over
   * them and is built before the tray below exists.
   *
   * `inFlight` maps the very `Receipt[]` handed to a send to the ATTACHMENTS it
   * came from — the identity is the key, so a send whose bubble was dropped
   * gives back its own pictures and not another send's. `attachBack` is the
   * tray's own `giveBack`, filled once the tray is built.
   */
  const inFlight = useRef(new Map<Receipt[], Attachment[]>());
  // The one seam the delete-on-success can be read through (see
  // `inFlightSizeForTests` at the top of this file).
  useEffect(() => {
    inFlightForTests = inFlight.current;
    return () => {
      if (inFlightForTests === inFlight.current) inFlightForTests = null;
    };
  }, []);
  // …AND THE PICTURES ALREADY ON THEIR WAY, which nothing else can reach.
  //
  // `take()` moves a send's attachments OUT of the tray and into `inFlight`, so
  // the tray's own unmount revoke — which walks its live list (useAttachments'
  // `alive` effect) — cannot see them, and the hand-back that would have
  // returned them is nulled by `attachBack`'s cleanup below. A chat closed while
  // a send was in flight therefore pinned a full-pane Blob per picture for the
  // life of the page (Bugbot, PR #1064).
  //
  // REVOKED, not handed back: there is no tray left to hand them to. Declared
  // here so it is the FIRST of these three cleanups to run — React runs them in
  // declaration order — and the map is cleared, so a StrictMode re-mount does
  // not walk revoked handles again.
  useEffect(() => {
    const sends = inFlight.current;
    return () => {
      for (const items of sends.values()) for (const att of items) ATTACH_API.revoke(att);
      sends.clear();
    };
  }, []);
  /**
   * THE HANDLES A LANDED SEND HAS FINISHED WITH, held until the swap they were
   * replaced by is actually ON SCREEN.
   *
   * `settleAttachments` re-points the receipts at the copy on disk, but that is
   * a STORE WRITE: React has not rendered, let alone committed, by the time the
   * call returns, so the `<img>` under the bubble is still showing the object
   * URL. Revoking in that same tick pulled the picture out from under it — the
   * img errored, `ShotRow` read the error as "the pruner deleted it" and every
   * successful send of a pasted or captured picture ended in "screenshot no
   * longer on disk" (Bugbot, PR #1064).
   *
   * So the spent handles are released from an EFFECT: a passive effect runs
   * after React has mutated the tree, so by the time it fires every receipt is
   * drawn with `rawUrl(view)` and nothing on screen is holding a `blob:` handle
   * any more.
   *
   * ONE QUEUE, in a ref, and the state is only the TRIGGER. A second copy in
   * state was two bookkeepers for one list, and they diverged: the effect
   * cleared the ref wholesale while state legitimately kept a NEWER send's
   * handles, so those lost their unmount path and were pinned for the life of
   * the document (Bugbot, PR #1064). The effect now drains whatever the ref
   * holds at commit time — every entry in it has had its store write already —
   * and anything queued after that gets its own tick, its own effect run, or the
   * unmount below.
   */
  const spentAlive = useRef<Attachment[]>([]);
  const [spentTick, setSpentTick] = useState(0);
  const dropSpent = useCallback(() => {
    const go = spentAlive.current;
    if (!go.length) return;
    spentAlive.current = [];
    for (const att of go) ATTACH_API.revoke(att);
  }, []);
  // `spentTick` is not read in the body: it IS the message ("a swap has been
  // committed"), and the drain deliberately takes the whole queue rather than
  // the one send that raised the tick.
  useEffect(dropSpent, [dropSpent, spentTick]);
  // AND AT UNMOUNT, when there is no screen left to keep them for: the tray gave
  // these up and `inFlight` has already deleted the send, so nothing else has a
  // reference to release.
  useEffect(() => dropSpent, [dropSpent]);
  const attachBack = useRef<((items: readonly Attachment[]) => void) | null>(null);
  /** WHICH sends have come BACK, by `SendOptions.sendId` — see
   *  `onSendReturned` below, and `sendId`'s own note in controller-api. */
  const returnedSends = useRef(new Set<string>());
  const sendSeq = useRef(0);
  /** WHICH CONVERSATION THIS PANE IS ON, as a counter. Back and Open session
   *  bump it; a send whose admission answers after the bump belongs to a chat
   *  the reader has left, and must not write its leader, seeds or card into
   *  the one now on screen (Bugbot: the in-flight answer put the forgotten
   *  leader back, and the next landing send joined the previous chat's task). */
  const paneEpoch = useRef(0);
  /** THE SEND WINDOW'S LATCH. A ref rather than state, because the composer
   *  reads it in the very tick it calls `onSend` — before React can re-render
   *  with a new prop (`dispatchSend`). */
  const sendBusy = useRef(false);
  /** WHICH send holds the latch, by `SendOptions.sendId`. A release is decided
   *  long after it was armed — at the end of a turn, or by a status the store
   *  reports — and unowned, one send's release would open the door in the
   *  middle of another send's capture window. */
  const sendHolder = useRef("");
  /** The send that has been TAKEN but whose run is not live yet: the window the
   *  status effect below closes (`dispatchSend`). */
  const liveWait = useRef("");
  /** The same fact as state, for the send button's `disabled`. */
  const [sendLocked, setSendLocked] = useState(false);
  /**
   * THE MESSAGES THIS FOLDER WAS TOO BUSY TO TAKE, as the ADMISSION answered
   * them — a seed, not the row.
   *
   * The row itself is drawn from the SERVER (`sched.waitingHere`, or the leader's
   * followers on a chat with no session): that is what makes a reload show the
   * identical picture, and it is the whole difference between this and the chip
   * it replaces. What this holds is the window before the next poll has listed
   * the new entry — up to fifteen seconds in which a bubble the reader just
   * pressed Enter on would otherwise not be on screen at all.
   *
   * A LIST, not one: the composer stays open under the queue, so a reader may put
   * three messages into a busy folder and every one of them is owed its place.
   * Each seed is retired the moment the poll carries its entry (`waitingRows`
   * drops a seed the server has published), and on a bounded number of laps when
   * the entry ran before any poll ever saw it (`useLiveSeeds`).
   *
   * IT CARRIES THE TYPED LINE, because the stored entry holds the COMPOSED
   * message — attachment markers and all — and swapping one for the other under
   * the reader on the next poll would be the row silently rewriting itself.
   */
  const [waitingSeeds, setWaitingSeeds] = useState<WaitingSeed[]>([]);
  /**
   * WHAT THE ADMISSION SAID WAS IN FRONT — the fallback for "behind TASK-038"
   * until this conversation's own `/api/tasks` row has been read.
   *
   * ONE ANSWER FOR THE WHOLE CHAT, not one per message, because that is what the
   * fact IS: a folder is held by one task, and three messages waiting in one line
   * are all behind the same thing. The authority is the server row
   * (`sched.rec`), which now wins outright the moment there is one; this is what
   * the first paint has before it arrives.
   */
  const [admitAhead, setAdmitAhead] = useState<QueueFacts | null>(null);
  /**
   * THE NUMBER THE ADMISSION GAVE THIS CONVERSATION — "TASK-057", for the header
   * until a `/api/tasks` listing says the same thing.
   *
   * A queued send CREATES the task (the entry is the task), so the server can
   * name it in the very answer that queued the message — and the header used to
   * wait for a listing anyway, leaving a conversation numberless for up to a
   * poll interval while the id a reader needs to find it again was in hand
   * (Akshil, 2026-09-12). Ordering against the two listings is `headerTaskId`.
   */
  const [admitTaskId, setAdmitTaskId] = useState("");
  /** Force start is in flight: the card's one button is dead for its
   *  duration. */
  const [forcing, setForcing] = useState(false);
  /** RETRY NOW WAS PRESSED and its turn has not ended yet: the limit card stops
   *  saying "a follow-up is scheduled" from the press, not from whenever the
   *  run is adopted or the schedule is re-read (QA 2026-12-07, ~2 s). Cleared
   *  when the turn that followed ends, when the press fails, and with the
   *  session. */
  const [retryPressed, setRetryPressed] = useState(false);
  /** The entry a Retry now press queued behind a turn already running (the
   *  server's `queued`), "" for none: while the schedule lists it pending, a
   *  busy turn is not the retry's. */
  const [retryQueuedId, setRetryQueuedId] = useState("");
  /** That entry once the poll saw it leave pending, until its verdict. */
  const [retryFiredId, setRetryFiredId] = useState("");
  /** What the last Retry now press said when it did not simply go — the
   *  banner's note line. Cleared with the session and by a later turn (D1716). */
  const [limitRetryNote, setLimitRetryNote] = useState("");
  /**
   * RUN NEXT WAS ACCEPTED, AND NO ROW HAS ANSWERED SINCE — the row generation as
   * it stood at the press (`useSchedule.recGen`), or null for "no claim".
   *
   * The press changes a fact this pane cannot see: the row in hand was read
   * BEFORE it, and it goes on saying `behind TASK-038` until the next listing.
   * Painting the claim through `admitAhead` was not enough, and could not be: the
   * facts prefer the server's row whenever there is one, so the card sat visibly
   * unchanged under a button the reader had just pressed and watched succeed
   * (Bugbot PR #1124).
   *
   * A DEADLINE, NOT A STATE. It is spent the moment a fresher row lands —
   * `schedRefresh` asks for one immediately — and that row then decides, which is
   * what puts the button back when the server turns out to have refused.
   */
  const [nextClaim, setNextClaim] = useState<number | null>(null);
  /** A delete in flight, by entry id: that row's one control is dead for its
   *  duration and the row leaves when it lands. */
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(() => new Set());
  /** Entries a `delete` has TAKEN BACK — dropped on the server's answer rather
   *  than on the next poll, and remembered until a poll stops listing them
   *  because until then the poll's own list still has them and would draw the row
   *  the delete just took down (`sched/waiting` `pruneDropped`). */
  const [droppedEntries, setDroppedEntries] = useState<ReadonlySet<string>>(NO_DROPPED);
  // SUBSCRIBED, AND NOW ALSO READ. The admission is still asked on the keystroke
  // from `queueEnabled()` — a plain synchronous read of the same one
  // `/api/prefs` answer — and subscribing is what puts that answer ON ITS WAY
  // from mount rather than from whenever some other hook happens to ask, so the
  // first send of a freshly opened chat is admitted rather than spawning into a
  // folder somebody has just protected. The VALUE is drawn for two things the
  // flag owns outright: the waiting rows, and the composer's own follow-up note,
  // which the flag takes away (see the Composer's `queueOn`).
  const queueOn = useProjectQueueEnabled();
  /**
   * THE PAGE OUTBOX (ui/outbox.ts) — lines typed while the latch above was
   * shut.
   *
   * Claude Code's terminal never refuses Enter: a line typed while it works goes
   * into a grey list above the input and drains in order. This page used to
   * refuse instead — `dispatchSend` returned on `sendBusy` and the composer's
   * `submit` returned `false` for the whole start round trip / pane capture /
   * queue admission — with no sign at all. The words stayed in the box, the
   * reader kept typing, and the next Enter sent two messages glued together
   * (multi-send QA 2026-09-19: "2nd lost", "3rd swallowed", "saved as a draft").
   *
   * So a send that arrives while the latch is shut is PARKED here instead: its
   * bubble goes up at once with a "queued" tag (`UserTurn.pending`), its
   * pictures are taken out of the tray for it (`taken`), and `releaseSend`
   * drains the oldest entry through the ordinary `dispatchSend` road the moment
   * the door opens. The list lives in a ref — `releaseSend` and `strand` read
   * it from inside async sends — and its length is mirrored to state for the
   * composer's hint line.
   */
  const outboxRef = useRef<OutboxEntry<OutboxPayload>[]>([]);
  /** SENDS THE SERVER DOES NOT HAVE YET (owner, 2026-12-17: "when we go back
   *  show a warning that this msg is not sent to server — wait or discard"):
   *  a `dispatchSend` from its start until the controller takes it (or the
   *  queue files it). With the outbox, what ← would lose (`unsentCount`). */
  const untakenSends = useRef(new Set<string>());
  /** …and the ones the reader chose to DISCARD on the way out: an admission
   *  that answers after that sends nothing and files nothing. */
  const discardedSends = useRef(new Set<string>());
  /** Lines this page holds that never reached the server: parked (incl. held
   *  and "not sent") plus sends still on their way to the controller. */
  const unsentCount = useCallback(() => outboxRef.current.length + untakenSends.current.size, []);
  /** Two counts for the composer's hint: lines that WILL drain, and "not sent"
   *  rows that wait for the reader (Bugbot, PR #1323). */
  const [outboxCount, setOutboxCount] = useState(0);
  const [notSentCount, setNotSentCount] = useState(0);
  const outboxSeq = useRef(0);
  const setOutbox = useCallback((next: OutboxEntry<OutboxPayload>[]) => {
    outboxRef.current = next;
    const notSent = next.filter((e) => e.notSent).length;
    setOutboxCount(next.length - notSent);
    setNotSentCount(notSent);
  }, []);
  /**
   * THE PENDING JOURNAL (ui/outbox.ts): every line sent and not yet
   * acknowledged by the server, mirrored into sessionStorage under its
   * session, so a reload cannot lose it. Added when the line is sent or
   * parked; dropped on the server's acknowledgement (`onSendDelivered`), on a
   * hand-back (`onSendReturned`, a Stop's strand) and when the reader pulls it
   * back. A line sent before its session has an id waits in memory and is
   * written the moment the id appears. The server project queue is not
   * involved: this works the same with the flag on or off.
   */
  const journal = useRef<Map<string, { text: string; sid: string; hold?: true }>>(new Map());
  const journalSid = useCallback(
    () => controllerRef.current?.getState().sessionId || params.get("session_id") || "",
    [params],
  );
  /**
   * WHERE A LINE IS KEPT BEFORE ITS SESSION HAS AN ID: under the run this chat
   * started (`run` in the URL, which a reload boots from) — `run:<id>`. A brand-new
   * chat has no session id until the CLI's first rows land, and the journal
   * keyed by session alone lost any line sent in that window on a reload. It is
   * rekeyed to the session id the moment one exists (the effect below), the way
   * the held-line storage follows the first session id.
   */
  const journalRunKey = useCallback(() => {
    const run = controllerRef.current?.getState().runId || params.get("run") || "";
    return run ? "run:" + run : "";
  }, [params]);
  const journalOwner = useCallback(
    (e: { sid: string }) => e.sid || journalRunKey(),
    [journalRunKey],
  );
  const journalWarned = useRef(false);
  const journalFlush = useCallback(
    (owner: string) => {
      if (!owner) return;
      const lines: PendingLine[] = [];
      for (const [id, e] of journal.current) {
        if (journalOwner(e) === owner) lines.push({ id, text: e.text, ...(e.hold ? { hold: true as const } : {}) });
      }
      if (savePending(owner, lines)) journalWarned.current = false;
      else if (!journalWarned.current) {
        journalWarned.current = true;
        controllerRef.current?.addNote(
          "Couldn't keep your queued message in this browser. If you reload before it is sent, it is lost.",
          "◆",
        );
      }
    },
    [journalOwner],
  );
  const journalAdd = useCallback(
    (id: string, text: string, hold?: true) => {
      if (!id || !text) return;
      const entry = { text, sid: journalSid(), ...(hold ? { hold } : {}) };
      journal.current.set(id, entry);
      journalFlush(journalOwner(entry));
    },
    [journalSid, journalFlush, journalOwner],
  );
  const journalDrop = useCallback(
    (id: string) => {
      const e = journal.current.get(id);
      if (!e) return;
      const owner = journalOwner(e);
      journal.current.delete(id);
      journalFlush(owner);
    },
    [journalFlush, journalOwner],
  );
  /** The drain, as a ref: `releaseSend` is declared before `dispatchSend` (a
   *  dep of the drain) and has to call it without a hook cycle. */
  const drainRef = useRef<() => void>(() => {});
  /** THE SEND IN FLIGHT HAS TAKEN ITS PICTURES: set by `beginSend` the moment
   *  the tray is read, cleared with the latch. A line parked BEFORE that point
   *  must leave the tray alone — those pictures belong to the send that is
   *  still photographing (Bugbot, PR #1323). */
  const trayTakenRef = useRef(false);
  const releaseSend = useCallback((id: string) => {
    if (sendHolder.current !== id) return;
    sendHolder.current = "";
    liveWait.current = "";
    sendBusy.current = false;
    trayTakenRef.current = false;
    setSendLocked(false);
    // THE DOOR IS OPEN — the next line waiting takes it, in the order typed.
    drainRef.current();
  }, []);
  const [stranded, setStranded] = useState<{ text: string; seq: number } | null>(null);
  const strandSeq = useRef(0);
  /** The controller, reachable from `strand` — which the controller's own
   *  `onStranded` calls, so it cannot close over the value directly. Assigned
   *  right after `createChatController` below. */
  const controllerRef = useRef<ReturnType<typeof createChatController> | null>(null);
  /**
   * Words that have nowhere else to be — the follow-up the CLI never delivered
   * (`onStranded`) and a send the controller refused before it ever reached
   * `addUser` — go back in the BOX when the box is empty.
   *
   * NEVER INTO A BOX THE READER IS TYPING IN. The restore seat appends, and a
   * failed send landing while the next line was half-typed put two messages
   * into one box, sent together on the next Enter (multi-send QA 2026-09-19).
   * With live typing the words become a "not sent" bubble in the outbox
   * instead — parked, not merged — and a click on it (or ↑ in an empty box)
   * brings them back when the reader is ready. It never drains on its own: the
   * run may have READ these words before the stop (Claude Code answers
   * `still_queued: []` for a consumed line), and re-sending them unasked is a
   * duplicate the reader did not type.
   */
  const strand = useCallback(
    (text: string) => {
      if (!text) return;
      const typing = !!boxRef.current?.value.trim();
      const c = controllerRef.current;
      if (typing && c) {
        const bubble = c.postOptimisticUser(text, "notSent");
        setOutbox(
          pushFront(outboxRef.current, {
            id: `o${++outboxSeq.current}`,
            text,
            payload: { opts: {}, bubble, taken: NO_TAKEN },
            notSent: true,
          }),
        );
        return;
      }
      strandSeq.current += 1;
      setStranded({ text, seq: strandSeq.current });
    },
    [boxRef, setOutbox],
  );
  /**
   * A STOP'S HAND-BACK, and it never touches the box (browser QA 2026-09-24:
   * "C", "D" queued, Stop → both gone from the transcript). Every line Claude
   * had not read — landed-but-unechoed follow-ups the controller strands
   * (`still_queued`, `onStranded`) — becomes a "not sent · click to edit"
   * bubble in place, in the order it was said, ahead of anything parked since.
   * Whether the box is empty is not consulted: a stop is about the run, and the
   * reader decides what to resend by pulling a bubble (↑ or a click). The
   * pictures such a line carried take the tray road the controller already
   * owns (`onSendReturned` → `attachBack`) — the strand names only words.
   */
  /**
   * ONE ROW PER SEND ID (Bugbot rounds 2–3, PR #1323). A stop hands an
   * unconfirmed follow-up back TWICE in one tick — `returnSend` (pictures) then
   * `onStranded` (words) — and a `send` that fails on its own hands it back
   * once, through `returnSend` only. The parked road in `onSendReturned` posts
   * the row the moment it is handed back and records the send's id here;
   * `strandAll` then skips a line whose id is recorded. Ids, never text: two
   * identical lines are two sends with two ids and two payloads.
   */
  const postedForSend = useRef<Set<string>>(new Set());
  /** EVERY PARKED LINE'S SEND STILL OUT, by send id → its payload. More than
   *  one can be out at once (a follow-up releases the latch before its `send`
   *  answers, and the next parked line drains behind it), so `onSendReturned`
   *  looks its return up HERE, by the id the controller hands back — never
   *  through the single "current dispatch" ref, which the later dispatch
   *  overwrote. Set at dispatch, deleted in its `finally`. */
  const parkedBySendId = useRef<Map<string, OutboxPayload>>(new Map());
  const postNotSent = useCallback(
    (text: string, payload: OutboxPayload): OutboxEntry<OutboxPayload> | null => {
      const c = controllerRef.current;
      if (!c) return null;
      return {
        id: `o${++outboxSeq.current}`,
        text,
        payload: { ...payload, bubble: c.postOptimisticUser(text, "notSent") },
        notSent: true as const,
      };
    },
    [],
  );
  const strandAll = useCallback(
    (lines: readonly StrandedLine[]) => {
      if (!controllerRef.current) return;
      const entries: OutboxEntry<OutboxPayload>[] = [];
      for (const line of lines) {
        if (line.clientId) journalDrop(line.clientId);
        if (!line.text) continue;
        // ALREADY POSTED, BY ID: `onSendReturned` took this send back earlier
        // (its `send` failed on its own) and posted its row then.
        if (line.sendId && postedForSend.current.has(line.sendId)) {
          postedForSend.current.delete(line.sendId);
          continue;
        }
        // ONE INSERT, IN TYPED ORDER (Bugbot round 4). The controller strands
        // BEFORE it fires `returnSend`, so a parked line's row is posted HERE,
        // in its place among the others, with its own payload looked up by id
        // — and the return that follows finds the id recorded and posts
        // nothing. A landed line, or one the CLI named, rides NO_TAKEN.
        const own = line.returned && line.sendId ? parkedBySendId.current.get(line.sendId) : null;
        const row = postNotSent(line.text, own ?? { opts: {}, bubble: "", taken: NO_TAKEN });
        if (!row) continue;
        entries.push(row);
        if (own && line.sendId) postedForSend.current.add(line.sendId);
      }
      if (entries.length) setOutbox(pushFrontAll(outboxRef.current, entries));
    },
    [setOutbox, postNotSent, journalDrop],
  );

  // One collapse policy per MOUNT, not per module: six compact mounts on the
  // cards wall share this module and their chip keys collide by construction
  // (ui/cardPolicy.ts).
  const [cardPolicy] = useState(createCardPolicy);
  /** `onCommandsChanged`'s target — a ref, because the controller is built once. */
  const commandsChanged = useRef<() => void>(() => {});
  const screenNoteRef = useRef(props.screenNote);
  screenNoteRef.current = props.screenNote;
  const placeInHeadRef = useRef(!!props.placeInHead);
  placeInHeadRef.current = !!props.placeInHead;
  // A CHAT STARTED ON A WEB TAB (D1742, BT-16): the active tab's profile and
  // site, read when the first message goes (`startFileBlock`), and the attach
  // that tab owes the session once the start names it (the effect below).
  const newTaskHereRef = useRef(props.newTaskHere);
  newTaskHereRef.current = props.newTaskHere;
  const webStartRef = useRef<{ start: WebTabStart; at: number } | null>(null);
  const sessionNowRef = useRef<string | null>(null);
  // ── ONE CONTROLLER PER SESSION, SHARED ACROSS MOUNTS (design.md) ─────────
  //
  // The rail popover, its kept seats, the canvas pane and the explorer panes
  // used to build a controller EACH for the same conversation, and their
  // status, transcript and cards drifted apart. The controller now lives in
  // the registry (`protocol/chat-store`), keyed by session id; this mount is a
  // HOST SEAT on it. Reads at send time (model, pane, app state…) and the caret
  // go to the FRONT seat, a send's hand-backs to the seat that sent it, and the
  // run-wide events to every seat — so everything below that the old deps
  // closed over is still where it was, re-pointed every render.
  //
  // THE KEY is the session this mount opens on: the host's id, else the
  // store's. A breakout or an ask is always a NEW conversation, so private
  // (null) — and a private chat joins the registry the moment its first poll
  // names a session (`adoptKey`, below).
  const [seat] = useState(blankSeat);
  const comebackBookedAtRef = useRef(0);
  const hiddenRef = useRef(!!props.seatHidden);
  hiddenRef.current = !!props.seatHidden;
  /** `onStop`'s outbox half, through a ref: it is defined further down. */
  const stopOutboxRef = useRef<() => void>(() => {});
  /** `leaveForSession`, through a ref: the swap watcher below needs it and
   *  it is defined further down. */
  const leaveRef = useRef<() => void>(() => {});
  /** …and the page notes of the chat it moves to (`enterNotes`). */
  const enterRef = useRef<(sessionId: string) => void>(() => {});
  Object.assign(seat, {
    model: () => liveModel.current,
    effort: () => liveEffort.current,
    backend: () => liveBackend.current,
    hasPane: () => paneAnswer.current(),
    // The controller already announces on THIS document
    // (`announceTasksChanged`); the stamp is for every OTHER one (T:16435).
    onActivity: stampChatActivity,
    // A reply newer than a comeback this mount's schedule poll lists cancels
    // it (`ControllerDeps.comebackBookedAt`); through a ref, `sched` is below.
    comebackBookedAt: () => comebackBookedAtRef.current,
    // A poll saw the slash-command list move (SPEC C-2): re-fetch it.
    onCommandsChanged: () => commandsChanged.current(),
    // Follow-ups the CLI never delivered come back as "not sent" bubbles
    // in place, one each, never into the box (`still_queued`, T:15911;
    // browser QA 2026-09-24).
    onStranded: strandAll,
    // THE PUSH CHANNEL. Read at SEND time from the watcher, which is the
    // same object the pull channel answers through — `blockForSend` does
    // push → offload → block, in T's order (T:16483, 5177-5218). Gated on
    // `appFrame()` — A FRAME, RESOLVED HERE, not the polled `hasPane` flag:
    // this is the moment whose state the user is describing. A mount with
    // neither pane still sends nothing, so a cards tile never claims to
    // describe an app it cannot see.
    appStateBlock: () => (appFrame() ? watcher.blockForSend() : Promise.resolve("")),
    // A CHAT ON NO PAGE (`placeInHead`, the workspace's panel) has no
    // pane to describe, so its first message names the file it was
    // opened on — or the task is filed under that file's folder: a canvas
    // node's chat becomes the canvas's (Akshil, 2026-11-29). A folder's
    // marker changes nothing: the server takes only a FILE from it.
    // …AND ON A WEB TAB'S FOLDER (D1742, D1816, BT-16): a brand-new chat
    // there is a web chat — its note names the profile and the site, and the
    // tab is attached to the session the start names.
    startFileBlock: () => {
      if (!placeInHeadRef.current || !file) return "";
      const web = !sessionNowRef.current ? webStartFor(newTaskHereRef.current, file) : null;
      webStartRef.current = web ? { start: web, at: Date.now() } : null;
      return fileOnlyBlock(file, web);
    },
    // Which status-bar terminal the user means: metadata only, "" when the
    // drawer holds no live terminal (platform/lib/terminalFocus.ts).
    // …and, for a chat floating over another page (`screenNote`), what that
    // page is: one more field of the same param, read at send time too.
    terminalHint: async () => {
      const hint = await terminalHintObject();
      const screen = screenNoteRef.current?.() || "";
      if (!hint && !screen) return "";
      return JSON.stringify({ ...(hint ?? {}), ...(screen ? { screen } : {}) });
    },
    // PR4's run-clock hook, through a ref: the strip's store is built after
    // this seat (T:16229, 16321-16330).
    onArtifactsTick: () => artTick.current?.(),
    // T:10608/16341 — the run this turn started is over, so the annotations
    // it carried are HANDLED: drop them. Even on error, deliberately (T's
    // own note): an errored run may not have acted on them, but they were
    // already stamped `sent` and folded into the transcript — re-annotating
    // is one click, silently re-sending is not.
    onRunEnded: () => {
      annRef.current?.resolveSent();
      // T:19078 `snapInvalidate` — the turn that just ended may have edited
      // the file, so the checkpoint chain the landing drew is stale.
      snapInvalidate.current?.();
    },
    // T:17792 — a stale `run` param is not a turn ending: the annotations
    // still have to come back, but nothing ran, so the checkpoint chain the
    // landing drew is exactly as fresh as it was.
    onRunAbandoned: () => {
      annRef.current?.resolveSent();
    },
    /**
     * T:17866 — the caret goes back in the box at the end of EVERY re-attach
     * (a boot `?run=`, an adoption by the standing watch, a scheduled
     * message's attach, P4-17). The registry asks the FRONT seat only, and
     * only a front seat the reader has TOUCHED (a focus or press inside it,
     * `markFront`) takes it: a popover clicked into gets its caret back, a
     * kept seat or a card merely hovered never steals it — focus inside a
     * frame scrolls that frame into view (D348).
     *
     * `preventScroll`, like every other focus in this view: the composer is
     * pinned to the bottom of a scrolling transcript and taking the caret
     * must not move what the reader is looking at.
     */
    focusComposer: () => {
      if (!touched.current || sharedRef.current.frontId() !== seat.id) return;
      // A run ending in the background must not pull the keyboard out of the
      // box, card or modal the reader is typing in now.
      if (focusIsElsewhere(boxRef.current?.form ?? boxRef.current)) return;
      boxRef.current?.focus({ preventScroll: true });
    },
    // The agent saw none of it, so the pictures come back to the tray —
    // never revoked on this road, because those very thumbnails are what the
    // returned chips show (T:16693-16720).
    onSendDelivered: (clientId: string) => journalDrop(clientId),
    onSendReturned: ({ attachments, sendId, text, refused, clientId }) => {
      // Handed back to the reader: it is theirs now, not the page's to
      // re-send after a reload.
      if (clientId) journalDrop(clientId);
      // A REFUSED SEND OWES THE WORDS BACK. The composer cleared its box on
      // the keystroke and the controller turned the message away before it
      // ever reached `addUser`, so there is no bubble and no queue entry
      // holding them: unless they come back to the box they are simply
      // gone (Bugbot, PR #1074). The latch below makes this window hard to
      // reach from the composer; ✓ Done and the walkthrough share the seat,
      // and a refusal must never cost the user a sentence.
      if (refused) strand(text);
      // A DRAINED PARKED LINE THAT DID NOT GO (the host was gone, `send`
      // answered nothing) is not dropped with its bubble: it comes back as
      // a "not sent" row that keeps its words AND its pictures, for the
      // reader to pull (Bugbot, PR #1323). Its `inFlight` entry is spent
      // below like any other; the pictures stay on the row, not the tray.
      // …LOOKED UP BY ITS OWN SEND ID (`parkedBySendId`): a return for any
      // send that was not a parked line takes the ordinary road below.
      const sid = sendId || "";
      const parked = sid ? (parkedBySendId.current.get(sid) ?? null) : null;
      if (parked && !refused && text) {
        // ONE ROW PER SEND ID (Bugbot rounds 3–4). A stop strands BEFORE it
        // returns, so `strandAll` has already posted this line's row in
        // typed order and recorded the id: nothing to post, the id is
        // spent. A `send` that failed on its own strands nothing, so the
        // row is posted here and the id recorded against a later stop.
        if (postedForSend.current.has(sid)) {
          postedForSend.current.delete(sid);
        } else {
          const row = postNotSent(text, parked);
          if (row) {
            setOutbox(pushFront(outboxRef.current, row));
            postedForSend.current.add(sid);
          }
        }
        returnedSends.current.add(sid);
        if (attachments) inFlight.current.delete(attachments);
        return;
      }
      // T:16068 — THE ROLL-BACK SIGNAL, and it NAMES ITS SEND: the agent saw
      // none of THAT message, which is what its notes' `sent = 0` and its
      // overview's revoke hang off. It used to be a counter, and a counter
      // cannot tell "my send came back" from "a send came back while mine
      // was still out" — a second submit inside the first send's capture
      // window bumped it, and the first send rolled back a turn the agent
      // had already taken (Bugbot, PR #1074).
      if (sendId) returnedSends.current.add(sendId);
      if (!attachments) return;
      const back = inFlight.current.get(attachments);
      if (!back) return;
      inFlight.current.delete(attachments);
      attachBack.current?.(back);
    },
    hidden: () => hiddenRef.current,
    // Stop pressed in ANOTHER window on this chat: this window's outbox
    // parks too (`stopOutbox`, below), as it would for its own Stop.
    onStopping: () => stopOutboxRef.current(),
  } satisfies Omit<ChatSeat, "id">);
  /** Every shared chat this mount has acquired and not yet let go — the one it
   *  holds, plus any a discarded render's initializer took (StrictMode calls
   *  it twice). Released at unmount, all of them, so no count is ever leaked. */
  const acquired = useRef<SharedChat[]>([]);
  /** This mount's first effect has run (see `acquireRef`). */
  const committed = useRef(false);
  /** What `acquireSharedChat` needs besides the seat: the terminal-free half
   *  of the old deps. Through a ref so a swap (below) builds for the CURRENT
   *  props without being a hook dependency. Keyed on file + session: the
   *  controller's FILE follows the mount. */
  const acquireRef = useRef<(key: string | null, seed: ParamsSnapshot, f: string | null) => SharedChat>(null!);
  acquireRef.current = (key, seed, f) => {
    const got = acquireSharedChat({
      // Registered under file + session (`sharedChatKey(config.file, key)`).
      key: props.breakout ? null : key,
      make: createChatController,
      config: {
        file: f,
        ...(props.breakout ? { breakout: true } : {}),
        ...(props.breakout && props.breakoutContext ? { breakoutContext: props.breakoutContext.block } : {}),
        ...(props.breakout && props.breakoutSession ? { breakoutResume: true } : {}),
        ...(props.extraParams ? { extraStartParams: props.extraParams } : {}),
        // The transcript restore takes its own road (owner E2E R1, F5):
        // `/api/claude-sessions/history`. See `fetchHistory`.
        history: (hf, sid) => fetchHistory(hf, sid),
        historyCache: sharedHistoryCache,
      },
      seed,
    });
    acquired.current.push(got);
    // A RENDER REACT DISCARDS (a Suspense retry, a concurrent restart) took a
    // count no effect of it will ever let go — its refs die with it — and a
    // keyed chat held by a dead count polls for the life of the page. So a
    // count taken before this mount ever committed is let go after a while
    // unless the mount commits first (CodeRabbit, PR #2219).
    if (!committed.current) {
      setTimeout(() => {
        if (committed.current) return;
        for (const s of [...acquired.current]) releaseOne(s, { now: true });
      }, UNCOMMITTED_RELEASE_MS);
    }
    return got;
  };
  /** Let go of ONE count this mount took on `s`. */
  const releaseOne = useCallback((s: SharedChat, opts?: { now?: boolean }) => {
    const i = acquired.current.indexOf(s);
    if (i < 0) return;
    acquired.current.splice(i, 1);
    s.release(opts);
  }, []);
  // ACQUIRED ONCE PER MOUNT — a lazy initializer, not a memo React may drop —
  // and swapped only by the gestures that change WHICH conversation this mount
  // shows: Back, opening another session, a new `session_id` from the host or
  // the URL, a new `file`.
  const [shared, setShared] = useState<SharedChat>(() =>
    acquireRef.current(
      // The boot's precedence (`seed` there): the store's own id wins, the
      // host's fills a store that has none.
      props.breakout || props.initialAsk ? null : params.get("session_id") || props.initialSessionId || null,
      sharedSeed(params, props),
      file,
    ),
  );
  /** The shared chat this mount holds RIGHT NOW — ahead of `shared` between a
   *  swap and its render, which is what the boot's guard reads. */
  const sharedRef = useRef(shared);
  /** The `file` `sharedRef.current` was acquired for. */
  const sharedFile = useRef(file);
  const autoFocusRef = useRef(props.autoFocus);
  autoFocusRef.current = props.autoFocus;
  /** The reader has touched THIS mount (a focus or a press inside it) — what
   *  lets the registry's `focusComposer` hand the caret back here. A kept seat
   *  or a hovered card nobody pressed never takes it. */
  const touched = useRef(false);
  /** This mount's seat + params mirror on the shared chat it holds. */
  const bound = useRef<{ shared: SharedChat; undo: () => void } | null>(null);
  /**
   * SEAT THIS MOUNT ON `next`: attach the host seat and mirror the shared
   * chat facts (`CHAT_SHARED_KEYS`) between this mount's own store — the URL
   * for a pane, memory for a popover — and the controller's. Everything else
   * in the mount's store (model, effort, msg, paneview, queued…) stays this
   * mount's. `session_id` only ever flows shared → mount: a change on the
   * mount's side is a SWAP (the watcher below), never a re-point of a chat
   * other windows share.
   *
   * `prep` runs while NO mirror is up, so what it writes reaches only this
   * mount's store.
   *
   * A mount that may not take the keyboard does not take FRONT by arriving
   * either: a kept seat or a thumbnail mounting behind the window the reader
   * is in must not become the seat the caret and the send-time reads go to.
   * It becomes front the first time the reader touches it.
   */
  const bind = useCallback(
    (next: SharedChat, prep?: () => void) => {
      if (bound.current?.shared === next) return;
      bound.current?.undo();
      bound.current = null;
      prep?.();
      const before = next.frontId();
      const detach = next.attachHost(seat);
      if (!autoFocusRef.current && before) next.setFront(before);
      const unmirror = mirrorParams(params, next.params, CHAT_SHARED_KEYS);
      bound.current = {
        shared: next,
        undo: () => {
          unmirror();
          detach();
        },
      };
    },
    [params, seat],
  );
  /** Move this mount to another conversation's shared chat (or a fresh private
   *  one): seat it there, let go of the old one. The old one keeps running for
   *  any other mount on it — its run loop is never this mount's to stop — but
   *  if this mount was its last, it goes NOW, not after the grace: a swap is
   *  the reader leaving that chat, and a loop left polling it for 30 s is a
   *  second poller on a conversation (the same session under another `file`)
   *  whose cursor-advancing polls can eat turns the live window should paint
   *  (Cursor, PR #2219). The grace is for a CLOSE, which an unmount is. */
  const swapShared = useCallback(
    (key: string | null, seed: ParamsSnapshot, f: string | null, prep?: () => void): SharedChat => {
      const prev = sharedRef.current;
      const next = acquireRef.current(key, seed, f);
      sharedFile.current = f;
      if (next === prev) {
        releaseOne(next); // the acquire above was a second count on the one we hold
        return prev;
      }
      bind(next, prep);
      releaseOne(prev, { now: true });
      sharedRef.current = next;
      setShared(next);
      return next;
    },
    [bind, releaseOne],
  );
  /** A release the cleanup below scheduled and a re-run may take back. */
  const pendingRelease = useRef<SharedChat[] | null>(null);
  useEffect(() => {
    // A RE-RUN, not a new mount (StrictMode's double pass, a new `params`):
    // keep the chat the cleanup was about to let go — a private one could not
    // be taken again by key.
    pendingRelease.current = null;
    committed.current = true;
    // A commit slower than `UNCOMMITTED_RELEASE_MS`: the chat this render took
    // was let go meanwhile, so it is taken again.
    if (sharedRef.current.isDisposed()) {
      const again = acquireRef.current(sharedRef.current.key, sharedSeed(params, props), sharedFile.current);
      sharedRef.current = again;
      setShared(again);
    }
    // Any count a DISCARDED render took is let go now: it was never attached.
    for (const s of [...acquired.current]) if (s !== sharedRef.current) releaseOne(s);
    bind(sharedRef.current);
    if (autoFocusRef.current) sharedRef.current.setFront(seat.id);
    return () => {
      bound.current?.undo();
      bound.current = null;
      // NOT a dispose: the registry keeps the loop for any other mount on this
      // chat, and for 30 s after the last one leaves (a popover reopened).
      const all = [...acquired.current];
      pendingRelease.current = all;
      queueMicrotask(() => {
        if (pendingRelease.current !== all) return;
        pendingRelease.current = null;
        for (const s of all) releaseOne(s);
      });
    };
  }, [bind, params, seat, releaseOne]);
  // A NEW TARGET IN PLACE (`ChatBody` is not keyed on `file`): a new chat for
  // it — the registry keys on file + session, so even the same session gets a
  // controller built for the new file — and the boot below runs again on it
  // (`bootedFor`).
  //
  // The registry keys on the session alone, so the same session under the new
  // file is the SAME chat: kept while other windows share it (they send with
  // the file it was built for), rebuilt — a fresh private chat, booted below,
  // filed under the session again once it opens it — when this mount is alone.
  useEffect(() => {
    if (sharedFile.current === file) return;
    const cur = sharedRef.current;
    const sole = cur.seats().every((x) => x.id === seat.id);
    if (!sole && cur.key && cur.key === params.get("session_id")) {
      sharedFile.current = file;
      return;
    }
    swapShared(null, sharedSeed(params, props), file);
  }, [file, swapShared]);
  const controller = shared.controller;
  /** Every send this mount makes goes through here, so its hand-backs
   *  (`onSendReturned`, `onStranded`) come back to THIS seat. */
  const sender = useMemo(() => shared.bindSender(seat.id), [shared, seat]);
  /** The front seat — the mount the reader last touched. */
  const markFront = useCallback(() => {
    if (hiddenRef.current) return;
    touched.current = true;
    sharedRef.current.setFront(seat.id);
  }, [seat]);
  // HIDDEN ↔ SHOWN: the registry re-elects front (a hidden front hands it to
  // the newest shown seat; a seat shown while none is front takes it).
  // Showing is an arrival like a mount's `autoFocus`: front at once.
  useEffect(() => {
    const s = sharedRef.current;
    s.setHidden(seat.id);
    if (!props.seatHidden && autoFocusRef.current) s.setFront(seat.id);
  }, [props.seatHidden, shared, seat]);
  // For `strand`, which the controller itself calls (see `controllerRef`).
  controllerRef.current = controller;

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  // THE WEB TAB'S ATTACH (D1742, BT-16): the session a web start named, given
  // to the tab it was started on — once, and only for a start of a moment ago
  // (a session this mount moves to some other way attaches nothing).
  sessionNowRef.current = state.sessionId ?? null;
  useEffect(() => {
    const sid = state.sessionId;
    const pending = webStartRef.current;
    if (!sid || !pending) return;
    webStartRef.current = null;
    if (Date.now() - pending.at < WEB_ATTACH_WINDOW_MS) pending.start.attach(sid);
  }, [state.sessionId]);
  // A PRIVATE CHAT LEARNED ITS SESSION (a new chat's first poll, a queued
  // chat's adoption) — or a fork moved this one to a new id: file it under
  // that id, so the next mount on the session joins this controller rather
  // than building a second. A breakout stays private for its whole life.
  // ANOTHER CONTROLLER ALREADY HOLDS THAT SESSION (a queued leader adopted by
  // two chats): this mount moves onto the registered one, and lets the private
  // duplicate go.
  useEffect(() => {
    const sid = state.sessionId;
    if (!sid || props.breakout) return;
    const s = sharedRef.current;
    if (s.controller !== controller || s.key === sid) return;
    if (adoptKey(s, sid)) return;
    // THE CONTROLLER THAT OWNS THE LIVE RUN IS NEVER LET GO for the one already
    // filed under its session: it holds the stream and this mount's own turn.
    // It moves over once its run is done (`state.status` below).
    if (controller.isBusy() || state.status !== "idle") return;
    // …and the chat it joins re-reads the transcript: the turn this mount just
    // watched land may be one that chat never saw.
    const next = swapShared(sid, { session_id: sid }, sharedFile.current);
    void next.controller.refreshHistory(sid);
  }, [state.sessionId, state.status, controller, props.breakout, swapShared]);
  // A NEW `session_id` ON THIS MOUNT'S OWN STORE — the host's (`useHostIds`),
  // the address bar's (Back/Forward) — is another conversation: a swap, never
  // a write into the chat other windows share (the mirror does not carry
  // `session_id` that way). Deferred a microtask so it reads the settled
  // stores, not a write the mirror is in the middle of.
  //
  // …AND A `run` STILL ON THAT STORE (Back/Forward onto a mid-turn URL) is
  // re-attached, the way the boot does: opened first, then resumed as that
  // session's own (Cursor, PR #2219).
  //
  // AN ID REMOVED is NOT followed, as it never was before the shared chat: the
  // chat on screen stays, and so does where its next send goes. Going home on
  // it would empty a kept panel seat whose store read the live `_right` for a
  // moment while the panel closed (panel-params `heldQuery`).
  useEffect(
    () =>
      params.onChange(() => {
        queueMicrotask(() => {
          // A KEPT, HIDDEN seat follows nothing: its store may read the live
          // `_right` for a moment while it is put away (panel-params), and a
          // swap there would re-point a chat nobody is looking at.
          if (hiddenRef.current) return;
          const want = params.get("session_id") || "";
          const cur = sharedRef.current;
          const have = cur.params.get("session_id") || cur.controller.getState().sessionId || "";
          if (!want || want === have || props.breakout) return;
          const runId = params.get("run") || "";
          // What this mount parked or held for the chat being left stays
          // there (`leaveForSession`).
          leaveRef.current();
          const next = swapShared(want, { session_id: want }, sharedFile.current);
          enterRef.current(want);
          const ctl = next.controller;
          void (async () => {
            if (!sessionShown(ctl, want, runId)) {
              await ctl.openSession(want, { backend: sessionSeed(want)?.backend || "" });
            }
            if (runId && !ctl.hasActiveRun() && !ctl.hasShownRun(runId)) {
              await ctl.resumeRun(runId, { ownSession: want });
            }
          })();
        });
      }),
    [params, swapShared, props.breakout],
  );
  // The task registry by id, for the agent / monitor chips (`ui/tasksContext`).
  const tasksById = useMemo(() => taskIndex(state.tasks), [state.tasks]);
  // The Allow button on a refused call needs an agent whose classifier refused
  // it (Claude) and a conversation a send would resume or start: its session id,
  // which a restored chat has without ever having had a run this page. A
  // `_preview=1` thumbnail is display-only, so it offers no button.
  const allowDenied = useMemo(
    () =>
      !props.preview && (state.backend || "claude") === "claude" && state.sessionId ? controller.allowDenied : null,
    [props.preview, state.backend, state.sessionId, controller],
  );

  const deniedRisk = useMemo(
    () => (!props.preview && (state.backend || "claude") === "claude" && state.sessionId ? controller.deniedRisk : null),
    [props.preview, state.backend, state.sessionId, controller],
  );

  /**
   * THE DOOR OPENS WHEN THE RUN IS LIVE, not when the controller took the
   * message.
   *
   * `sendMessage` sets its own `sending` gate before its first await and holds
   * it for the whole turn, but the STATUS the composer reads stays `idle` until
   * `pollLoop` reports — one `start` round-trip away. A line typed inside that
   * window read as "no run yet", so the composer sent it as a fresh message
   * rather than a follow-up: the controller refused it out loud, and the
   * refusal took the optimistic bubble down with it. The words were nowhere
   * (Bugbot, PR #1074).
   *
   * So the latch stays shut across the start window and lifts here, on the
   * first status that is not `idle` — from which point the composer routes the
   * same keystroke to `sendFollowUp`, which the run can actually take.
   * `dispatchSend`'s own release is the other end: a send that never went live
   * (refused, or a `start` that failed) must not latch the box for ever.
   */
  useEffect(() => {
    if (liveWait.current && state.status !== "idle") releaseSend(liveWait.current);
  }, [state.status, releaseSend]);

  // ── the attachments this message will carry (PR2, inventory 03) ────────────
  //
  // The tray lives HERE and not in the composer, for the reason T keeps
  // `shotAttached` at module scope: the camera that fills it is in the control
  // strip, the chips that show it are above the box, the receipts it becomes are
  // in the transcript and the send that empties it is the controller's — four
  // places, one list.
  const attach = useAttachments({
    // THE FRAME WHOSE DOCUMENT IS THE APP, read at gesture time: ours when we
    // have a pane, the HOST's marked one when we do not (`appFrame`). A capture
    // aimed at the element as it was when this callback was made would
    // photograph a document that has since been replaced by a mode swap — and
    // one aimed at `paneFrame` alone found nothing at all in the hosted
    // `?_side=claude` layout, where the only app frame is the host's. T does not
    // have this seam because `appWindow()` reads off `annFrame` whichever of the
    // two it is (T:4865), and the camera reads `annFrame`.
    // In the FOREIGN posture (SPEC §56 WS-55) the camera photographs the page
    // the active tab shows instead — its marked content frame, and nothing on
    // a page that has none — and never this chat's own (absent) pane.
    frame: () => (foreignRef.current.page ? foreignFrame() : appFrame()),
    // What the shutter flashes over: that frame's own box, which is the offset
    // parent the pins and the highlight also live in (T:11233). The host's frame
    // is a node in THIS document (Preview.tsx renders both columns), so its
    // parent is a real box to flash over.
    flashHost: () =>
      (foreignRef.current.page ? foreignFrame() : appFrame())?.parentElement ?? null,
    paneNoun: pane.paneNoun,
    // …and in that posture each picture is OF A PAGE: one seat per page, and
    // the page's name on the picture (`useAttachments` `page`).
    ...(props.annotatePage
      ? {
          page: () => {
            const pg = foreignPage();
            if (!pg) return null;
            return {
              key: pg.key,
              label: pg.label,
              name: "screenshot of " + pageWireName(pg),
            };
          },
        }
      : {}),
  });
  /** The picture the viewer is showing, pending or sent (T:10681 `shotViewing`). */
  const [viewing, setViewing] = useState<Viewable | null>(null);
  // The tray's hand-back, reachable from the controller's callback above. In an
  // EFFECT and not the render body: a render React throws away (a StrictMode
  // double-invoke, a concurrent attempt that loses) must not leave its handle
  // installed for the controller to call.
  useEffect(() => {
    attachBack.current = attach.giveBack;
    return () => {
      attachBack.current = null;
    };
  }, [attach.giveBack]);

  /**
   * THE TWO CAPTURE LISTENERS THE CHAT OWNS, registered from its own mount.
   *
   *   * `watchTopOrigin` learns the top window's viewport origin from the click
   *     that PRECEDES a capture (T:9812). It used to be registered at module
   *     load, which put a document-wide listener on every bundle that so much as
   *     imports `shots/*` — the chat flag off included.
   *   * `watchStreamTeardown` ends the kept tab share on `pagehide` and on this
   *     unmount, which is what the xo-capture header promises: the browser's
   *     "sharing this tab" indicator must not outlive the chat that raised it
   *     (T:9731).
   */
  useEffect(() => {
    const win = typeof window === "undefined" ? null : window;
    const offOrigin = watchTopOrigin(win);
    const offStream = watchStreamTeardown(win);
    return () => {
      offOrigin();
      offStream();
    };
  }, []);

  // ── the annotations this message will carry (PR3, inventory 02) ───────────
  //
  // `useAnnotations` is the door: it owns the store, the mode machine, the
  // target poll, the overlay and the six listeners inside the framed document.
  // What is left here is the SEAMS — eight of them, listed in `ann/README.md` —
  // and the two facts only this file knows: which composer is on screen, and
  // whether a send is allowed right now.
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;
  const statusRef = useRef(state.status);
  statusRef.current = state.status;
  /** T:8505 `annAutoSubmit` — the composer that is actually mounted (home or
   *  chat, never both) hands its own send in here. */
  const submitBox = useRef<((seed?: string) => boolean) | null>(null);
  const insertBox = useRef<((text: string) => void) | null>(null);
  /** `.c-leftview`, from the pane. The pins, the ring and every popover
   *  coordinate are measured against this box and not against `.c-left`
   *  (T:6888). */
  const [stage, setStage] = useState<HTMLElement | null>(null);

  /**
   * THE VOICE WALKTHROUGH's state machine, built once. Its ports read `annRef`
   * rather than closing over the hook, because the two need each other: the
   * coordinator asks the recorder whether a mic is live (`AnnRecorder`), and the
   * recorder writes its marks into the coordinator's store.
   *
   * `notes` is a PORT and not the store itself — `ann/rec.ts` deliberately knows
   * nothing about `Annotation` — so `spoken` is translated to `content` here, in
   * the one place that speaks both. The anchor's own `text` (the element digest)
   * is NOT that field and rides through in `rest`: two facts, two names.
   */
  const [walkFailed, setWalkFailed] = useState<(VoiceFailure & { retry: () => Promise<void> }) | null>(null);
  /** Moves with every walkthrough and every switch of conversation; `took` is
   *  its value at the last walkthrough. Words, or a failure, that come back to
   *  another value belong to a chat that is no longer here. */
  const walkGen = useRef({ now: 0, took: 0 });
  const [recorder] = useState<Recorder>(() =>
    createRecorder({
      failed: ({ error, path, retry }) => {
        if ((error as { type?: string } | null)?.type === "cancelled") return;
        const mine = walkGen.current.took;
        const wanted = () => walkGen.current.now === mine;
        if (!wanted()) return;
        let out: Promise<void> | null = null;
        setWalkFailed({
          line: voiceFailedLine(error),
          detail: (error as Error | null)?.message || String(error),
          path,
          // One at a time: a composer that remounts mid-retry has a fresh button.
          retry: () =>
            (out ??= retry(wanted)
              .then(() => {
                if (wanted()) setWalkFailed(null);
              })
              .finally(() => {
                out = null;
              })),
        });
      },
      late: (intro) => {
        if (insertBox.current) return insertBox.current(intro);
        strandSeq.current += 1;
        setStranded({ text: intro, seq: strandSeq.current });
      },
      capture: (o) => captureAudio(o),
      // Fire-and-forget by contract: the model load overlaps the recording, so
      // the stop is not the first thing that ever asks for it (T:7814).
      warm: () => void warmTranscriber(),
      transcribe: (path) => transcribe({ path, words: true }),
      notes: {
        add: (note) => {
          const store = annRef.current?.store;
          if (!store) return;
          // `RecAnchor`'s own keys ride along untyped by design (the recorder is
          // handed the anchor the click handler built and never reads into it),
          // so the cast is the honest spelling of that contract.
          const { spoken, sent, ...rest } = note as RecAnnotation & Record<string, unknown>;
          store.add({
            ...(rest as unknown as Omit<Annotation, "id" | "createdAt">),
            content: spoken,
            ...(sent ? { sent: 1 as const } : {}),
          });
        },
        get: (id) => {
          const c = annRef.current?.store.list().find((n) => n.id === id);
          if (!c) return undefined;
          const out: RecAnnotation = { id: c.id, spoken: c.content };
          if (typeof c.t === "number") out.t = c.t;
          if (c.kind) out.kind = c.kind;
          if (c.createdAt) out.createdAt = c.createdAt;
          if (c.sent) out.sent = true;
          return out;
        },
        // ONE save, one notification, whatever the count: the transcript folds
        // into a whole walkthrough, not note by note (`store.merge`).
        assign: (texts) => {
          const store = annRef.current?.store;
          if (!store) return;
          const words = new Map(texts.map((t) => [t.id, t.text]));
          const next = store
            .list()
            // NOT ONTO A NOTE THE AGENT ALREADY HAS (Bugbot, PR #1074). A mark
            // sent before its words landed cannot be corrected by rewriting the
            // page's copy: Claude was handed the note as it stood, and a silent
            // edit afterwards makes this page and that transcript disagree about
            // what was asked. `isSendableNow` is the half that keeps a WORDLESS
            // mark from being sent at all; this is the other half, for a mark
            // whose words the reader typed by hand and sent mid-walkthrough.
            .filter((n) => words.has(n.id) && !n.sent)
            .map((n) => ({ ...n, content: words.get(n.id) as string }));
          if (next.length) store.merge(next);
        },
        remove: (ids) => annRef.current?.store.removeMany(ids),
      },
      mode: {
        isArmed: () => annRef.current?.machine.armed() ?? false,
        capable: () => annRef.current?.target.capable() ?? false,
        arm: () => annRef.current?.machine.set(true),
        disarm: () => annRef.current?.machine.set(false),
        epoch: () => annRef.current?.machine.epoch() ?? 0,
        syncParam: () => annRef.current?.store.syncModeParam("2"),
      },
      /**
       * T:8289 — everything said BEFORE the first click is the message's own
       * prompt, so it rides the walkthrough's own send.
       *
       * SYNCHRONOUS, AND THE INTRO TRAVELS WITH THE PRESS. It used to be
       * written into the box through the composer's `restore` seat — a STATE
       * write — and the send pressed from a `setTimeout(0)`, on the assumption
       * that one macrotask is enough for React to have applied it. It is not a
       * guarantee: the timer could run first, `submit` then read an empty box,
       * and the notes went to the agent without the sentence that introduced
       * them (Bugbot, PR #1074). The seat takes the words as an argument
       * instead, so there is no window to lose them in.
       */
      deliver: (intro, spoke) => {
        if (!spoke && !intro) return;
        // `canSend`'s own gate (T:7720 `activeRun || !sending`): only the width
        // of a start request is a moment with nowhere to put them.
        const sent =
          statusRef.current === "starting"
            ? false
            : (submitBox.current?.(intro || undefined) ?? false);
        // REFUSED — no composer mounted, a scheduled message pending, the send
        // window latched. The words are not dropped: they go back to the box,
        // which is the one place the reader can act on them.
        if (!sent && intro) {
          strandSeq.current += 1;
          setStranded({ text: intro, seq: strandSeq.current });
        }
      },
    }),
  );
  const recSnap = useSyncExternalStore(recorder.subscribe, recorder.snapshot, recorder.snapshot);
  const walkLive = recSnap.state !== "off";
  // Another walkthrough, or another conversation, is past the last one's
  // failure. ("" → id is this conversation getting its id, not a switch; opening
  // another from the landing says so itself, `leaveForSession`.)
  const walkChat = useRef({ sid: state.sessionId, file, live: false });
  useLayoutEffect(() => {
    const was = walkChat.current;
    walkChat.current = { sid: state.sessionId, file, live: walkLive };
    // Layout, as the composer's own mic: no words land between the commit that
    // re-points this chat and the drop.
    const switched = was.file !== file || (!!was.sid && was.sid !== state.sessionId);
    const began = walkLive && !was.live;
    if (!switched && !began) return;
    walkGen.current.now += 1;
    if (began) walkGen.current.took = walkGen.current.now;
    setWalkFailed(null);
  }, [walkLive, state.sessionId, file]);
  const walkthroughFailed = useMemo(
    () => walkFailed && { failed: walkFailed, retry: walkFailed.retry, dismiss: () => setWalkFailed(null) },
    [walkFailed],
  );
  /** The mode machine's own view of the mic: four questions, no microphone. */
  const annRecorder = useMemo<AnnRecorder>(
    () => ({
      // "starting" TOO — the width of the getUserMedia prompt. With it excluded
      // the machine called that window Comment mode: the bar showed ✓ Done, the
      // Comment seat came alive beside a mic that was about to open, and
      // `set(false)` skipped `end()`, so a dismissal could not cancel the
      // in-flight capture and the mic came up after the reader had left
      // (Bugbot, PR #1074). `commentSeatName` already read it this way; this is
      // the other half of the same fact — and `rec.ts` arms the MODE at the
      // press for the same reason, so `armed()` (Esc, the nav lock, the narrow
      // view's disarm) is true for that window too.
      //
      // `cancelling` is NOT here: a dismissed start being put back down has
      // already handed the mode back, and calling it a recording would send
      // `set(false)` looking for something to stop.
      recording: () => {
        const s = recorder.snapshot().state;
        return s === "starting" || s === "recording";
      },
      settling: () => recorder.snapshot().busy,
      end: () => void recorder.end(),
      discard: () => void recorder.discard(),
      // The teardown's ending, and the one of the three that is NOT a promise:
      // a `pagehide` handler gets no await, which is why `rec.ts` spells this
      // one synchronously (T:8796-8812).
      abandon: () => recorder.abandon(),
    }),
    [recorder],
  );

  // THE CHAT'S DESTINATION, for the mode bar's "→ <chat>" (foreign posture
  // only, SPEC §56 WS-55): written where the header's task row is read, read
  // live by the bar's paint.
  const destTitle = useRef<string | null>(null);
  const ann = useAnnotations({
    params,
    ...(props.annotatePage ? { destination: () => destTitle.current } : {}),
    // `chat_only=1`: the pane belongs to the host, so the overlay is INJECTED
    // into the marked frame's document rather than being a node of this one.
    hosted: chatOnly,
    noPane: pane.noPane,
    ...(props.annotateTarget ? { annotateTarget: props.annotateTarget } : {}),
    // THE FOREIGN POSTURE's pages: every note stamped with the page it was
    // made on, pins and badges only for the page on screen (SPEC §56 WS-55).
    ...(props.annotatePage ? { page: foreignPage } : {}),
    // The ONE thing that genuinely has to live in the parent: the cross-origin
    // overlay stands over the frame's rect, and that rect is in the host's
    // layout. Same origin by construction — the host marked the frame for us —
    // and guarded anyway, because a `parent` we cannot read is the honest
    // "no XO overlay" answer rather than a throw at poll time.
    //
    // IN THE FOREIGN POSTURE the frame is not in our parent at all: it is in
    // a TAB's document (the canvas workbench inside its tab), and our own
    // `parent` is ourselves (the host's panel chat). The overlay stands in the
    // document that OWNS the frame, which is the one its rect is measured in.
    parentDocument: () => {
      if (foreignRef.current.page) {
        try {
          return foreignFrame()?.ownerDocument ?? null;
        } catch {
          return null;
        }
      }
      try {
        const win = typeof window === "undefined" ? null : window;
        if (!win || win.parent === win) return null;
        return win.parent.document;
      } catch {
        return null;
      }
    },
    // T:7291 — the parked composer's home is the chat column.
    composerHome: () => columnRef.current,
    // T:7720 `activeRun || !sending`: a live run takes the notes as a follow-up,
    // and only the width of a start request is a moment with nowhere to put
    // them.
    canSend: () => statusRef.current !== "starting",
    // AND IT ANSWERS. `submit` returns false for every road the composer
    // refuses on — a pending scheduled message, an upload still in flight, a
    // send already out — and `?? false` makes "no composer is mounted at all"
    // the same honest answer. ✓ Done keeps its round armed on a `false` rather
    // than disarming over notes nobody was handed (Akshil, 2026-09-17).
    autoSubmit: () => submitBox.current?.() ?? false,
    // …and the reader is told, in the chat's own "this did not go" slot — the
    // same card `refuseQueuedSend` writes, because from their side this is the
    // same event. The mode staying armed is the fix; this is the sentence that
    // stops it reading as a stuck button.
    onSendRefused: (why) =>
      controller.reportTrouble({
        kind: "generic",
        message:
          why === "starting"
            ? "Your notes were not sent: the last message is still going out." +
              " They are still here — press ✓ Done again in a moment."
            : "Your notes were not sent: this chat cannot take a message right now." +
              " They are still here, and comment mode is still on.",
      }),
    // T:7670 — arming over a cross-origin target is the natural moment for the
    // ONE tab-share prompt, and only where the native screen shot is off: with
    // it there is no prompt at all, and raising one here would be the prompt
    // that change exists to remove. Swallowed whole — a declined share means
    // notes without pictures, which every capture path already degrades to.
    onXOArm: () => {
      if (isNativeOff()) void getStream().catch(() => {});
    },
    viewerOpen: () => viewingRef.current !== null,
    recorder: () => annRecorder,
    // While a walkthrough owns the click the RECORDER writes the note: it mints
    // the id and the `t` the transcript is matched against.
    recMark: (anchor: AnnAnchor) => recorder.mark(anchor as RecAnchor),
    recMarkPoint: (cx, cy, win, nearPath) => recorder.markPoint(cx, cy, win, nearPath ?? null),
  });

  // A CHIP OF ANOTHER PAGE'S DOOR and the per-page unsent counts (SPEC §56
  // WS-55), both host callbacks read through refs so a host that re-renders
  // with fresh closures never re-fires the count.
  const hasShowPage = !!props.onShowPage;
  const showPageRef = useRef(props.onShowPage);
  showPageRef.current = props.onShowPage;
  const showPage = useCallback((p: { key: string; url: string | null }) => showPageRef.current?.(p), []);
  const pageNotesRef = useRef(props.onPageNotes);
  pageNotesRef.current = props.onPageNotes;
  const hasPageNotes = foreign && !!props.onPageNotes;
  const lastPageNotes = useRef("{}");
  const pendingNoteList = ann.annotations;
  useEffect(() => {
    if (!hasPageNotes) return;
    const counts: Record<string, number> = {};
    for (const n of pendingNoteList) {
      if (n.sent || n.page === undefined) continue;
      counts[n.page] = (counts[n.page] ?? 0) + 1;
    }
    const sig = JSON.stringify(counts);
    if (sig === lastPageNotes.current) return;
    lastPageNotes.current = sig;
    pageNotesRef.current?.(counts);
  }, [hasPageNotes, pendingNoteList]);
  useEffect(() => {
    if (!hasPageNotes) return;
    return () => {
      lastPageNotes.current = "{}";
      pageNotesRef.current?.({});
    };
  }, [hasPageNotes]);

  annRef.current = ann;
  // `noAnnTools` PINS THE CHAT VIEW (useNarrowView `chatViewOnly`), so the
  // preview is never on screen and nothing can undo an armed mode: no seat,
  // no toggle. The hook's arrival disarm runs at MOUNT, but the mode arms
  // later, when the target arrives and `bootFromParam` reads `annmode=1` —
  // so this watches the armed state itself and disarms whenever it comes on.
  useEffect(() => {
    if (props.noAnnTools && ann.armed) ann.arriveNarrowChat();
  }, [props.noAnnTools, ann.armed, ann]);
  // The seam above, parked from an EFFECT — the most recently mounted chat owns
  // it, and a render React discarded must not.
  useEffect(() => {
    annForTests = ann;
    return () => {
      if (annForTests === ann) annForTests = null;
    };
  }, [ann]);

  /**
   * A34 / T:7788 — WHETHER THIS MACHINE HAS A MIC AT ALL. `captureSources` says
   * so WITHOUT prompting for permission (CP-7), which is what makes it safe to
   * ask before anyone has pressed anything: a machine that cannot record gets no
   * mic seat rather than one that could only ever alert — "absent beats dead",
   * the rule the camera seat already follows.
   *
   * Asked at boot AND again on every arm, because `granted` moves with TCC and
   * does not wait for this process to restart. Anything but an explicit
   * `available: false` keeps the seat, so a probe that fails degrades to showing
   * it rather than to hiding the feature.
   *
   * ONE PROBE, TWO ANSWERS, which is how T reads it too (T:7841-7852 takes the
   * still and the mic off the same `src`): the SCREENSHOT half decides whether
   * the native still road is open at all, and getting that from the probe
   * rather than from a live 409 is what makes the cross-origin tab-share
   * prompt fire at arm time, where the user activation is
   * (`shots/noteSourcesProbe`).
   */
  // A LATER MOUNT STARTS FROM THE LAST ANSWER (`lastAudioProbe`): the probe
  // is about the machine, not the chat, and a mic that appeared ~300 ms after
  // every chat opened re-fitted the composer's pill row under the reader
  // (owner, 2026-12-02: switching tasks "has some UI that jumps"). Each mount
  // still asks, and a changed answer still lands.
  const [micShown, setMicShown] = useState(() => lastAudioProbe !== false);
  // THE COMPOSER'S OWN MIC (dictation, `ui/MicButton`) reads the same probe,
  // on the Bots composer's stricter rule: the button exists only once the
  // machine has said it can record — never on a probe that has not answered.
  const [dictate, setDictate] = useState(() => lastAudioProbe === true);
  // A PROBE THAT FAILED IS ASKED AGAIN (Bugbot, PR #2372): `dictate` only ever
  // turns on from an answer, so a chat that loaded before the capture route
  // was up would otherwise never draw the mic. Three more asks, a few seconds
  // apart, then it waits for the next arm like before.
  const [probeTry, setProbeTry] = useState(0);
  const annArmed = ann.mode !== "off";
  useEffect(() => {
    let live = true;
    let retry = 0;
    void captureSources()
      .then((sources) => {
        // BEFORE the `live` gate and outside it: this is module state about the
        // PLATFORM, not component state about this mount, and it is just as
        // true for the next mount as for this one. An unmount racing the probe
        // should not throw the answer away.
        noteSourcesProbe(sources);
        const audioNow = sources.audio?.available;
        lastAudioProbe = audioNow === true ? true : audioNow === false ? false : null;
        if (!live) return;
        const audio = sources.audio;
        setMicShown(audio?.available !== false);
        setDictate(audio?.available === true);
        // AND SAY WHY THE SEAT WENT (T:7801). The reason string is CP-11's, and
        // it names a browser that CAN record — so a reader with no seat and no
        // explanation at least has the console to go on. Swallowing it left
        // "the feature is missing" indistinguishable from "the feature is
        // broken".
        if (audio?.available === false) {
          console.warn("spoken walkthroughs unavailable:", audio.reason || "");
        }
      })
      .catch(() => {
        /* no answer is not a NO: the walkthrough's seat stays */
        if (live && probeTry < PROBE_RETRIES) {
          retry = window.setTimeout(() => setProbeTry((n) => n + 1), PROBE_RETRY_MS);
        } else if (live) {
          // Every ask of THIS mount failed. No answer is not a NO: the
          // walkthrough's seat is back (a mount seeded hidden by an older
          // "no" would otherwise keep it hidden), and a mic seeded from an
          // older "yes" stays — the machine has said it can record, and
          // dropping it mid-take would take its Stop away (CodeRabbit,
          // #2629). The seed is spent either way. A mount already gone
          // (unmount, a re-arm) clears nothing: a newer probe may have
          // written that seed (Bugbot, #2629).
          lastAudioProbe = null;
          setMicShown(true);
        }
      });
    return () => {
      live = false;
      window.clearTimeout(retry);
    };
  }, [annArmed, probeTry]);

  /**
   * The recorder's state, told to the mode machine (T:8114's `.busy` seat) and
   * to the bar's clock.
   *
   * `setBusyHold` is `annBusyHold`: the nav lock is the MODE's claim, and
   * through Stopping…/Transcribing… the mode is still armed (the transcription
   * belongs to THIS chat) — so the hold outlives the recording flag and is
   * released by the disarm at the end of the settle.
   */
  useEffect(() => {
    const m = ann.machine;
    m.setBusyHold(recSnap.busy);
    m.setPhase(
      recSnap.state === "transcribing" ? "transcribing" : recSnap.busy ? "settling" : null,
    );
    ann.setClock(recSnap.state === "recording" ? recClockText(recSnap.seconds * 1000, recSnap.marks) : "");
  }, [ann, recSnap]);

  /** The bar's three buttons in the SPLIT layout. (The injected and
   *  cross-origin bars get the same three from inside the hook, since their node
   *  is built over there.) */
  const annBarHandlers = useMemo<AnnBarHandlers>(
    () => ({
      onDone: () => void ann.done(),
      onStop: () => void recorder.end(),
      // T:8419 — ONE dispatcher: the trash throws the walkthrough while one
      // records and the round's notes otherwise.
      onDiscard: () => ann.discard(),
      onResize: (bar) => barFit(bar),
    }),
    [ann, recorder],
  );
  /** `picker: null` — the Element/Point pill is ONE node the coordinator owns
   *  and adopts into the bar's `.slot` on its own paint; a second writer would
   *  fight it for the node. */
  const annBarPaint = useMemo(
    () => ({
      mode: ann.mode,
      clock: recSnap.state === "recording" ? recClockText(recSnap.seconds * 1000, recSnap.marks) : "",
      picker: null,
    }),
    [ann.mode, recSnap],
  );

  // ── the three pills ────────────────────────────────────────────────────────
  const defaults = useComposerDefaults(file, params, !!props.hostSeededSettings, state.backend, !!props.settingsFixed);
  // The peek is drawn by the shell's overlay (App's `BreakoutCards`), which an
  // embed and the phone page do not mount: there the row opens its output
  // inline, and a subagent card toggles its nested rows.
  const peekAgent =
    !props.breakout && !IS_EMBED && !isLanHost() && !props.compact
      ? (t: TaskRecord) =>
          void openAgentPeek({
            sessionId: state.sessionId ?? "",
            file: file ?? "",
            toolUseId: t.tool_use_id,
            title: t.description || "Agent",
            subtitle: [t.subagent_type, agentModelLabel(t, defaults.model), statusLabel(t.status)]
              .filter(Boolean)
              .join(" · "),
          })
      : null;
  // AGENT PEEK feed: a floating peek of one of this chat's subagents reads the
  // Agent call's `children` out of these turns, so hand them over whenever they
  // (or the set of open peeks) change. Free when no peek is open.
  const peekCount = useAgentPeeks().length;
  useEffect(() => {
    if (state.sessionId && hasAgentPeeks(state.sessionId)) publishPeekTurns(state.sessionId, state.turns, tasksById);
  }, [state.turns, state.sessionId, peekCount, tasksById]);
  // WHICH AGENT THIS CHAT IS ABOUT (docs/COPILOT_BACKEND.md D2/D18): the
  // conversation's own once the wire has said, else the pill's pick, else the
  // catalog's default — `useComposerDefaults` resolves exactly that. Every
  // surface below reads it off the `AgentProvider`; the caps decide which
  // Claude-only controls are drawn at all (§7).
  const agentCatalog = useAgentBackends();
  const chatBackend = defaults.backend;
  const agentCaps = capsOf(chatBackend);
  // THE AGENT IS SWITCHED OFF (D17): the transcript still reads, the box
  // closes with one line and the Preferences link. Only a session that HAS an
  // agent — a fresh chat follows the catalog's default, which is always on —
  // and only once the catalog has answered: before it, every agent but Claude
  // reads as off, and a Copilot chat would flash a shut box.
  const agentOff = agentCatalog.loaded && !!state.backend && !isBackendEnabled(state.backend);
  liveBackend.current = chatBackend;
  // WHAT THE RUN IS ACTUALLY LAUNCHED WITH (`run-controller`'s `curModel` /
  // `curEffort`, read at send time on every `start` and `send`) — and it is ""
  // for as long as the pills have not resolved.
  //
  // "" is not a missing field: `agent._claude_argv` omits `--model`/`--effort`
  // entirely for it, so the CLI runs on its own default and `agent._start`
  // RECORDS what it chose — which is then this chat's record and what the pill
  // shows from its next read on. That is the only behaviour that cannot send a
  // model the reader was never shown: while `pillsReady` is false the pill is a
  // wash, and launching on a constant the record was about to overturn is
  // exactly the bug the wash exists to hide. A field that is unresolved is also
  // a field this chat has NO record for (see `pillsReady`), so nothing the app
  // wrote down is being contradicted.
  // PER FIELD, not `pillsReady`: a task opened with `?model=haiku` has its
  // model settled the instant the record read answers, while its effort may
  // still be waiting on the slow read. Tying both to one flag would send that
  // turn with NO model and let the CLI pick — the task's explicit choice lost
  // on its first send (review, PR #1226).
  liveModel.current = defaults.modelSettled ? defaults.model : "";
  liveEffort.current = defaults.effortSettled ? defaults.effort : "";
  // The ask branch waits on these before its automatic send, so a "Fix with AI"
  // run never launches on the fallback model (T:19233-19248).
  const detected = useRef<{ promise: Promise<void>; done: () => void } | null>(null);
  if (!detected.current) {
    let done = () => {};
    const promise = new Promise<void>((res) => {
      done = res;
    });
    detected.current = { promise, done };
  }
  useEffect(() => {
    if (defaults.ready) detected.current?.done();
  }, [defaults.ready]);

  // ── the app-state pull channel (T:15731-15840) ─────────────────────────────
  useAppStateResponder({
    rows: state.appState,
    watcher: hasPane.current ? watcher : null,
    answerAppState: controller.answerAppState,
    // NO `onNote` HERE, DELIBERATELY (audit A's GAP-B1 adjacency / P3-21 reads
    // this as a missing wire; it is not one at this tip). T:15806's one-line
    // "read app state" row is already written by the controller, inside
    // `answerAppState` itself (`run-controller.ts:1905-1909`), under its own
    // once-per-REQUEST latch — and `answerAppState` is what the line above
    // hands this hook. The responder's `onNote` is a second, equivalent seam
    // for a host that answers app state WITHOUT the controller; passing it here
    // would put two identical ◍ rows in the transcript for one tool call.
    //
    // Both paths are pinned: `run-controller.test.ts` for the live one,
    // `useAppStateResponder.test.tsx` for the seam.
  });

  // The `canvas_screenshot` tool is answered by the canvas PAGE, whichever
  // surface holds the chat (D1471, apps/canvases/canvas-page-shot-responder);
  // a chat only draws the open-canvas ask, as a card (OpenCanvasCard).

  // ── the ask, LATCHED PER MOUNT ─────────────────────────────────────────────
  //
  // THE ASK IS THIS MOUNT'S IDENTITY, NOT A LIVE PROP. The host keys the mount
  // per DELIVERY (`Preview.tsx`'s `claudeMountKey` → `claude:<seq>`, and
  // `Listing.tsx`'s pane key), so a new ask is a NEW MOUNT — which means the
  // prop only ever has to be read once, at boot, and re-reading it later can
  // only go wrong.
  //
  // AND IT DID. The host derives `nativeAsk` at RENDER time from a ref written
  // in a committed effect (`deliveredAsk`), so the prop is non-null for exactly
  // ONE render of the host and `undefined` on the very next one, whatever
  // caused it. With `props.initialAsk` in the boot effect's deps, that flip
  // tore the boot down 32 ms into the ≤1.5 s model/effort detection wait — the
  // cleanup set `cancelled` and re-armed the latch, so the awaited send was
  // skipped, and the re-run read `undefined` and took the "nothing to restore"
  // branch. `entered` stayed true from the first pass, so the user got exactly
  // what QA reported: the chat opens, the composer is live, and the prompt is
  // gone (R4-4). Legacy is immune because its template PULLS the ask at its own
  // boot, where no React prop can vanish underneath it.
  //
  // Sticky and never un-set, so a host re-render inside the wait cannot cancel
  // a send already on its way. Still exactly one send: `bootDispatched` (per
  // boot) and `bootedFor` (per controller) are what enforce that, not the
  // prop's lifetime. And a replay is still impossible — a remount at the SAME
  // key arrives with `initialAsk: undefined` (the host's `deliveredAsk` guard
  // is untouched) and a fresh, empty latch.
  const askRef = useRef(props.initialAsk);
  // SPENT IS SPENT. The re-arm below runs on every render, and the host keeps
  // `initialAsk` on its props until its own one-shot derivation flips it — so a
  // boot that cleared the latch inside its async walk found it re-armed by the
  // very next render, and a controller rebuild (a `file` swapped in place)
  // fired the same "Fix with AI" prompt at the new target
  // (QA, PR #1061). Once the one dispatch has happened, the prop is history.
  const askSpent = useRef(false);
  if (props.initialAsk && !askSpent.current) askRef.current = props.initialAsk;

  // ── home vs chat (T:1277-1282 `#chat.home`) ────────────────────────────────
  // The host's ids count here as well as the store's: they are seeded into the
  // store by the boot effect below (a COMMITTED effect — a `params.set` in a
  // render body is a history write from a render React may discard), and this
  // initializer runs before it.
  const [entered, setEntered] = useState(
    () =>
      !!(
        // A BREAKOUT CARD IS A CHAT FROM ITS FIRST FRAME: it has no landing to
        // show, and a Home row would load another conversation into it.
        props.breakout ||
        props.extraParams ||
        params.get("session_id") ||
        // A CHAT THAT HAS NEVER RUN IS STILL A CHAT (`QUEUED_PARAM`): it has a
        // waiting bubble, a task number and a line to be in, and landing on the
        // home view instead would show none of them.
        params.get(QUEUED_PARAM) ||
        params.get("run") ||
        askRef.current ||
        props.initialSessionId
      ),
  );
  const inChat = entered || !!state.sessionId;

  // ── the ready signal, fired once ───────────────────────────────────────────
  const readySent = useRef(false);
  // STABLE FOREVER, and the prop is read through a ref: `markReady` is a
  // dependency of the boot effect, and the boot is now cancelled on cleanup —
  // so a host that passes an inline `onReady={() => …}` would otherwise cancel
  // and restart the boot on every one of its own renders, which for the ask
  // branch means restarting the 1.5 s detection wait and never sending at all.
  const onReadyRef = useRef(props.onReady);
  onReadyRef.current = props.onReady;
  /**
   * Is the boot's landing branch the one waiting on the ready signal? Written
   * by the boot effect, read by the effect further down: `markReady` is
   * idempotent, so this is only ever about which FACT the signal is waiting
   * for, never about firing it twice.
   *
   * STATE AND NOT A REF, deliberately. A ref would be written in a commit of
   * its own and the waiting effect would only run again if `recent` happened to
   * change afterwards — so a landing whose list had ALREADY answered by the
   * time the boot's async branch got here would never fire at all, and the host
   * would leave the pane covered. Setting state wakes the effect.
   */
  const [landingReady, setLandingReady] = useState(false);
  const markReady = useCallback(() => {
    if (readySent.current) return;
    readySent.current = true;
    onReadyRef.current?.();
  }, []);

  // ── boot (T:19178-19296, inventory 05 §G) ──────────────────────────────────
  //
  // THE LATCH IS PER CONTROLLER, not per mount (Bugbot, PR #1061). It was a
  // bare boolean, and `ChatBody` is not keyed on `file`: switching to another
  // target rebuilds the controller WITHOUT remounting this tree, so the effect
  // re-ran, found the latch set, and the new controller never got its
  // `openSession` / `resumeRun` / ask at all — a live conversation replaced by
  // an empty transcript that boots nothing.
  const bootedFor = useRef<string | null | undefined>(undefined);
  /** The boot's ONE dispatch — the ask, or the restore — the moment it reaches
   *  the controller. What makes the re-arm below safe: a boot cancelled before
   *  it dispatched can be run again, one that dispatched never is. */
  const bootDispatched = useRef(false);
  useEffect(() => {
    // A SWAP IN FLIGHT (a new `file`): this render's controller is the one
    // being let go, and the re-render the swap asked for boots the new one.
    if (sharedRef.current.controller !== controller) return;
    // PER MOUNT AND TARGET, not per controller: Back and opening another
    // session swap the shared chat under this mount and do their own opening,
    // so only a new `file` (or a first boot) boots.
    if (bootedFor.current === file) return;
    bootedFor.current = file;
    // A NEW CONTROLLER IS A NEW BOOT, so the dispatch guard re-arms with it —
    // it exists to keep ONE boot from dispatching twice, not to keep a second
    // target from dispatching at all.
    bootDispatched.current = false;
    // CANCELLED ON THE WAY OUT, and checked after every await. The boot is an
    // async walk over a controller and a piece of React state that both belong
    // to THIS mount: a new `_file`, a StrictMode remount, or a card leaving the wall all dispose the controller
    // under it, and a `sendMessage` / `openSession` / `resumeRun` landing after
    // that is a run started on a corpse — plus a `setEntered` / `markReady` for
    // a tree that is gone. The controller no-ops after `dispose()` as well
    // (run-controller.ts); this is the near end of the same belt.
    let cancelled = false;
    // THE IDS A HOST HANDED OVER, seeded once and here rather than in the render
    // body. On a memory store a render-body write is inert, but on the URL store
    // it is a HISTORY WRITE from a render React is free to discard (StrictMode, a
    // concurrent interruption, a Suspense retry) — and the `seeded` ref that
    // guarded it made the write unrepeatable when that happened. A committed
    // effect is where a write to the outside world belongs, and this one already
    // reads both keys. Seeded ONLY where the store has nothing, so any later
    // write — including the store's own URL — wins. (A memory store is also
    // seeded at construction by `ChatMount`; this is what makes a direct
    // `ClaudeChat` caller boot the same way.)
    const seed: Record<string, string | null> = {};
    if (props.initialSessionId && !params.get("session_id")) {
      seed.session_id = props.initialSessionId;
    }
    // Bare `set`: at boot no gesture has happened, so the store takes the
    // coalesced replace path for it anyway (params/store.ts `sawGesture`) —
    // which is right, since this describes the state the page loaded IN.
    if (Object.keys(seed).length) params.set(seed);
    const sessionId = params.get("session_id") || "";
    const runId = params.get("run") || "";
    // The LATCH, not the prop — see `askRef`. This is what survives the host's
    // one-shot `nativeAsk` flipping to null inside the detection wait below.
    const ask = askRef.current;
    void (async () => {
      if (ask) {
        // A genuinely NEW conversation, and that has to be MADE true rather than
        // assumed: the shell's address bar is not guaranteed clean (closing the
        // sidebar never clears it) and `sendMessage` reads `session_id` again at
        // send time, so a leftover id would append this ask to a DIFFERENT
        // conversation while this mount showed an empty transcript. Disowned
        // with `history: "replace"` — a stale identifier is not a place anyone
        // navigated to, so disowning it must not buy a Back entry (T:19216).
        // `history: "replace"` spelled out, not inherited: a stale identifier is
        // not a place anyone navigated to, so disowning it must buy no entry.
        // …AND THE AGENT THE ASK NAMED, when it named one ("Fix with Claude",
        // D17): the pill's param for this new chat, and the send-time read
        // straight away, since the send below may go before a render.
        const askAgent = takenAskBackend(ask);
        params.set(
          { session_id: null, run: null, ...(askAgent ? { backend: askAgent } : {}) },
          { history: "replace" },
        );
        if (askAgent) liveBackend.current = askAgent;
        setEntered(true);
        await Promise.race([detected.current!.promise, sleep(ASK_DETECTION_TIMEOUT_MS)]);
        // THE ASK IS SPENT ONCE. The host took its pending ask and cleared it
        // before this mount existed, so a second dispatch is a second "Fix with
        // AI" run on the same prompt — which is what an unmount inside the
        // bounded wait above used to buy (the re-armed boot would find
        // `initialAsk` still on the props).
        if (cancelled || bootDispatched.current) return;
        bootDispatched.current = true;
        // SPENT ON THE LATCH, NOT ON THE BOOT. `bootDispatched` deliberately
        // re-arms with a new controller (`bootedFor` above), and the controller
        // memo's deps include `file` — so a host that swaps `file` in place
        // rebuilds the controller WITHOUT remounting this tree, and a sticky `askRef` would take this
        // `if (ask)` branch a second time: `session_id`/`run` cleared (disowning
        // the conversation on screen) and the same "Fix with AI" prompt fired at
        // a DIFFERENT file. Cleared here, the moment the one dispatch is
        // committed, so a rebuilt controller has nothing to spend and falls
        // through to the restore branch — which is all a rebuild ever needed
        // (QA, PR #1061). The `entered` initializer reads `askRef` too, but only
        // once, before this effect ever runs.
        askRef.current = undefined;
        askSpent.current = true;
        // The composer went live the moment we entered chat, so the user can
        // have sent their own message inside that bounded wait. `sendMessage`
        // opens with `if (sending) return`, which here would drop the ask on the
        // floor with nowhere to read it back from — the host's pending ask was
        // taken and cleared before this ran. A follow-up is the existing answer
        // to "something wants to send while a turn is live" (T:19250-19266).
        if (controller.getState().status === "idle") await sender.sendMessage(ask);
        else await sender.sendFollowUp(ask, { orStart: true });
        if (cancelled) return;
        markReady();
      } else if (sessionId || runId) {
        // A bare `run` (the frame died before the first poll saw a session id)
        // still means an in-flight conversation — enter chat and re-attach.
        if (bootDispatched.current) return;
        bootDispatched.current = true;
        setEntered(true);
        // A SECOND MOUNT ON A CHAT ALREADY OPEN (the pane opened on the task
        // the popover shows): the shared controller has this conversation on
        // screen, or is loading it — loading it again would blank every other
        // window's transcript for a round trip. Loading counts as open: the
        // first mount's restore is in flight and paints every window.
        // A restore that failed is not open (`sessionShown`): it is retried.
        const alreadyOpen = sessionShown(controller, sessionId, runId);
        if (sessionId && !alreadyOpen) {
          resetCardPolicy(cardPolicy);
          // RACED, because `markReady` is below it and the host keeps this pane
          // covered until it fires. `openSession` awaits a history round trip,
          // and a request the server accepts and never answers (a wedged worker,
          // a machine asleep mid-flight) never rejects either — so the cover
          // stayed on for the life of the page. After the same 8 s every other
          // gate waits we stop waiting and uncover: the restore is still running
          // and still paints when it lands, and what the reader gets meanwhile is
          // the chat's own empty log — which is exactly what a restore that FAILS
          // already leaves (run-controller.openSession swallows the error by
          // design, T:18057-18059). Never a blank box.
          await Promise.race([
            // The host's seed (`ChatMount backend`, a task row's) or the
            // row's, so the agent is named before the history lands.
            controller.openSession(sessionId, {
              backend: params.get("backend") || sessionSeed(sessionId)?.backend || "",
            }),
            deadline(GATE_FALLBACK_MS),
          ]);
          if (cancelled) return;
        }
        // A bare `run` has nothing to restore, and a restored session is on
        // screen by now: either way this is the moment the host may uncover us.
        markReady();
        // …and a run the shared loop is already streaming (or has shown) is
        // not re-attached: it is on screen in every window already.
        const live = controller.hasActiveRun();
        const shown = !!runId && controller.hasShownRun(runId);
        // A `?run=` THE SHARED CHAT HAS ALREADY FINISHED (this window's URL is
        // older than the chat): spent, so it is taken off this mount — left on,
        // it would read as a live run and keep the standing watch away.
        if ((live || shown) && runId && runId !== controller.getState().runId) {
          params.set({ run: null }, { history: "replace" });
        }
        // AND A RUN BESIDE A SESSION MUST BE THAT SESSION'S (`ownSession`):
        // a `run=` another conversation left on this page is written off,
        // not adopted over the transcript just restored.
        if (live) {
          /* the shared loop is streaming it */
        } else if (runId && !shown) await controller.resumeRun(runId, sessionId ? { ownSession: sessionId } : {});
        else if (sessionId && (!props.breakout || props.breakoutSession)) {
          // NO `run` ON THE URL and a session that may well be busy: ask the
          // session itself. `openSession` above already started this watch, so
          // this covers the one path that skips it — a boot handed a
          // `session_id` whose history load was refused or gated. Not awaited:
          // the watch is up to ~3 s and the host has already been told we are
          // ready (T:17506, feedback #25).
          void controller.adoptLiveRun(sessionId);
        }
      } else {
        // NOTHING TO RESTORE, BUT SOMETHING TO WAIT FOR (T:19282-19291, P4-14).
        //
        // T fires `markChatReady()` AFTER `await loadRecent()`, and the host
        // uncovers the pane on that signal — so firing it on this render shows
        // a landing whose one list is still a skeleton, which is the state the
        // read is about to replace. The wait is owned by the effect below,
        // which fires it on the first non-null `recent`; nothing is done here.
        setLandingReady(true);
      }
    })();
    return () => {
      cancelled = true;
      // RE-ARMED, but only from the window where nothing was dispatched. A
      // StrictMode remount runs cleanup between the two effect passes and the
      // guard above would otherwise make the second pass a no-op — the boot
      // would be cancelled and never redone, and a "Fix with AI" mount would sit
      // there with the prompt unsent. Once the boot HAS reached the controller
      // the latch stays: whatever it started is the one thing this mount does.
      if (!bootDispatched.current) bootedFor.current = undefined;
    };
    // `props.initialAsk` IS DELIBERATELY NOT A DEP. The ask is read through
    // `askRef`, which is stable for the mount, and a new ask is a new mount by
    // the host's key — so listing the prop bought nothing and cost the boot a
    // teardown whenever the host's one-shot derivation flipped it back to
    // `undefined` mid-wait (R4-4, `askRef`'s note). A real UNMOUNT still
    // cancels: `cancelled` is set by the same cleanup either way.
  }, [controller, sender, file, params, markReady, cardPolicy]);

  // ── the typewriter (T:15063-15142, drained at T:16336) ─────────────────────
  //
  // The cadence lives in `protocol/typer.ts`; this is the paint side, and it
  // covers BOTH shapes of live bubble:
  //
  //   * a turn with no segments — the legacy flat body;
  //   * a turn whose last segment is prose — the growing tail, which moves
  //     along the turn as tool calls and more prose arrive (T:15668-15676).
  //
  // `streamingTailOf` makes that one decision (protocol/segments.ts) and returns
  // the attachment as a value, because React cannot hand a component the element
  // `T`'s `retarget` takes. Its `key` — `<turnKey>#<index>` — is precisely what
  // has to trigger a `retarget`: a new turn, or the tail moving. Growing text
  // alone is an `update`. A tail of `null` PARKS the typer, which draws nothing,
  // not even its cursor (T:15057-15062).
  const last = state.turns.length ? state.turns[state.turns.length - 1] : null;
  const liveTail = streamingTailOf(last);
  /** The streaming TURN, which outlives the tail moving inside it. */
  const liveTurnKey = last && last.role === "assistant" && last.streaming ? last.key : null;
  const typerKey = liveTail ? liveTail.key : null;
  const liveText = liveTail ? liveTail.text : "";
  const [typed, setTyped] = useState<{ key: string | null; text: string; cursor: boolean }>({
    key: null,
    text: "",
    cursor: false,
  });
  // A HIDDEN TAB GETS TIMERS, NOT FRAMES — both when the frame is scheduled and
  // when the tab hides with frames already in flight (ui/frameClock.ts has the
  // whole argument; the short version is that a swallowed frame leaves
  // `finish()` pending, latches `draining`, and stops every later turn being
  // typed at all).
  const [clock] = useState(() => createFrameClock());
  const [typer] = useState<Typer>(() =>
    createTyper({
      onFrame: (frame) => setTyped({ key: frame.key, text: frame.text, cursor: frame.cursor }),
      now: () => Date.now(),
      schedule: (cb) => clock.schedule(cb),
      cancel: (handle) => clock.cancel(handle),
    }),
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    // Only ever on the way OUT: coming back visible needs nothing, because the
    // rescued timers are still running and rAF resumes for the next frame.
    const onVisibility = () => {
      if (document.hidden) clock.rescueHidden();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [clock]);
  // The typer outlives no mount: a pending frame calling `setTyped` after
  // unmount is a React warning and a leaked loop per unmounted card.
  useEffect(() => () => typer.abort(), [typer]);

  // THE ORDER AT T:16336: drain the trailing prose, THEN one highlight/copy pass
  // over the whole finished transcript — the text segments and every `<pre>` a
  // tool chip added. The other way round highlights a reply still a frame behind.
  //
  // The drain is a STATE the typer is in, not a fire-and-forget: while it lasts
  // the typer stays pointed at the turn that just ended, so `retarget` below has
  // to stand down. The ref is what the effects read (they run in one flush,
  // before any re-render); the state is what the render reads.
  const draining = useRef<string | null>(null);
  const [drainingKey, setDrainingKey] = useState<string | null>(null);
  // Read through a ref, not a dependency: the turns array is replaced on every
  // 400 ms poll, and re-running this would re-drain a typer that has already
  // resolved and re-highlight the whole transcript with it.
  const turnsRef = useRef(state.turns);
  turnsRef.current = state.turns;
  const lastTurnKey = useRef<string | null>(null);
  useEffect(() => {
    const previous = lastTurnKey.current;
    lastTurnKey.current = liveTurnKey;
    if (!previous || previous === liveTurnKey) return;
    const finished = turnsRef.current.find((t) => t.key === previous);
    draining.current = previous;
    setDrainingKey(previous);
    // `finishedTailText` is T's `tailText || ""` for a segment turn and its flat
    // text for a legacy one — the authoritative final string, which is also what
    // makes the typer's own clamp fire when the poll shortened it (T:15075).
    void typer.finish(finishedTailText(finished)).then(() => {
      // ONE pass over the whole finished transcript, which is T's ordering
      // (T:16336) and not the same walk `MarkdownView` does per view: this is
      // the pass that catches the `<pre>`s a TOOL CHIP added, which never went
      // through the markdown funnel. Idempotent either way — `enhanceCodeBlocks`
      // skips anything already carrying `.hljs` / `.copybtn`.
      const log = rootRef.current?.querySelector(".chat-log");
      if (log) enhanceCodeBlocks(log);
      draining.current = null;
      setDrainingKey(null);
    });
  }, [liveTurnKey]);

  useEffect(() => {
    if (draining.current) return; // the typer is finishing the turn that ended
    typer.retarget(typerKey);
  }, [typer, typerKey, drainingKey]);
  useEffect(() => {
    if (draining.current || !typerKey) return;
    typer.update(liveText);
  }, [typer, typerKey, liveText, drainingKey]);

  /** What the transcript draws for the streaming row: the typer's slice and its
   *  caret, placed by the key the frame was drawn for. */
  const tail = useMemo<TranscriptTail | null>(() => {
    if (!typed.key) return null;
    const { turnKey, index } = parseTailKey(typed.key);
    // A frame from the turn the typer has already moved off is not this turn's.
    if (drainingKey ? turnKey !== drainingKey : typed.key !== typerKey) return null;
    return { turnKey, index, text: typed.text, cursor: typed.cursor };
  }, [typed, typerKey, drainingKey]);

  // ── Escape (T:15947-15978, inventory 04 §F) ────────────────────────────────
  //
  // ESCAPE HAS NO CLAIM ON A RUN, and used to have the last one. Its claimants —
  // the erase dialog, the kebab, a card's Other field, and (PR2/PR3) the shot
  // viewer and the annotation composer — are all UI-owned and stop the event
  // themselves, which is the right precedence: Escape closes the innermost thing
  // open. What is left over reaches the HOST, which is how TaskPeek closes.
  //
  // BOUND ON `document`, BUBBLE PHASE, EXACTLY AS T DOES (T:15956). React 18
  // delegates its synthetic keydown at the ROOT CONTAINER — an ancestor of
  // `.chat-root` — so a listener on the chat root runs BEFORE any React
  // handler inside it: the Other textarea's `preventDefault` +
  // `stopPropagation` (QuestionCard `fieldKeys`) had not run yet, and Esc in a
  // question card inside TaskPeek closed the whole modal and threw the typed
  // answer away. On `document` the delegated handler has already run and
  // stopped the event, which is the precedence T has.
  const onEscape = props.onEscape;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented) return;
      // TWO KEYS ON ONE LISTENER, and they share everything but the last step:
      // the viewer's claim, and the "is this chat's keystroke" test below.
      // ⌘↩ is ✓ Done (`isDoneChord`), which is the round's other way out — the
      // one that SENDS, where Escape is the one that keeps the notes.
      const done = isDoneChord(ev);
      if (ev.key !== "Escape" && !done) return;
      // 1. THE SHOT VIEWER CLAIMS IT FIRST (T:15959), and it is a portalled
      //    dialog that closes itself — so this listener stands down entirely
      //    rather than claiming on its behalf: neither the annotation mode nor
      //    the host may act on a press the viewer is already answering.
      if (viewingRef.current) return;
      const root = rootRef.current;
      const target = ev.target as Node | null;
      // Only this chat's keystrokes: `document` is shared with the shell. A
      // press with nothing focused (body, the root element) is this chat's too —
      // it is how Esc reaches an armed mode whose pointer is over the app.
      const loose =
        !target || target === document.body || target === document.documentElement;
      if (!loose && !(root && root.contains(target))) return;
      // 2/3. the annotation composer, then the mode itself. `onEscape`
      //      preventDefaults exactly when it claimed, which is what makes the
      //      host's own hop below the LEFTOVER case rather than a second
      //      claimant (T:15968-15976, `escapeAction`).
      // ⌘↩ STOPS HERE. Its only claimant is the armed round (the hook refuses
      // when there is none, leaving the press untouched), so there is no
      // leftover case to hand the host: `onEscape`'s fallthrough below is
      // Escape's alone.
      if (done) {
        annRef.current?.onDoneChord(ev);
        return;
      }
      annRef.current?.onEscape(ev);
      if (ev.defaultPrevented) return;
      if (pickingRef.current) {
        setPicking(false);
        ev.preventDefault();
        return;
      }
      // 4. nothing of the chat's own was open, so the press reaches the host —
      //    which is how TaskPeek closes. Never a stop: Escape has no claim on a
      //    run (T:15947-15978).
      if (!onEscape || loose) return;
      onEscape();
      // Claimed, so the host chassis's own Esc does not close the same thing a
      // second time.
      ev.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onEscape]);

  // ── the narrow hard block (T:14652-14663) ──────────────────────────────────
  //
  // An open card is a HARD BLOCK: the run cannot continue without the user. The
  // transcript scrolls to it unconditionally; below the breakpoint the chat
  // column may not be the view on screen at all, so the VIEW moves too.
  // KEYED ON THE IDS, not the count — one card resolving while another opens in
  // the same poll leaves the count unchanged and used to leave the new hard
  // block in a column that is not on screen (PR #447). And never for a
  // NO-PANE target: there is no second view to be in, so T makes no write at
  // all (T:14661) and a bookmarked `paneview=preview` must not be rewritten.
  const openCards = openCardIds(state.permissions);
  // A card is open: the composer stays (D1583) and its placeholder says what a
  // line typed there does to the card; the waiting bar above it is only a jump,
  // shown while the card is outside the transcript's scrollport.
  const waitKind = waitingKind(state.permissions);
  // A CARD THAT LANDS MID-SENTENCE IS HELD FROM THE BOX (T3's typing guard):
  // the line being written was not written about it.
  const typingGuard = useComposerTypingGuard(
    `${file}:${state.sessionId ?? ""}`,
    composerCards(state.permissions).map((r) => r.id),
  );
  const guardHeld = useRef(typingGuard.held);
  guardHeld.current = typingGuard.held;
  // A QUESTION OWNS THE BOX (D1583, T3 Code): the composer edits the active
  // question's own answer — the card's "Other", in the shared draft — and its
  // Enter is the card's primary action. The chat's draft is kept behind it.
  const boxQuestion = inChat ? composerQuestion(state.permissions, typingGuard.held) : null;
  const boxQuestionId = boxQuestion?.id ?? "";
  const boxQuestionN = boxQuestion ? questionModel(boxQuestion.input).questions.length : 0;
  const [boxDraft, updateBoxDraft] = useQuestionDraft(boxQuestionId, boxQuestionN);
  const boxBusy = useQuestionBusy(boxQuestionId);
  const cardPlaceholder = inChat
    ? composerCardPlaceholder(state.permissions, typingGuard.held)
    : null;
  // While a secret card is open nothing the box holds is saved as the chat's
  // draft: a password typed there by mistake must not reach the server.
  const holdsSecretCard = inChat && !!composerSecret(state.permissions);
  const boxAnswer = useMemo<ComposerAnswer | null>(
    () =>
      boxQuestionId
        ? {
            text: answerTextOf(boxDraft, boxDraft.active),
            placeholder: cardPlaceholder ?? "",
            disabled: boxBusy,
            onText: (value: string) => updateBoxDraft((d) => withAnswerText(d, d.active, value)),
            onAdvance: () => void advanceQuestion(boxQuestionId),
          }
        : null,
    [boxQuestionId, boxDraft, cardPlaceholder, boxBusy, updateBoxDraft],
  );
  const [openCardVisible, setOpenCardVisible] = useState(true);
  const jumpToCard = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (openCards && !pane.noPane && narrowView.narrow && narrowView.view === "preview") {
      params.set({ paneview: "chat" });
    }
  }, [openCards, pane.noPane, narrowView.narrow, narrowView.view, params]);

  // Subscribed, not read once: the picker writes `leftmode` and the anchor is
  // spent by clearing `msg`, and both have to re-render this tree when they do.
  const leftMode = useChatParam(params, "leftmode");
  const msgAnchor = useChatParam(params, "msg") ?? null;

  // ── the composer, the topbar and the landing ───────────────────────────────
  const [sent, setSent] = useState<UserTurn | null>(null);
  // The door to it is hung only for a developer who asked (`ui/debug-sent`).
  const debugSent = useMemo(() => debugSentEnabled(), []);
  // The landing's list only: a chat on screen has no lists, and the long-poll
  // behind it should not run for one that is not showing them (T:18339).
  /**
   * T's `leftLive` (T:13066-13071, P4-21). Set by the gesture that LEAVES a
   * chat, read by the landing's list subscription: the two extra `sessions`
   * looks after landing exist to cover the CLI's first transcript write, and
   * only a chat abandoned mid-turn has such a write to race. A cold landing
   * boot was spending them for nothing.
   *
   * State and not a ref, because the value has to reach the subscription's
   * render — and it is written in the same gesture that flips `inChat`, so it
   * is there on the paint the landing arrives on.
   *
   * Declared HERE, ahead of the list it feeds; `onBack` (which writes it) is
   * declared with the other gestures further down.
   */
  const [leftLive, setLeftLive] = useState(false);
  /**
   * THE PANEL HOME'S TWO SECTIONS (D1682; Akshil, 2026-12-14: "we show file
   * associated first with a limit, and see more... and below it we show it of
   * that folder … except the chats included in section above"). On the right
   * panel, a home whose target IS the active tab's (`PanelHomeContext`, the
   * workspace host's) lists the rail's two sections: the open file's chats,
   * then its folder's; the selected node's, then the canvas's
   * (claude-rail-lib `homeSplit`). Every home lists the projects below its
   * folder after that (D1819), so the list reads that whole folder's rows
   * (`also`); `recent` stays this target's own — the held draft, the landing
   * reads and the ready gate below are about the target, not the folder.
   */
  const panelHome = useContext(PanelHomeContext);
  // The host's row above the composer (the panel's live listening view, D1786).
  const composerTop = useContext(ComposerTop);
  const splitPlace = panelHome && file && panelHome.home === file ? JSON.stringify(panelHome.place) : null;
  const homeCut = useMemo(() => (splitPlace ? homeSplit(JSON.parse(splitPlace)) : null), [splitPlace]);
  const recentWide = useRecentTasks(
    !inChat,
    file,
    undefined,
    leftLive,
    homeCut?.wide ?? file,
  );
  const recent = useMemo(
    () => recentWide?.filter((t) => taskInPane(t, file)) ?? null,
    [recentWide, file],
  );
  /**
   * THE DRAFT THE LANDING COMPOSER HOLDS (Akshil, 2026-09-17).
   *
   * On landing, the folder's NEWEST Upcoming draft (by its own clock) goes into
   * the box and out of the list; with none, a fresh key is held so whatever is
   * typed has a record to be saved under on blur. Pressing another draft row
   * swaps: the box's current draft is saved (its row comes back) and the pressed
   * one is held. Leaving the landing forgets the choice, so coming Back picks
   * again from what is there then — a Send leaves the box empty (the sent draft
   * is deleted), and the next landing starts from the list, not from memory.
   */
  const freshHeld = () => ({ key: taskDraftKey(newTaskDraftId()), form: null as TaskDraftForm | null });
  /** The pills the reader moved in this landing's composer — a handed draft's
   *  settings never land over them. Reset with each new landing. */
  const pickedHere = useRef(new Set<"model" | "effort" | "permission" | "backend">());
  // A KEY FROM THE FIRST RENDER (Bugbot 4039383069): words typed while the
  // listing is still loading have a record to be saved under, and are never
  // attached to somebody else's row — the newest draft is taken only onto a
  // box that is still empty when the listing lands.
  const [held, setHeld] = useState<{ key: string; form: TaskDraftForm | null } | null>(
    () => (inChat ? null : freshHeld()),
  );
  const pickedHeld = useRef(false);
  // A NEW FOLDER IS A NEW LANDING (Bugbot 4040029407). This component survives
  // the Explorer switching targets, so the held key has to be let go by hand:
  // the composer saves the old folder's draft on its way out (key change) and
  // the next listing picks this folder's newest.
  const heldFile = useRef(file);
  /** A folder switch is in progress: the box still shows the OLD folder's
   *  draft for a render, so its words are not "typed" (Bugbot 4040204492). */
  const switching = useRef<string | null>(null);
  const switchSeenFresh = useRef(false);
  useEffect(() => {
    if (heldFile.current === file) return;
    heldFile.current = file;
    pickedHere.current = new Set();
    if (inChat) return;
    pickedHeld.current = false;
    const fresh = freshHeld();
    switching.current = fresh.key;
    switchSeenFresh.current = false; // a new switch starts with a first look (Bugbot 4040391987)
    setHeld(fresh);
  }, [file, inChat]);
  useEffect(() => {
    if (inChat) {
      setHeld(null);
      pickedHeld.current = false;
      pickedHere.current = new Set();
      return;
    }
    if (!held) {
      setHeld(freshHeld());
      return;
    }
    if (pickedHeld.current || recent === null) return;
    // AFTER A FOLDER SWITCH THE PICK WAITS FOR THE FRESH KEY (Bugbot
    // 4040204492): in the commit that changed `file`, `held` is still the old
    // folder's and the box still holds its words. Latching here would read
    // those words as typed and skip the new folder's newest for good.
    const here = (t: Task): boolean =>
      !file || t.target === file || (t.target ?? "").startsWith(file + "/") || t.project === file;
    if (switching.current) {
      if (held.key !== switching.current) return; // the old key — the fresh one lands next render
      // THE FIRST LOOK AT THE FRESH KEY trusts the composer's reset over the
      // DOM (the box may still paint the old folder's words this render); EVERY
      // LATER LOOK asks the box, because by then anything in it was typed here
      // (Bugbot 4040301152). A folder with no rows yet keeps asking until one
      // arrives or the reader types.
      const first = !switchSeenFresh.current;
      switchSeenFresh.current = true;
      if (!first) {
        const typed = !!boxRef.current?.value.trim() || attach.items.length > 0;
        if (typed) {
          switching.current = null;
          switchSeenFresh.current = false;
          pickedHeld.current = true;
          return;
        }
      }
      // …and the LISTING has to be this folder's too: the previous folder's rows
      // can still be on hand for a beat. No row of this folder yet = ask again.
      if (!recent.some(here)) return;
      switching.current = null;
      switchSeenFresh.current = false;
      pickedHeld.current = true;
    } else {
      pickedHeld.current = true;
      const typed = !!boxRef.current?.value.trim() || attach.items.length > 0;
      if (typed) return;
    }
    // ONLY THIS FOLDER'S DRAFTS (`here`): a draft aimed elsewhere must not land
    // in this box.
    const newest = recent
      .filter((t) => isDraftTask(t) && t.draft_kind === "task" && !!t.draft_id && here(t))
      .sort((a, b) => draftUpdatedAt(b) - draftUpdatedAt(a))[0];
    if (newest && newest.draft_id) {
      setHeld({ key: taskDraftKey(newest.draft_id), form: (newest.form ?? null) as TaskDraftForm | null });
    }
  }, [inChat, held, recent, boxRef, attach.items.length, file]);
  // THE RAIL CARD'S OPEN (platform/lib/held-draft-handoff): the card's draft
  // goes into this box the way a press on its row would (`onFillDraft`), even
  // on a landing that has already picked. Declared after the pick above, so on
  // a folder switch in the same commit the handed draft is the last word.
  // The handed take is remembered (`handed`): only a draft that came this way
  // brings its run settings and its time — never one the landing picked itself.
  const handedSeq = useRef(0);
  const [handed, setHanded] = useState<{ key: string; version?: number; seq: number } | null>(null);
  useEffect(() => {
    if (inChat) return;
    const take = () => {
      const h = takeHeldDraft(file);
      if (!h) return;
      switching.current = null;
      switchSeenFresh.current = false;
      pickedHeld.current = true;
      handedSeq.current += 1;
      setHanded({ key: h.key, ...(h.version !== undefined ? { version: h.version } : {}), seq: handedSeq.current });
      // The version rides the form, so the composer's first save names it
      // (`If-Match`) and an older row is not adopted over it.
      setHeld({
        key: h.key,
        form: h.form ? { ...h.form, ...(h.version !== undefined ? { version: h.version } : {}) } : null,
      });
    };
    take();
    return subscribeHeldDraft(take);
  }, [inChat, file]);
  // THE BOX MOVED OFF THE HANDED DRAFT (sent, scheduled, swapped, left): the
  // request is spent, so another landing on this folder cannot take it again.
  useEffect(() => {
    if (!handed || held?.key === handed.key) return;
    spendHeldDraft(handed.key);
    setHanded(null);
  }, [held, handed]);
  /** The held row as the feed keeps it — the composer adopts a newer version. */
  const heldRow = useMemo(
    () => (held && recent ? recent.find((t) => t.key === held.key) ?? null : null),
    [held, recent],
  );
  // THE SNAPSHOT TAKEN AT THE PRESS IS SPENT ONCE THE FEED HAS SHOWN THE ROW
  // (bug report, 2026-09-17: an emptied draft came back into the box). The
  // row is the record's current state; when it goes — the reader emptied the
  // box and blurred — falling back to the older snapshot re-seeded the words
  // that had just been deleted. Past that point there is no form to seed from.
  const heldRowSeen = useRef<string | null>(null);
  const handedHere = !!handed && !!held && held.key === handed.key;
  // THE HANDED FORM OUTRANKS A LISTING THAT HAS NOT CAUGHT UP (Bugbot, PR
  // #2516): the card's write is newer than a row listed before it landed, so
  // the row wins only once it is at least the version the card wrote. With no
  // version to compare, the handed form stands for that key.
  const rowVersion = (heldRow?.form as { version?: number } | undefined)?.version;
  const rowBehind = handedHere && !!held?.form && !!heldRow?.form
    && !(typeof handed?.version === "number" && typeof rowVersion === "number" && rowVersion >= handed.version);
  if (heldRow && held && !rowBehind) heldRowSeen.current = held.key;
  const heldForm = ((rowBehind ? held?.form : heldRow?.form)
    ?? (held && heldRowSeen.current !== held.key ? held.form : null)
    ?? null) as (TaskDraftForm & { version?: number }) | null;
  // A HANDED TASK DRAFT BRINGS ITS RUN SETTINGS (Akshil, 2026-11-29): Open from
  // the rail's New task card lands its draft here, and Sonnet / Plan picked on
  // the card must be what this composer's pills say — and what its Send (or its
  // scheduled Send; the When pill seeds itself the same way, in the composer)
  // runs with. ONLY a draft handed over by that Open, once per handoff: a draft
  // the landing picked itself (first listing, a row press) brings its words
  // alone, or opening any folder could flip Mode to the card's "auto". Only
  // what the form states, and never over a pill the reader has already moved
  // in this composer (`pickedHere`). On the landing these are this new chat's
  // own local picks (`useComposerDefaults`), never the global pair.
  const heldSettingsFor = useRef<object | null>(null);
  /** The key of the last draft handed in whose settings were laid down. */
  const heldSettingsKey = useRef<string | null>(null);
  useEffect(() => {
    if (inChat) heldSettingsKey.current = null;
  }, [inChat]);
  useEffect(() => {
    if (inChat || !handed || !handedHere || !heldForm || heldSettingsFor.current === handed) return;
    heldSettingsFor.current = handed;
    // A SWAP TO ANOTHER HANDED DRAFT (Bugbot on #2992: the rail's draft rings
    // hand one draft after another into the same landing): the box's earlier
    // draft took its settings and the reader's picks with it, so this one
    // starts from the landing's own — what it leaves unset is not the last
    // draft's choice.
    const swapped = heldSettingsKey.current !== null && heldSettingsKey.current !== handed.key;
    heldSettingsKey.current = handed.key;
    if (swapped) {
      pickedHere.current = new Set();
      if (!heldForm.backend && !defaults.backendFixed && params.get("backend")) {
        params.set({ backend: null }, { history: "replace" });
      }
      if (!heldForm.model) defaults.setModel("");
      if (!heldForm.effort) defaults.setEffort("");
      if (!heldForm.permission && params.get("permission")) {
        params.set({ permission: null }, { history: "replace" });
      }
    }
    const mine = pickedHere.current;
    const wantBackend = !!heldForm.backend && heldForm.backend !== defaults.backend;
    if (wantBackend && !mine.has("backend") && !defaults.backendFixed) {
      defaults.setBackend(heldForm.backend!);
    }
    // The card's model and effort are its agent's: not laid over an agent the
    // reader picked here instead.
    const agentKept = wantBackend && (mine.has("backend") || defaults.backendFixed);
    if (heldForm.model && !mine.has("model") && !agentKept) defaults.setModel(heldForm.model);
    if (heldForm.effort && !mine.has("effort") && !agentKept) defaults.setEffort(heldForm.effort);
    // Replace, not push: a seed is not a step the Back button should walk.
    // The landing has no session, so there is no record to write either.
    if (heldForm.permission && !mine.has("permission")) {
      params.set({ permission: heldForm.permission }, { history: "replace" });
    }
  }, [inChat, handed, handedHere, heldForm, defaults, params]);
  const onHeldGone = useCallback(() => {
    setHeld({ key: taskDraftKey(newTaskDraftId()), form: null });
  }, []);
  const heldRef = useRef(held);
  heldRef.current = held;
  // …AND THE CHATS IN THIS FOLDER THAT HAVE NOT RUN YET are in the same list
  // for free: `/api/tasks` lists a chat whose first message queued as a row
  // keyed `pending:<leader id>` (the project queue), in this folder, and the
  // Recent list is that listing filtered to the pane. A waiting chat is not a
  // different kind of thing from one that ran — it is the same conversation
  // earlier — and `Lists.pressFor` opens it by its entry (`chatUrl`'s `queued`).
  /** ONE TRIP'S WORTH. T's `leftLive` is a local in its Back handler, so it is
   *  spent by the landing it was set for; here it has to be cleared by hand, or
   *  every later cold landing of this page's life would go on paying for the
   *  two write-covering reads. Cleared on the way INTO a chat, which is after
   *  the landing that used it and before the next Back that may set it again. */
  useEffect(() => {
    if (inChat) setLeftLive(false);
  }, [inChat]);
  /**
   * THE LANDING IS READY WHEN ITS LIST HAS ANSWERED (T:19282-19291, P4-14).
   *
   * `markReady` is what the host uncovers the pane on, and T fires it after
   * `await loadRecent()` for exactly that reason. Idempotent, so a boot that
   * already fired it on another branch pays nothing here.
   *
   * AND NEVER WAITS FOR A LIST THAT WILL NOT COME: a reader who enters a chat
   * before the first read lands — a recent row clicked on the skeleton, or a
   * deep link resolving late. `useRecentTasks` is handed `active: false` while
   * in a chat, so `recent` would sit at `null` for ever and the pane would stay
   * covered for the life of the page. Entering a chat is itself a reason to
   * uncover it.
   *
   * AND NEVER FOR EVER (2026-09-15), which is the third road. `recent` stays
   * `null` while the listing is in flight, and a listing that never answers — a
   * wedged worker, a request the browser is still holding — left the cover on
   * for the life of the page with nothing to take it off. `recentLate` is the
   * same 8 s backstop every other gate in the app waits (`platform/lib/clock`),
   * after which a landing wearing its list's skeleton is a better thing to show
   * than a covered box.
   */
  const recentLate = useFallbackAfter(GATE_FALLBACK_MS, landingReady && recent === null);
  useEffect(() => {
    if (!landingReady) return;
    if (recent !== null || recentLate || inChat) markReady();
  }, [landingReady, recent, recentLate, inChat, markReady]);

  /**
   * WHAT THE TRAY PUTS ON THE WIRE, on both send roads: the `<pane-shot>` block,
   * the Read rules for the directories real-path attachments live in — granted
   * for the SESSION, not the turn (T:16657-16668) — and the receipts the turn
   * will wear. The tray is emptied by the same call that reads it, so a second
   * Enter cannot send the same pictures twice (T:16532).
   */
  const takeAttachments = useCallback(
    (lead: readonly Attachment[] = []): { opts: SendOptions; items: Attachment[] } => {
      const out = attach.take(lead);
      if (!out.receipts.length) return { opts: {}, items: [] };
      return {
        opts: { blocks: out.blocks, readDirs: out.readDirs, attachments: out.receipts },
        items: out.items,
      };
    },
    [attach],
  );

  /**
   * THE ANNOTATION HALF OF A SEND, in T's order (T:16503-16560):
   *
   *   1. the badge LETTERS, stamped onto the notes — the letter burned into the
   *      picture and the `label` on the wire have to be the same string, and an
   *      index can shift between now and any later read;
   *   2. ONE picture of the whole pane with every letter burned in at its spot,
   *      plus a close-up of each note's target cut from that same bitmap,
   *      bounded and swallowing, because no screenshot is worth losing the
   *      user's message over;
   *   3. the picture folded back into the notes — which of them got a badge, and
   *      the sentence naming why each of the rest did not.
   *
   * Steps 1 and 3 are `overviewForSend`'s; the UPLOAD is this file's, because
   * the tray, the receipts and the failed-send road all live here.
   */
  const takeAnnotations = useCallback(async (): Promise<{
    block: string | null;
    notes: Annotation[];
    pictures: Attachment[];
  }> => {
    const a = annRef.current;
    if (!a) return { block: null, notes: [], pictures: [] };
    const { notes, overview, page, others } = await a.overviewForSend();
    if (!notes.length) return { block: null, notes: [], pictures: [] };
    const pictures: Attachment[] = [];
    // A PICTURE OF A PAGE BESIDE THE CHAT SAYS WHICH PAGE (SPEC §56 WS-55/52):
    // one message may carry an overview per page, and `name` is what ties the
    // overview and each of its crops to the page they show.
    const upload = async (
      capture: CaptureResult,
      of: { key: string; label: string | null; path: string | null; kind?: string | null; mode?: string | null } | null,
    ): Promise<void> => {
      // A failed upload is a chip that says so, not a lost message: the same
      // degradation the capture itself already has (`attachOverview`). The
      // overview leads; each note's crop follows.
      const [shot, crops] = await Promise.all([
        ATTACH_API.attachOverview(capture).catch(() => null),
        ATTACH_API.attachCrops(capture).catch(() => [] as Attachment[]),
      ]);
      if (of) {
        const where = pageWireName(of);
        if (shot) {
          shot.page = of.key;
          shot.name = "overview of " + where;
        }
        for (const c of crops) {
          c.page = of.key;
          c.name = (c.name || "crop around a note") + " on " + where;
        }
      }
      if (shot) pictures.push(shot);
      pictures.push(...crops);
    };
    if (overview) {
      await upload(
        overview.capture,
        page ? { key: page.key, label: page.label, path: page.path, kind: page.kind, mode: page.mode ?? null } : null,
      );
    }
    // The pages that were NOT on screen, each from the picture kept of it.
    for (const o of others ?? []) {
      await upload(o.capture, { key: o.page, label: o.label, path: o.path, kind: o.kind, mode: o.mode });
    }
    return {
      block: formatAnnotations(notes as AnnotationWire[], pane.noun),
      notes,
      pictures,
    };
  }, [pane.noun]);
  /** Each chat's unsent page notes while it is not on screen (`leaveNotes`):
   *  the PAGE's keep, not this mount's (`pageChatNotes`). */
  const chatNotes = pageChatNotes;
  /** The key a chat's page notes are kept under (`ann/chat-notes`); a Claude
   *  home's is its folder's. */
  const notesKey = useCallback((sid: string, queued = "") => {
    const k = chatNotesKey(sid, queued);
    return k === "home" ? file + "\u0000home" : k;
  }, [file]);
  /** …the chat on screen's. */
  const notesChat = useCallback(() => {
    const cur = sharedRef.current;
    const sid = cur.params.get("session_id") || cur.controller.getState().sessionId || "";
    return notesKey(sid, params.get(QUEUED_PARAM) || "");
  }, [params, notesKey]);
  /** The chat a send takes its notes from: the pane epoch (a leave moves it)
   *  and the key its notes are kept under once it is left. */
  const notesOwner = useCallback((): NotesOwner => ({ epoch: paneEpoch.current, chat: notesChat() }), [notesChat]);
  /**
   * A SEND'S NOTES SETTLE IN THE CHAT THAT MADE THEM (review, PR #2616): spent
   * (`sent`) or handed back unsent. Foreign posture: once that chat has been
   * left and is not the one on screen again, in its kept notes — never in the
   * list of whichever chat is shown now.
   */
  const settleNotes = useCallback(
    (owner: NotesOwner, notes: readonly Annotation[], sent: boolean) => {
      if (!notes.length) return;
      if (foreign && paneEpoch.current !== owner.epoch && notesChat() !== owner.chat) {
        chatNotes.settle(owner.chat, notes, sent);
      } else if (sent) annRef.current?.markSent(notes);
      else annRef.current?.unmarkSent(notes);
    },
    [foreign, notesChat, chatNotes],
  );

  /**
   * BOTH SEND ROADS GO THROUGH HERE, and they MERGE rather than spread: T's wire
   * order is state, pane-shot, annotations, text, and `{ ...opts, ...mine }`
   * fixed no order at all — it replaced `opts.blocks` outright, which would have
   * silently dropped PR3's `<annotations>` and PR4's `<live-app-state>`
   * (ui/sendMerge.ts, protocol/wire.ts `composeBlocks`).
   *
   * The hand-back is registered under the very `Receipt[]` the controller is
   * handed, because that ARRAY IS THE KEY — a send whose bubble was dropped must
   * give back its own pictures and not another send's — and the merge may have
   * built a new array out of two owners' rows.
   */
  /** The parked line `dispatchSend` is currently sending, for `beginSend` and
   *  `refuseQueuedSend` — a ref rather than an argument so both keep the
   *  call shape the send-window tests pin (`await beginSend(opts, …)`,
   *  `refuseQueuedSend(text, err)`). Null for a live send. */
  const dispatchingParked = useRef<OutboxPayload | null>(null);
  const beginSend = useCallback(
    async (
      opts: SendOptions,
      from?: NotesOwner,
    ): Promise<{ merged: SendOptions; done: (ok: boolean) => void }> => {
      // A PARKED LINE'S PICTURES were taken out of the tray when it was parked
      // (`dispatchSend`'s outbox road), so the tray is not read for it — it
      // belongs to the line being typed now — and neither is the notes round,
      // which stays pending for the next live send: a note drawn after a line
      // was parked is not part of that line. `takeLater` is the one exception:
      // the tray was left alone at park time because the send then in flight
      // had not taken its own pictures yet, so this line reads it now.
      const parked = dispatchingParked.current;
      const pretaken = parked && !parked.takeLater ? parked.taken : undefined;
      // THE CHAT THIS SEND WAS MADE IN (`from`, read when it was dispatched;
      // foreign posture): left before the notes are taken, the ones on screen
      // are the next chat's and none are taken; left WHILE they are taken, it
      // stowed them unsent (`leaveNotes`), so this send goes without them and
      // they stay that chat's — never sent and kept both (review, PR #2616).
      const owner = from ?? notesOwner();
      const left = () => foreign && paneEpoch.current !== owner.epoch;
      const none = { block: null, notes: [] as Annotation[], pictures: [] as Attachment[] };
      // The notes FIRST, and awaited: their picture rides the same `<pane-shot>`
      // block the tray's own do, first in the list, so it has to be in hand
      // before the tray is emptied (T:16549).
      let notes = pretaken || left() ? none : await takeAnnotations();
      if (notes.notes.length && left()) {
        for (const pic of notes.pictures) ATTACH_API.revoke(pic);
        notes = none;
      }
      const mine = pretaken ?? takeAttachments(notes.pictures);
      // From here the tray is the NEXT line's: a line parked after this point
      // may snapshot it for itself (`dispatchSend`).
      trayTakenRef.current = true;
      // THE CALLER'S BLOCKS ARE NOT OURS TO DROP. `{ ...opts, blocks: [ours] }`
      // reads as "add the notes" and is a REPLACEMENT: any block the caller
      // brought — PR4's `<live-app-state>`, a walkthrough's own — vanished
      // silently, the message still going out and succeeding without it. Which
      // is the very bug `mergeSendOptions` exists to prevent, re-introduced one
      // line above the call to it (whole-stack review, PR #1074). ORDERED
      // union, through the same `composeBlocks`, so the wire reads state,
      // pane-shot, annotations whoever emitted which.
      const blocks = sendBlocks(opts.blocks, notes.block);
      const merged = mergeSendOptions({ ...opts, ...(blocks.length ? { blocks } : {}) }, mine.opts);
      const key = mine.items.length ? merged.attachments : undefined;
      if (key) inFlight.current.set(key, mine.items);
      // T:16064 — the send has taken them. Stamped BEFORE the request, because
      // the receipt and a failed send's roll-back both read the stamp.
      if (notes.notes.length) annRef.current?.markSent(notes.notes);
      // DELETED ON EVERY ROAD, not only the failed one: `onSendReturned` fires
      // inside the send, so by the time this runs the entry is either already
      // gone (the pictures went back to the tray) or is a send that LANDED — and
      // a map that only ever grows pins every attachment and blob URL the page
      // has ever sent for as long as it is open.
      //
      // STILL BEING THERE IS WHAT SAYS IT LANDED, which is why this reads before
      // it deletes: a send handed back to the tray was already removed by
      // `onSendReturned`, and its thumbnails are the chips the user is looking
      // at. A send that went out owns nothing on screen any more — the receipts
      // under its bubble are re-pointed at the copy on disk and the blob URLs go
      // (`settleReceipts`), so `newChat` or a file change can drop those turns
      // without pinning a full-pane Blob per picture for the life of the
      // document (Bugbot, PR #1064).
      return {
        merged,
        done: (ok) => {
          // THE NOTES' SIDE OF THE HAND-BACK FIRST. The run never launched, so
          // the agent saw none of it: the notes go back to pending, so the chips
          // return and Done can send them again (T:16086). The OVERVIEW is
          // revoked rather than handed back — it is the page's own picture of a
          // pane that has since moved on, and a retried send takes a fresh one
          // (T:16698-16708).
          // A chat left meanwhile gets them back in its kept notes, not the
          // chat now shown (`settleNotes`).
          if (!ok) {
            settleNotes(owner, notes.notes, false);
            for (const pic of notes.pictures) ATTACH_API.revoke(pic);
          }
          // …then the tray's side, which judges landing by the ledger and not by
          // `ok`: a send handed back to the tray was already removed by
          // `onSendReturned`, so the read below is what says this one went out.
          if (!key) return;
          const landed = inFlight.current.get(key);
          if (!landed) return;
          inFlight.current.delete(key);
          const settled = settleReceipts(key, landed);
          if (!settled.spent.length) return;
          // THE STORE FIRST, the revoke A COMMIT LATER: the rows have to be
          // SHOWING the copy on disk — not merely told to — before the handles
          // they were showing stop resolving, and a store write is not a render
          // (`spentBlobs` above).
          controller.settleAttachments(key, settled.receipts);
          spentAlive.current = spentAlive.current.concat(settled.spent);
          setSpentTick((n) => n + 1);
        },
      };
    },
    [controller, takeAttachments, takeAnnotations, foreign, notesOwner, settleNotes],
  );

  /**
   * THE TRAY, COPIED WHERE A QUEUED RUN CAN READ IT (the project queue).
   *
   * A send the folder is too busy to take becomes a pending scheduler entry, and
   * that entry fires minutes later with whatever is written ON IT. A chat
   * attachment lives in the claude template's own shots dir on a 12 h TTL and
   * the backend refuses any `attachments` path outside `schedule.shots_dir()` —
   * so the path cannot travel and the BYTES have to, exactly as they do for a
   * send the When pill schedules (`copyToTaskShots`, the same endpoint the task
   * form's own drop uses). Without this the message queued and fired without its
   * pictures while the tray went on showing them.
   *
   * BEFORE THE ADMISSION, which means a send into a FREE folder pays for copies
   * nobody reads: the answer decides whether they are needed and the answer
   * arrives too late to upload after it. That costs a few unused task-shots (the
   * ordinary send goes out on its ORIGINAL receipts — the bytes the bubble
   * shows) against the alternative of a queued message with no pictures, which
   * is a message that means something else when it finally runs.
   *
   * ONE FAILURE COSTS ONE ATTACHMENT and never the send: `copyToTaskShots` is
   * `allSettled` inside, and a wholesale failure answers `[]`.
   *
   * `lead` IS THE NOTES' OVERVIEW, and it rides in front for the reason it does
   * on the live wire (`beginSend`'s `takeAttachments(lead)`): the
   * `<annotations>` block tells the model to read "the attached overview
   * screenshot", so a queued entry carrying the words without the picture names
   * one that never travelled.
   */
  const carryForQueue = useCallback(
    async (lead: readonly Attachment[] = []): Promise<DraftAttachment[]> => {
      const tray = [...lead, ...attach.items];
      // Pending chips have no bytes yet, and an empty carry must not buy a round
      // trip in front of every send.
      if (!tray.some((a: Attachment) => !a.pending && !!a.view)) return [];
      return copyToTaskShots(tray).catch(() => []);
    },
    [attach],
  );

  /**
   * THE TRAY IS SPENT ON A QUEUED SEND, exactly as it is on one that ran.
   *
   * The server has the pictures now (`carryForQueue` put copies where the
   * scheduled run will read them) and the words are its entry. Leaving the chips
   * in the composer would mean the next message silently carried them a second
   * time — the same double-send `take()` exists to prevent — so the tray is
   * emptied by the same call, and the handles are released through the
   * commit-later queue because nothing on screen is drawing them any more.
   */
  const spendTrayForQueue = useCallback(() => {
    const mine = takeAttachments();
    if (!mine.items.length) return;
    spentAlive.current = spentAlive.current.concat(mine.items);
    setSpentTick((n) => n + 1);
  }, [takeAttachments]);

  /**
   * WHICH QUEUED MESSAGE A FOLLOW-UP JOINS, while this chat has no session.
   *
   * A new chat whose first message was queued is a task called
   * `pending:<entry id>` and NOTHING has run in it, so `sessionId` is still "".
   * A second line typed into the same composer would therefore be admitted as
   * another session-less send — which is what "open a brand-new task" means
   * everywhere else in this app — and the folder would gain a second task while
   * the reader watched one conversation. Naming the first entry (`follow_of`)
   * joins it instead; the rule and both its edges are in `sched/queue-leader`.
   */
  const leader = useQueuedLeader(state.sessionId ?? "");
  /**
   * THIS PANE WAS OPENED ON A CHAT THAT HAS NEVER RUN — `?queued=<entry id>`
   * (`platform/lib/queue.QUEUED_PARAM`).
   *
   * A waiting new chat has no session to name: nothing of it has run. Its name
   * is the LEADER ENTRY its first message is, which is also what the server
   * groups the whole conversation under (`pending:<leader id>`) — so the door
   * into it hands over that id and this pane takes it as its queue leader. From
   * there everything else is the road a chat that queued its own first message
   * already walks: `waitingFor` finds its rows, the `/api/tasks` row for
   * `pending:<id>` gives the header its number, and `adoptSession` swaps in the
   * real transcript the moment the leader runs.
   *
   * REMEMBERED IN AN EFFECT, READ DIRECTLY FOR THE RENDER. `leader` is a ref —
   * writing it during a render would answer differently depending on how many
   * times React ran that render — and the render below needs the id on the FIRST
   * paint, which is before any effect. So the two halves are separate: the paint
   * reads the param, the send path reads the ref the effect filled.
   *
   * A SESSION OUTRANKS IT, always. The moment this chat has one the param is
   * stale by construction, and it is cleared from the URL where the session is
   * adopted.
   */
  // Read only under the flag: a `?queued=` link made while the queue was on
  // must not name a leader — and hide Archive / Open in terminal — on a
  // chat that is running with the queue off (flag-off audit, 2026-09-12).
  const queuedParam = queueOn ? params.get(QUEUED_PARAM) || "" : "";
  useEffect(() => {
    if (!queuedParam || state.sessionId) return;
    leader.remember("", queuedParam);
  }, [queuedParam, state.sessionId, leader]);

  /**
   * THE ADMISSION SAID NEITHER YES NOR NO — and nothing is sent.
   *
   * Falling through to a spawn was this path's first shape, on the argument that
   * a new endpoint failing is no reason to swallow a message. But the failure
   * that actually happens is the server REFUSING this send (a wordless one it
   * will not queue, a 400 of any kind), and "the queue would not take it" is the
   * one answer that must not end in a run: the whole feature exists to stop a
   * second process starting in a folder somebody else is working in.
   *
   * So: no spawn, the words go back in the BOX they were typed in (`strand` —
   * the composer cleared it on the keystroke), the tray is untouched because
   * `beginSend` was never reached, and the reason lands in the chat's own error
   * slot — the same card a failed `start` writes, because from the reader's side
   * this is the same event: the message did not go.
   */
  const refuseQueuedSend = useCallback(
    (text: string, err: unknown) => {
      // A DRAINED PARKED LINE KEEPS ITS PICTURES WITH ITS WORDS: the refusal
      // makes it a "not sent" row that still carries `taken`, and the pictures
      // return to the tray only when the reader pulls that row (Bugbot, PR
      // #1323 — handing them to the tray here split them from the text).
      const parked = dispatchingParked.current;
      const c = controllerRef.current;
      if (parked && c && text) {
        setOutbox(
          pushFront(outboxRef.current, {
            id: `o${++outboxSeq.current}`,
            text,
            payload: { ...parked, bubble: c.postOptimisticUser(text, "notSent") },
            notSent: true,
          }),
        );
      } else {
        if (parked?.taken.items.length) attachBack.current?.(parked.taken.items);
        strand(text);
      }
      const t = troubleFromError(err, liveBackend.current);
      controller.reportTrouble({ ...t, message: "This message was not sent: " + t.message });
    },
    // `setOutbox` is a `[]`-deps callback (stable for the mount), left out so
    // the send-window test can slice this function by its dependency list.
    [controller, strand],
  );

  /**
   * THE SEND WINDOW, SERIALIZED — one road, both kinds of send.
   *
   * `beginSend` is AWAITED (a round of notes has its pane photographed before
   * the wire can be composed) and nothing used to hold the door while it ran: a
   * second Enter started a second `beginSend`, the controller refused its
   * `sendMessage` out loud, and the hand-back that refusal emits was read by
   * the FIRST send — still out, about to land — as its own failure. It unmarked
   * notes the agent had already been given and revoked their overview (Bugbot,
   * PR #1074). Three things answer it, and all three are needed:
   *
   *   * THE LATCH (`sendBusy`, a ref the composer reads in the same tick it
   *     calls in here) closes the door from the first keystroke until THE RUN
   *     IS LIVE — the first status that is not `idle`, not the moment
   *     `sendMessage` hands back its promise. Taken-but-idle is a real window
   *     (one `start` round-trip), and a line typed inside it read as "no run
   *     yet": the composer sent it as a fresh message, the controller refused
   *     it, and the refusal dropped the bubble. Once the run IS live the door
   *     is open and the same keystroke goes to `sendFollowUp`, which is why the
   *     latch cannot simply be held for the whole turn. A send that never goes
   *     live releases it when its promise settles instead.
   *   * THE HAND-BACK IS KEYED (`sendId`), so "a send came back" can never be
   *     mistaken for "my send came back" again.
   *   * THE BUBBLE GOES UP FIRST (`postOptimisticUser`) and the controller's
   *     own bubble ADOPTS that row, so the typed words are never briefly
   *     nowhere — the composer clears its box on the keystroke, and the whole
   *     capture used to happen with an empty box and an empty transcript.
   */
  const dispatchSend = useCallback(
    (
      text: string,
      opts: SendOptions,
      followUp: boolean,
      /** Set when this call is the OUTBOX draining a parked line: its bubble is
       *  already up (adopted below, not posted again) and its pictures were taken
       *  when it was parked. */
      parked?: OutboxPayload,
    ): void => {
      // THE LINE'S DURABLE ID, minted once: a parked line keeps the one it was
      // parked under (it rides `opts`), a direct send mints it here. Journalled
      // (sessionStorage) until the server acknowledges it, so a reload in
      // between re-sends it instead of losing it.
      if (!opts.clientId) opts = { ...opts, clientId: newClientId() };
      const clientId = opts.clientId!;
      if (text && !parked) journalAdd(clientId, text);
      // THE DOOR IS SHUT — PARK THE LINE, NEVER REFUSE IT (ui/outbox.ts). The
      // bubble goes up now with a "queued" tag, the tray's pictures go with THIS
      // line, and `releaseSend` drains it the moment the door opens. This used
      // to `return`, and the composer read the same ref and kept the words in
      // the box with no sign: the reader typed on and the next Enter sent two
      // messages as one (multi-send QA 2026-09-19).
      // A RUN THAT IS STOPPING takes nothing either: a line into it is refused
      // or lost. It parks the same way and the idle transition sends it as a
      // new turn.
      const stoppingRun = !parked && !!text && !sendBusy.current && controller.getState().status === "stopping";
      if (sendBusy.current || stoppingRun) {
        const bubble = text ? controller.postOptimisticUser(text, "queued") : "";
        // THE TRAY IS ONLY THIS LINE'S ONCE THE SEND IN FLIGHT HAS TAKEN ITS
        // OWN. Before that (`beginSend` still awaiting the notes' photograph),
        // reading it here would steal the pictures the reader attached to the
        // line that is going out (Bugbot, PR #1323); the parked line reads the
        // tray at its own dispatch instead (`takeLater`).
        const took = stoppingRun || trayTakenRef.current;
        const mine = took ? takeAttachments() : NO_TAKEN;
        const entryId = `o${++outboxSeq.current}`;
        setOutbox(
          pushBack(outboxRef.current, {
            id: entryId,
            text,
            payload: { opts, bubble, entryId, taken: mine, ...(took ? {} : { takeLater: true }) },
          }),
        );
        return;
      }
      sendBusy.current = true;
      setSendLocked(true);
      // UNIQUE ACROSS MOUNTS: every window on a shared chat sends through one
      // controller, and the registry routes a send's returns by this id — two
      // windows each counting `s1`, `s2`… would hand one's returned pictures
      // to the other (CodeRabbit, PR #2219).
      const sendId = `${seat.id}:s${++sendSeq.current}`;
      sendHolder.current = sendId;
      // A WORDLESS send (notes or pictures alone) posts no optimistic row: its
      // bubble is the markers `stripBlocks` builds out of the composed wire,
      // and only the controller can write those. A PARKED line's bubble is
      // already up: adopt it rather than post a second.
      //
      // A FOLLOW-UP INTO A LIVE RUN IS IN THE QUEUE FROM THE KEYPRESS ("sending").
      // Its row used to be a plain transcript bubble until the controller had
      // it — after the queue's admission, the pane's photograph and the
      // app-state read, which is seconds on a busy page — and only THEN moved
      // into the strip above the box. A reader who pressed Enter looked at the
      // queue, saw nothing, and could not tell the message had been taken
      // ("my msg took like 10 sec to show up in the queue"). The tag comes off
      // when the send's own bubble adopts the row (`addUser`), by which time the
      // controller names it as queued (`queuedKeys`): one row, never moved.
      const optimisticKey = parked
        ? parked.bubble
        : text
          ? controller.postOptimisticUser(text, followUp ? "sending" : undefined)
          : "";
      untakenSends.current.add(sendId);
      void (async () => {
        let taken = false;
        let counted = false;
        dispatchingParked.current = parked ?? null;
        if (parked) parkedBySendId.current.set(sendId, parked);
        try {
          // ---- ADMISSION, AHEAD OF EVERYTHING ELSE (the project queue) ------
          //
          // BEFORE `beginSend`, not after, and that ordering is the whole
          // reason this is safe to add here: `beginSend` PHOTOGRAPHS the pane,
          // empties the attachment tray and stamps the round of notes as sent.
          // A message that turns out to be queued never took any of it — the
          // server stored the words as a pending entry and a picture of a pane
          // taken now would be a picture of a pane from before the run that
          // eventually answers it. So the ask happens while nothing has been
          // spent, and a queued send simply never calls it.
          //
          // …and BEFORE `start`/`send`, which is the point of the feature: the
          // one thing the queue exists to prevent is two runs in one folder,
          // and spawning first would open exactly that window for the length of
          // a round trip.
          //
          // AND THE PICTURES GO WITH THE WORDS. A queued send fires minutes
          // later out of the scheduler, so whatever is not ON the entry is not
          // in the message that eventually runs — see `carryForQueue`.
          //
          // A FAILED ADMISSION SENDS NOTHING. This used to fall through to a
          // spawn, on the argument that a new endpoint failing is no reason to
          // swallow a typed message — but the failure that actually happens is
          // the server REFUSING this send (a 400 on a wordless one, a flag the
          // server does not have), and falling through turns every such refusal
          // into the exact second run in a busy folder the queue exists to
          // prevent. So only a clean `run: true` sends; anything else is
          // `refuseQueuedSend` — words back in the box, reason on the card.
          //
          // THE FLAG IS AWAITED, NOT ASSUMED (Akshil's QA, 2026-09-16): a send
          // inside the first prefs read's window used to read "off", skip the
          // door and start a second run in a busy folder. See `queueFlagReady`.
          // The epoch is read BEFORE the flag wait (Bugbot): a Back or Open
          // session during that await must count as leaving this send's chat.
          const epochAtSend = paneEpoch.current;
          // …and the chat its page notes are taken from (`settleNotes`).
          const notesFrom = notesOwner();
          await queueFlagReady();
          // THE PER-SEND CLAIM ADMIT MINTED, if it did — carried past the
          // `if (queueEnabled())` block below (`verdict` is scoped to it) and
          // onto the wire that actually spawns or sends (Bugbot, PR #1194):
          // proof this exact send is the one the queue already counted, so
          // the server gate looks rather than claiming it a second time.
          let queueClaim: string | undefined;
          // NOT FOR A FOLLOW-UP INTO A RUN THIS PAGE ALREADY HAS LIVE. The
          // folder is held by our own run — admission can only answer "yours" —
          // and the round trip was the widest part of the window in which a
          // fast second Enter used to be swallowed (multi-send QA 2026-09-19).
          //
          // …AND ONLY WHEN THAT LIVE RUN IS THIS CHAT'S. `openSession` does not
          // reset `status` when the pane switches conversations, so a stale
          // "running" from the previous one must not skip admission for a
          // different folder (review): the controller's own session has to
          // name the one on this pane's URL.
          const liveNow = controller.getState();
          const ownRunLive = followUp && liveNow.status !== "idle" && ownSession(liveNow.sessionId, params.get("session_id") || "");
          if (queueEnabled() && !ownRunLive && !props.breakout) {
            // READ ONCE, and read HERE: the session can arrive while the copies
            // below are uploading, and a body whose `session_id` and
            // `follow_of` were asked a round trip apart could carry both — a
            // message addressed to a conversation AND filed under the task it
            // predates.
            const live = controller.getState();
            /**
             * THE FRESHEST SESSION ID THIS PANE CARRIES, which is not always the
             * one in controller state.
             *
             * The URL is the pane's other record of which conversation is on
             * screen — `openSession` writes it, the boot effect reads it, and
             * `newChat` clears it — and in the window right after a first reply
             * it can be ahead of `state.sessionId`. An admission that names
             * neither is an ANONYMOUS one, and the server then has nothing to
             * recognise its own caller by (below).
             */
            const sid = live.sessionId || params.get("session_id") || "";
            /**
             * …AND THE RUN THIS CHAT ALREADY HAS IN FLIGHT, read in the same
             * breath as the session for the same reason.
             *
             * It is what tells the server that the thing holding this folder is
             * THIS page. A session id cannot say it before the first turn has
             * opened one, so a second line typed into a brand-new chat that is
             * still starting queued behind its own run — the reader watched
             * their own message wait for themselves (Akshil, browser QA
             * 2026-09-12). `runId` is minted by the agent's `start` and is live from
             * the first keystroke of the first turn (`api.admitQueueSend`).
             *
             * OR THE LAST RUN THIS CHAT HAD, and that was round two's finding.
             * `state.runId` is cleared the instant a turn ends, while the host
             * is still tearing the run down and the registry still reads busy —
             * so "hello" → reply → "second" typed straight away was admitted
             * with no run id AND (see `sid`) sometimes no session id either, and
             * the server, seeing an anonymous caller against its own live run,
             * queued the reader behind themselves: `Queued · #1 in line · behind
             * a run in this folder` (Akshil, browser QA 2026-09-12).
             * `lastRunId` outlives the turn and dies with the CONVERSATION,
             * which is the lifetime this question actually has.
             */
            const rid = live.runId || live.lastRunId || "";
            const follow = leader.followOf(sid);
            /**
             * AND THE NOTES GO WITH THE WORDS, for the pictures' reason.
             *
             * A queued send is a scheduler entry that fires minutes later with
             * whatever is written ON IT, and a round of pane notes left in the
             * tray is half the message: the reader drew on the app, pressed
             * Enter, and what eventually reached the agent was the typed line
             * alone. Worse than missing — the notes stayed UNMARKED, so the
             * next send into a free folder silently took somebody else's round
             * (`takeAnnotations` → `markSent`).
             *
             * Taken exactly as `beginSend` takes them (the badge letters, one
             * picture of the pane with those letters burned in, the block built
             * out of both) and composed into the admitted `message` through
             * `composeOutgoing` — the same call the live send's wire goes
             * through — so the entry carries the text this send would have sent.
             *
             * NOT MARKED YET, because the verdict decides who owns them:
             * `run: false` stamps them below (nothing may take them again), and
             * a `run: true` leaves them pending for `beginSend`, which takes its
             * own round the ordinary way. That is the same price `carryForQueue`
             * pays one line down — a send into a free folder buys a capture
             * nobody reads — and it is paid for the same reason: the answer
             * arrives too late to take anything after it.
             */
            // A PARKED LINE CARRIES ITS OWN PICTURES, taken when it was parked,
            // and never reads the live tray or the notes round: both belong to
            // the line being typed now (review). Its copies come straight from
            // `parked.taken.items`; a live send reads the tray as before. A
            // `takeLater` line (parked before the in-flight send had taken its
            // own pictures) reads the tray here, as `beginSend` would for it.
            const parkedOwn = parked && !parked.takeLater;
            // A chat left since this send began has no notes on screen to give
            // it: the ones there are the next chat's (foreign posture).
            const notes = parkedOwn || (foreign && paneEpoch.current !== epochAtSend)
              ? { block: null, notes: [] as Annotation[], pictures: [] }
              : await takeAnnotations();
            const carried = parkedOwn
              ? parked.taken.items.some((a: Attachment) => !a.pending && !!a.view)
                ? await copyToTaskShots(parked.taken.items).catch(() => [])
                : []
              : await carryForQueue(notes.pictures);
            /**
             * THE BADGED PICTURE, PUT DOWN — on every road out of here, and it
             * is only ever the picture.
             *
             * Queued: its COPY is on the entry (`carryForQueue` led with it) and
             * nothing on screen draws the original, so holding the blob would
             * pin a full-pane image for the life of the document (Bugbot, PR
             * #1064's rule). Admitted or refused: it is this page's photograph of
             * a pane that has since moved on, and the send that actually goes
             * takes a fresh one — exactly what `beginSend`'s `done(false)` does
             * with one.
             *
             * The NOTES are a different question and are not touched here: they
             * are marked only where the entry took them (below), so on every
             * other road their chips stand.
             */
            const putDownQueuedShot = () => {
              for (const pic of notes.pictures) ATTACH_API.revoke(pic);
            };
            let verdict: Awaited<ReturnType<typeof admitQueueSend>> | null = null;
            try {
              verdict = await admitQueueSend({
                project: file || "",
                session_id: sid,
                // EMPTY IS SENT, not withheld. A wordless send (pictures alone)
                // is a send like any other and has to be admitted like one;
                // whether an empty message with attachments may be queued is the
                // server's call, and a refusal is an answer this road already
                // knows how to show. A send carrying NOTES is not one of those:
                // its `<annotations>` block is the message, composed in here the
                // way the live wire composes it.
                message: composeOutgoing(text, [notes.block]),
                ...(opts.model ? { model: opts.model } : {}),
                ...(opts.effort ? { effort: opts.effort } : {}),
                ...(opts.permission ? { permission_mode: opts.permission } : {}),
                ...(carried.length
                  ? { images: carried.map((a) => a.path), attachments: carried }
                  : {}),
                // THE LEADER, and only while there is no session to name
                // instead — `followOf` is asked with the very id that went into
                // `session_id` above, so the two halves of the body can never
                // disagree about what this message is addressed to.
                ...(follow ? { follow_of: follow } : {}),
                // THE LIVE RUN, so the holder can be recognised as this chat's
                // own before a session id exists to say it.
                ...(rid ? { run_id: rid } : {}),
                // THE DRAFT THIS SEND SPENDS, on the one road where the server
                // has to be told: a send that RUNS tags the run it starts
                // (`run-controller`'s own `draft_key`, read back off
                // `meta.json`), and a send that QUEUES starts no run at all —
                // so without this the composer's `new:<file>` draft kept the
                // TASK number the reader had been watching and the entry minted
                // a second one (review, PR #1124). The same key the composer
                // autosaves under, spelled by the same function, and sent only
                // while there is no session: a chat that has one is numbered
                // under it and has nothing to carry forward.
                ...(sid ? {} : { draft_key: heldRef.current?.key ?? chatDraftKey(null, file || "") }),
              });
            } catch (err) {
              putDownQueuedShot();
              if (paneEpoch.current !== epochAtSend) return;
              refuseQueuedSend(text, err);
              return;
            }
            // A shape this build does not understand is not a yes. Read off the
            // wire rather than off the type: the type is what the server is
            // MEANT to answer.
            const run = (verdict as { run?: unknown } | null)?.run;
            if (run !== true && run !== false) {
              putDownQueuedShot();
              if (paneEpoch.current !== epochAtSend) return;
              refuseQueuedSend(text, new Error("the queue gave no answer."));
              return;
            }
            if (verdict && verdict.run === false) {
              // THE WORDS STAY AND THE ROW MOVES — from the transcript, which
              // cannot keep them, to the chip, which can.
              //
              // This used to keep the optimistic bubble (`taken = true`), on the
              // rule that a bubble vanishing on Enter reads as a message that
              // was lost. That rule is right and the bubble was the wrong home
              // for it: the optimistic row lives only in the live document, and
              // both of the things that replace that document happen to a queued
              // send routinely — the standing watch's `refreshHistory` (a full
              // `turns` replace from the JSONL, four times a minute) and the
              // adoption of the leader's session (`adoptSession` → `openSession`
              // below). A message the scheduler has not sent is in no file, so
              // either one wiped the words and left the chip talking about
              // nothing (Bugbot, PR #1124).
              //
              // So the chip carries the text (`QueuedSend.text`) and draws it in
              // the transcript's own user bubble, directly under the log and in
              // the same column — and the optimistic row goes, because two
              // copies of one message is the other way to get this wrong.
              // `taken` stays false, which is exactly what the `finally` reads
              // to drop it: the same handover a send that reached the controller
              // makes, one paint, no gap where the words are nowhere.
              //
              // …and the tray is spent, because the entry now carries its own
              // copies of those pictures (`spendTrayForQueue`).
              if (paneEpoch.current !== epochAtSend || discardedSends.current.has(sendId)) {
                // The reader left this conversation while the admission was in
                // flight. The entry is safely in the scheduler's line and the
                // Tasks page lists it; nothing here may spend the NEW
                // conversation's tray or write into its chat. Its notes ARE on
                // the entry, though: spent in the chat that made them, never
                // to come back unsent there (`settleNotes`).
                // DISCARDED on the way out (the leave question): the entry the
                // queue just filed is taken back, so nothing is sent later, and
                // its notes stay unsent in the chat that made them.
                if (discardedSends.current.has(sendId)) {
                  const filed = String(verdict.entry?.id ?? "");
                  if (filed) void cancelScheduledMessage(filed).catch(() => {});
                } else if (foreign) settleNotes(notesFrom, notes.notes, true);
                putDownQueuedShot();
                return;
              }
              // A parked line's pictures left the tray when it was parked; the
              // entry holds their copies now, so they are released here rather
              // than read from a tray that is not theirs (review).
              if (parkedOwn) {
                if (parked.taken.items.length) {
                  spentAlive.current = spentAlive.current.concat(parked.taken.items);
                  setSpentTick((n) => n + 1);
                }
              } else spendTrayForQueue();
              // THE NOTES ARE SPENT TOO, on the same argument and for a sharper
              // reason: their words are on the entry now, so leaving them
              // pending would hand this round to the NEXT send — the very
              // double-take `markSent` exists to stop, and the one a queued send
              // used to cause every time. Stamped exactly where `beginSend`
              // stamps them: after the request the words went out on.
              if (notes.notes.length) annRef.current?.markSent(notes.notes);
              putDownQueuedShot();
              // ADMITTED: the old warnings go now, not under the queued row
              // (D1716).
              controller.dismissWarnings();
              const entryId = String(verdict.entry?.id ?? "");
              // …and if this chat still has no session, THIS is the entry every
              // later message in it joins (`sched/queue-leader`, which ignores
              // the call when a leader is already remembered or a session has
              // arrived).
              leader.remember(sid, entryId);
              // THE ROW IS THE SERVER'S; THIS IS ONLY THE FIRST PAINT OF IT.
              // The entry exists now, so the next schedule tick will list it and
              // the chat will draw it from that (`waitingRows`). The seed covers
              // the up-to-fifteen-seconds before that tick, in which a message
              // the reader just sent would otherwise be nowhere on screen — and
              // it carries the TYPED line, so the row does not rewrite itself
              // when the server's copy (the composed message, markers and all)
              // takes over. Same entry id, so it is never two rows.
              setWaitingSeeds((cur) => [
                ...cur,
                { entryId, text, due: String(verdict?.entry?.due ?? "") },
              ]);
              // …AND WHAT IS IN FRONT, for the paint before this conversation's
              // own `/api/tasks` row has been read. One answer for the whole
              // chat, because a folder is held by one task and every message in
              // this line is behind the same thing.
              setAdmitAhead({
                status: "queued",
                queue_position: verdict.position,
                queue_ahead: verdict.ahead,
                queue_ahead_title: verdict.ahead_title,
                queue_ahead_session: verdict.ahead_session ?? "",
                queue_ahead_target: verdict.ahead_target ?? "",
                queue_ahead_key: verdict.ahead_key ?? "",
              });
              // …AND THE NUMBER THIS CONVERSATION IS NOW CALLED. The entry IS
              // the task, so the answer that queued the message can name it —
              // and the header wore nothing at all until a listing landed.
              if (verdict.task_id) setAdmitTaskId(String(verdict.task_id));
              return;
            }
            // `run: true` — the ordinary road, on the ORIGINAL receipts: the
            // copies made above are task-shots nobody will read, which is the
            // price of asking before spending (see `carryForQueue`). The round
            // of notes is put down the same way: still pending, still chipped,
            // and `beginSend` below takes it the ordinary way.
            //
            // …and the claim this admission minted, read off the wire rather
            // than the type for the same reason `run` was above: an older
            // server answers `{run: true}` with nothing to read.
            queueClaim =
              typeof (verdict as { claim?: unknown } | null)?.claim === "string"
                ? (verdict as { claim?: string }).claim
                : undefined;
            putDownQueuedShot();
          }
          // DISCARDED while it was on its way (the leave question's Discard):
          // never handed over — the `finally` drops its bubble and journal line,
          // and a drained line's pictures go back to the tray, as `emptyOutbox`
          // gives a parked one's (Bugbot).
          if (discardedSends.current.has(sendId)) {
            if (parked?.taken.items.length) attachBack.current?.(parked.taken.items);
            return;
          }
          const { merged, done } = await beginSend(opts, notesFrom);
          // …AND AGAIN AFTER IT: `beginSend` photographs the page and uploads,
          // seconds in which the reader can answer Discard. Never handed over;
          // its pictures and notes are put back the way a failed send's are.
          if (discardedSends.current.has(sendId)) {
            // The pictures come off `inFlight` first, as a stopped dispatch's
            // do below: left there, `done(false)` reads them as landed and
            // revokes them (Bugbot).
            const key = merged.attachments;
            const items = key ? (inFlight.current.get(key) ?? []) : [];
            if (key) inFlight.current.delete(key);
            const back = [...(parked?.taken.items ?? []), ...items];
            if (back.length) attachBack.current?.(back);
            done(false);
            return;
          }
          // A STOP LANDED WHILE THIS LINE WAS BEING TAKEN (Bugbot 4122227255):
          // the drain had lifted it out of the outbox and the controller did
          // not have it yet, so it sat on neither list the stop could retag —
          // and went out after the stop. Now the stop names the line being
          // dispatched, and it goes back as "not sent", pictures and all,
          // before anything is sent. The bubble stays (its tag changes).
          if (parked?.entryId && cancelledDispatch.current.delete(parked.entryId)) {
            // THE PICTURES COME OFF `inFlight` FIRST (Bugbot 4122407443): a
            // `takeLater` line had `beginSend` read the tray just now, and its
            // items sit in that map under `merged.attachments`. Lifted out
            // here they ride the "not sent" row; left in, `done(false)` would
            // read them as landed — receipts settled, blob URLs revoked — and
            // the row would carry NO_TAKEN. `done` then only unmarks the notes.
            const key = merged.attachments;
            const items = key ? (inFlight.current.get(key) ?? []) : [];
            if (key) inFlight.current.delete(key);
            const kept: OutboxPayload = {
              ...parked,
              takeLater: false,
              taken: {
                opts: {
                  ...(merged.blocks ? { blocks: merged.blocks } : {}),
                  ...(merged.readDirs ? { readDirs: merged.readDirs } : {}),
                  ...(key ? { attachments: key } : {}),
                },
                items: [...parked.taken.items, ...items],
              },
            };
            controller.setOptimisticPending(parked.bubble, "notSent");
            journalDrop(clientId);
            setOutbox(
              pushFront(outboxRef.current, {
                id: parked.entryId,
                text,
                payload: kept,
                notSent: true,
              }),
            );
            taken = true; // keep the bubble: it is the "not sent" row now
            done(false);
            return;
          }
          const wire: SendOptions = {
            ...merged,
            sendId,
            ...(optimisticKey ? { optimisticKey } : {}),
            ...(queueClaim ? { queueClaim } : {}),
            clientId,
            // Every line was typed to be said whatever the run does: if the
            // run it was routed to (or parked behind) has ended by now, it
            // opens a fresh turn rather than coming back "no run to attach"
            // (`orStart`). A direct follow-up needs it as much as a parked
            // one: the status the composer routed on is a render old, and
            // the queue check and `beginSend` above are awaits the turn can
            // end inside.
            ...(parked || followUp ? { orStart: true } : {}),
            // …and when it does, the door shuts again for that `start` the
            // way it does for any fresh send, and opens on the first live
            // status (the effect above) or at this send's end (`finally`).
            // A door another send already holds is left to it.
            onOpensTurn: () => {
              if (sendHolder.current) return;
              sendBusy.current = true;
              setSendLocked(true);
              sendHolder.current = sendId;
              liveWait.current = sendId;
            },
          };
          let ok = true;
          try {
            if (followUp) {
              followUpsInFlight.current++;
              counted = true;
            }
            const sent = followUp
              ? sender.sendFollowUp(text, wire)
              : sender.sendMessage(text, wire);
            // The controller has taken it: its own `sending` gate is set and
            // its bubble is up, both before its first await. But TAKEN IS NOT
            // LIVE — the status the composer routes on stays `idle` until
            // `pollLoop` reports, and a line typed in between would be sent as
            // a fresh message the controller then refuses. So the door stays
            // shut until the run is live (the status effect above); a follow-up
            // dispatched into a run that already is opens it right here.
            taken = true;
            untakenSends.current.delete(sendId);
            if (controller.getState().status === "idle") liveWait.current = sendId;
            else releaseSend(sendId);
            await sent;
          } catch {
            ok = false;
          }
          // THE "sending" TAG NEVER OUTLIVES ITS SEND. Every road through the
          // controller either adopts the row (the tag comes off with it) or
          // drops it; this is for the one that does neither — a throw before
          // the controller's own bubble went up. Left tagged, the row would sit
          // in the queue for ever, hidden from the transcript. Untagged it is
          // what it was before this tag existed: a plain bubble.
          if (
            optimisticKey
            && controller.getState().turns.some((t) => t.key === optimisticKey && t.role === "user" && t.pending === "sending")
          ) {
            controller.setOptimisticPending(optimisticKey, undefined);
          }
          // MY send, asked of my own id — and spent, whichever way it went.
          done(ok && !returnedSends.current.delete(sendId));
        } finally {
          // THE OTHER END OF THE LATCH. `beginSend` itself threw, so nothing
          // was ever dispatched (the row has nothing behind it) — or the send
          // is over: a turn that ran to its end, and equally one the controller
          // refused or a `start` that failed, neither of which ever reported a
          // live status for the effect above to read. Owned by `sendId`, so a
          // turn ending cannot open the door on a LATER send's window.
          if (!taken && optimisticKey) controller.dropOptimisticUser(optimisticKey);
          // Never handed to the controller (the capture threw, or a Stop took
          // it back): nothing was sent, so nothing is owed after a reload.
          if (!taken) journalDrop(clientId);
          untakenSends.current.delete(sendId);
          discardedSends.current.delete(sendId);
          // OWNED (Bugbot 4122227276): a later parked send may already hold
          // the slot while this one's turn runs out, and clearing it here
          // would leave that send's admission road reading "not parked".
          if (dispatchingParked.current === parked) dispatchingParked.current = null;
          if (parked?.entryId) dispatching.current.delete(parked.entryId);
          parkedBySendId.current.delete(sendId);
          if (counted) followUpsInFlight.current--;
          releaseSend(sendId);
          // THE TURN THIS SEND OPENED IS OVER and the controller's own gate is
          // free again: the next held line may go. The status effect saw
          // `idle` a moment earlier, while that gate was still shut.
          drainRef.current();
        }
      })();
    },
    [
      controller,
      sender,
      file,
      beginSend,
      releaseSend,
      carryForQueue,
      takeAnnotations,
      takeAttachments,
      refuseQueuedSend,
      spendTrayForQueue,
      setOutbox,
      leader,
      params,
      journalAdd,
      journalDrop,
      foreign,
      notesOwner,
      settleNotes,
    ],
  );

  /**
   * THE DRAIN: the oldest parked line goes through `dispatchSend` the moment
   * the latch opens (`releaseSend` calls this). One at a time — `dispatchSend`
   * shuts the latch again, and its own release brings the next.
   *
   * Follow-up or fresh turn is decided NOW, not when the line was typed: a line
   * parked during a start round trip drains into a run that is live by then
   * (`sendFollowUp`), and one parked behind a turn that has since ended opens a
   * new turn (`sendMessage`) — the same routing the composer's own `submit`
   * does off `running`.
   *
   * A "not sent" line is skipped, never drained: it is the reader's to resend
   * (see `strand`).
   */
  /** THE LINES THE DRAIN HAS TAKEN BUT NOT YET HANDED TO THE CONTROLLER, by
   *  entry id — the gap a Stop could not see (Bugbot 4122227255). */
  const dispatching = useRef<Set<string>>(new Set());
  /** …and the ones a Stop asked to abort while they were in that gap:
   *  `dispatchSend` reads this right before the controller call. */
  const cancelledDispatch = useRef<Set<string>>(new Set());
  const drainRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (drainRetry.current) clearTimeout(drainRetry.current);
    },
    [],
  );
  /** CTRL+X IS OWED ITS INTERRUPT: pressed with lines still parked or in flight,
   *  the one `send_now` interrupt waits until every one of them has landed in
   *  the run's inbox (`settleSendNow`), so it can name a line the CLI holds. */
  const sendNowOwed = useRef(false);
  /** Follow-ups handed to the controller whose `send` has not answered yet. */
  const followUpsInFlight = useRef(0);
  /**
   * THE ONE INTERRUPT OF A CTRL+X, sent when nothing is left to deliver: the
   * outbox holds no line that can go, none is in the gap before the controller
   * or on the wire. Every line then sits in the run's inbox, and the CLI merges
   * them all into the turn that runs next. A run that is no longer running has
   * no turn to end, so the interrupt is dropped (the lines went out as a normal
   * turn); one still starting keeps it owed.
   */
  const settleSendNow = useCallback(() => {
    if (!sendNowOwed.current) return;
    const status = controller.getState().status;
    if (status === "starting") return;
    if (status !== "running") {
      sendNowOwed.current = false;
      return;
    }
    if (sendBusy.current || dispatching.current.size || followUpsInFlight.current) return;
    if (outboxRef.current.some((e) => !e.hold && !e.notSent)) return;
    sendNowOwed.current = false;
    void controller.sendQueuedNow();
  }, [controller]);
  const drainOutbox = useCallback(() => {
    settleSendNow();
    // NEVER into a run that is `stopping` or still `starting` (Bugbot
    // 4121249279): a follow-up into a stopping run is refused; the status
    // effect below drains again once it settles.
    const status = controller.getState().status;
    if (sendBusy.current) return;
    if (status === "stopping" || status === "starting") return;
    // A HELD line is sendable only when the session is done: idle, nothing the
    // live run still holds, and no restore still deciding whether a live run
    // exists (`status` reads idle until the adoption watch lands). `isBusy`
    // below covers the beat after idle.
    const now = controller.getState();
    const { entry: next, rest } = shiftOldestSendable(
      outboxRef.current,
      status === "idle" && now.queuedKeys.length === 0 && !now.adopting && !now.adoptingRun && !now.historyLoading,
    );
    if (!next) return;
    // `status` reads idle a beat before the controller's own send gate opens: a
    // new turn drained in that beat is refused and comes back "not sent", with
    // nothing to retry it. Look again shortly instead.
    if (status === "idle" && controller.isBusy()) {
      if (!drainRetry.current) {
        drainRetry.current = setTimeout(() => {
          drainRetry.current = null;
          drainRef.current();
        }, 50);
      }
      return;
    }
    setOutbox(rest);
    dispatching.current.add(next.id);
    // Out of the page's hands now: a reload before the ack re-sends it as an
    // ordinary line, not a held one.
    if (next.hold && next.payload.opts.clientId) journalAdd(next.payload.opts.clientId, next.text);
    const followUp = status !== "idle";
    dispatchSend(next.text, next.payload.opts, followUp, { ...next.payload, entryId: next.id });
  }, [controller, dispatchSend, setOutbox, journalAdd, settleSendNow]);
  useEffect(() => {
    drainRef.current = drainOutbox;
  }, [drainOutbox]);
  // A run that settled (idle after a stop, or a fresh turn now live) is one the
  // drain may send into again. A held line also waits on the live run's queue
  // and on the restore, so those re-check it too.
  useEffect(() => {
    if (state.status === "idle" || state.status === "running") drainRef.current();
  }, [state.status, state.queuedKeys, state.adopting, state.adoptingRun, state.historyLoading]);
  // A SESSION ID THAT ARRIVES AFTER THE LINE WAS SENT (a brand-new chat's first
  // turn): the lines kept under the run (`run:<id>`) or in memory only are
  // written under the session now, and the run's copy goes. A run id that
  // arrives first moves the in-memory lines onto its key.
  useEffect(() => {
    const sid = state.sessionId;
    const runKey = journalRunKey();
    if (!sid) {
      // ONLY WHEN THIS PAGE HOLDS LINES FOR IT: a reloaded page has an empty
      // journal, and flushing would wipe the lines the reload exists to re-send.
      if (runKey && [...journal.current.values()].some((e) => journalOwner(e) === runKey)) journalFlush(runKey);
      return;
    }
    let changed = false;
    for (const e of journal.current.values()) {
      if (!e.sid) {
        e.sid = sid;
        changed = true;
      }
    }
    if (changed) {
      journalFlush(sid);
      if (runKey) journalFlush(runKey);
    }
  }, [state.sessionId, state.runId, journalFlush, journalRunKey, journalOwner]);
  /**
   * A RELOAD'S UNACKNOWLEDGED LINES ARE SENT AGAIN, ONCE (ui/outbox.ts, the
   * pending journal). When this page restored a session from the URL and its
   * history has landed (and the live-run adoption has settled, so `status` is
   * true), every line the previous page left in sessionStorage is looked up BY
   * ID in what the server shows — the inbox rows and the transcript's user
   * turns. Found: the server has it, forget it. Not found: it never got there,
   * so it goes out now — as a follow-up into the live run, or as a new turn when
   * the chat is idle — with the same id, in the order it was typed. A line this
   * page itself has in flight is left alone.
   */
  const reconciledFor = useRef("");
  useEffect(() => {
    const sid = state.sessionId;
    if (!sid || !bootDispatched.current || state.historyLoading || state.adopting) return;
    if (reconciledFor.current === sid) return;
    reconciledFor.current = sid;
    // THE RUN'S KEY TOO: a line a brand-new chat sent before its session had an
    // id was kept under `run:<id>` (`journalRunKey`); this is the first moment a
    // reload knows the session, so both lists are read and the run's goes.
    const runKey = journalRunKey();
    const fromRun = runKey ? loadPending(runKey) : [];
    if (runKey) savePending(runKey, []);
    const seenIds = new Set<string>();
    const stored = [...loadPending(sid), ...fromRun].filter((l) => {
      if (journal.current.has(l.id) || seenIds.has(l.id)) return false;
      seenIds.add(l.id);
      return true;
    });
    if (!stored.length) return;
    const known = new Set<string>();
    for (const t of state.turns) {
      const u = (t as { uuid?: string }).uuid;
      if (u) known.add(u);
    }
    for (const m of state.inbox) if (m.uuid) known.add(m.uuid);
    // An id seen ONLY as a CLI receipt (`command_lifecycle`, the `isReplay`
    // echo) is known too: the turn row can carry another uuid, and a landed
    // line must not be sent again.
    for (const u of state.taken ?? []) known.add(u);
    const { resend, drop } = splitPending(stored, known);
    if (drop.length) {
      const keep = loadPending(sid).filter((l) => !drop.some((d) => d.id === l.id));
      savePending(sid, keep);
    }
    // The storage copy is superseded by the in-memory journal entry
    // `dispatchSend` writes for each re-sent line.
    // ALL of them are journalled before the first goes out: each write rewrites
    // the session's whole list, and a reload in between must not lose the rest.
    for (const l of resend) journalAdd(l.id, l.text, l.hold);
    const heldBack: OutboxEntry<OutboxPayload>[] = [];
    for (const l of resend) {
      if (l.hold) {
        // Still held: back in the outbox with its bubble, waiting for the
        // session to be done — never a follow-up into a live run.
        const id = `o${++outboxSeq.current}`;
        const bubble = controller.postOptimisticUser(l.text, "held");
        heldBack.push({
          id,
          text: l.text,
          hold: true,
          payload: { opts: { clientId: l.id }, bubble, entryId: id, taken: NO_TAKEN },
        });
        continue;
      }
      dispatchSend(l.text, { clientId: l.id }, controller.getState().status !== "idle");
    }
    if (heldBack.length) {
      setOutbox([...outboxRef.current, ...heldBack]);
      // The drain's own gate decides: a live run, a queue it still holds or an
      // unsettled restore keeps them held until the session is done.
      drainRef.current();
    }
  }, [state.sessionId, state.historyLoading, state.adopting, state.turns, state.inbox, state.taken, controller, dispatchSend, journalAdd, setOutbox]);
  /**
   * PARKED PICTURES GO BACK TO THE TRAY when the outbox is emptied by a
   * navigation (Bugbot 4121249270): Back and Open session used to drop the
   * entries with the pictures still on them — never returned, never revoked.
   * The words follow Back's own rule for the box (stranded, gone); the pictures
   * are the reader's files and come back as chips, exactly as a refused send's
   * do.
   */
  const emptyOutbox = useCallback(() => {
    const items = outboxRef.current.flatMap((e) => e.payload.taken.items);
    if (items.length) attachBack.current?.(items);
    for (const e of outboxRef.current) if (e.payload.opts.clientId) journalDrop(e.payload.opts.clientId);
    setOutbox([]);
  }, [setOutbox, journalDrop]);

  /**
   * ↑ IN AN EMPTY BOX, and a click on a queued bubble: the line comes back to
   * edit — Claude Code's own ↑ ("Press up to edit queued messages"). The
   * newest one by default, the named one on a click. Its bubble goes, and its
   * pictures return to the tray. Answers the words for the composer to set.
   */
  const pullOutbox = useCallback(
    (id?: string): string | null => {
      const got = id ? takeById(outboxRef.current, id) : popNewest(outboxRef.current);
      if (!got.entry) return null;
      setOutbox(got.rest);
      if (got.entry.payload.opts.clientId) journalDrop(got.entry.payload.opts.clientId);
      const { bubble, taken } = got.entry.payload;
      if (bubble) controller.dropOptimisticUser(bubble);
      if (taken.items.length) attachBack.current?.(taken.items);
      return got.entry.text;
    },
    [controller, setOutbox, journalDrop],
  );
  /** The composer's ↑: newest line back into the box. */
  const onPullQueued = useCallback((): string | null => pullOutbox(), [pullOutbox]);
  /** …and past the outbox, the newest line the run itself holds. Its words
   *  arrive after a round trip, so they go through the restore seat: into an
   *  empty box, or appended under whatever was typed meanwhile. */
  const onUnqueue = useCallback(() => {
    const epoch = paneEpoch.current;
    const key = chatDraftKey(controller.getState().sessionId || params.get("session_id") || null, file || "");
    void controller.unqueueNewest().then(async (text) => {
      if (text === null) return;
      if (paneEpoch.current === epoch) {
        strandSeq.current += 1;
        setStranded({ text, seq: strandSeq.current });
        return;
      }
      // The reader moved to another chat during the round trip. The words
      // belong to the chat they were typed in: they join its saved draft, the
      // way a breakout's send-back does with no composer mounted, and come
      // back in its box on return. A failed read writes nothing over it.
      const existing = await fetchChatDraft(key);
      if (existing === undefined) return;
      const prior = existing?.text ?? "";
      await saveChatDraft(key, prior.trim() ? `${prior}\n\n${text}` : text, existing?.attachments ?? []);
    });
  }, [controller, params, file]);
  /** A click on a queued / not-sent bubble (Transcript `onPullPending`): the
   *  line goes back through the restore seat — into an empty box, or appended
   *  under live typing on this one deliberate press. */
  const onPullPending = useCallback(
    (bubbleKey: string) => {
      const entry = outboxRef.current.find((e) => e.payload.bubble === bubbleKey);
      if (!entry) return;
      const text = pullOutbox(entry.id);
      if (text === null) return;
      strandSeq.current += 1;
      setStranded({ text, seq: strandSeq.current });
    },
    [pullOutbox],
  );

  /** "Fork from here" (Transcript `onFork`): the controller parks that turn and
   *  everything after it, and the words go back through the same restore seat a
   *  pulled bubble uses. Nothing happens when the controller refuses (a run is
   *  active, not a Claude chat). */
  const onFork = useCallback(
    (turnKey: string) => {
      const text = controller.beginFork(turnKey);
      if (text === null) return;
      strandSeq.current += 1;
      setStranded({ text, seq: strandSeq.current });
    },
    [controller],
  );

  /** SEND BACK lands here: a breakout card's summary arrives as a window event
   *  addressed to this chat's session + folder, and goes through the same seat a
   *  stranded line uses (appended to what the reader has typed, draft in step). */
  useEffect(() => {
    if (props.breakout) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent<ComposerDraftDetail>).detail;
      if (!d || !d.text) return;
      const sid = controller.getState().sessionId || params.get("session_id") || "";
      // A chat with no session yet takes a draft addressed to none for its own folder (an expert's Overview
      // question before its first message).
      if (d.sessionId !== sid || !d.file || d.file !== file) return;
      strandSeq.current += 1;
      setStranded({ text: d.text, seq: strandSeq.current });
      // Handled: the breakout must not also write the persisted draft.
      e.preventDefault();
    };
    window.addEventListener(COMPOSER_DRAFT_EVENT, on);
    return () => window.removeEventListener(COMPOSER_DRAFT_EVENT, on);
  }, [props.breakout, controller, params, file]);

  /** A breakout card reads this chat's session + transcript through
   *  `onBreakoutState` (Send back builds its draft from it). */
  const { onBreakoutState } = props;
  /** Set once `onFollowUp` exists (it is defined further down this body). */
  const breakoutSendRef = useRef<((text: string) => void) | null>(null);
  useEffect(() => {
    if (props.breakout && onBreakoutState) {
      onBreakoutState({
        sessionId: state.sessionId || "",
        turns: state.turns,
        // Closing a card mid-run must end the run (it is the card's own research run).
        running: state.status !== "idle",
        stop: () => void sharedRef.current.stop(),
        send: (text: string) => breakoutSendRef.current?.(text),
      });
    }
  }, [props.breakout, onBreakoutState, controller, state.sessionId, state.turns, state.status]);

  /** The title this chat's header names it by, for the breakout chip. Written
   *  where the header's task row is read. */
  const breakoutTitle = useRef<string | undefined>(undefined);
  /** Open a breakout seeded with the turns under `keys`. Unlike the fork it is
   *  allowed while a run is active: the breakout is its own session. */
  const breakoutCwdRef = useRef<string | undefined>(undefined);
  const openBreakoutFor = useCallback(
    (keys: readonly string[], prompt?: string, expert?: BreakoutExpert) => {
      const st = controller.getState();
      const sid = st.sessionId || params.get("session_id") || "";
      if (!props.onBreakout || !sid || !file) return;
      const context = buildBreakoutContext(st.turns, keys, breakoutTitle.current);
      if (!context.count) return;
      props.onBreakout({
        sessionId: sid,
        file,
        ...(breakoutCwdRef.current ? { cwd: breakoutCwdRef.current } : {}),
        context,
        forkKey: [...keys].sort().join("|"),
        ...(prompt?.trim() ? { prompt: prompt.trim() } : {}),
        ...(expert ? { expert } : {}),
      });
    },
    [controller, params, file, props.onBreakout],
  );
  /** Breakout pick mode: the top-bar button turns it on, Escape, Start, Cancel,
   *  the button again and a session change turn it off. */
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  /** The composer's submit, for the selection bar's Start (it owns the typed words). */
  const pickStartRef = useRef<(() => void) | null>(null);
  pickingRef.current = picking;
  /** The turns picked for the next breakout (whole exchanges). */
  const [pickedKeys, setBreakoutSel] = useState<ReadonlySet<string>>(new Set());
  /** The pick bar's "With": the expert the breakout runs with, or none. */
  const [withExpert, setWithExpert] = useState<BreakoutExpert>();
  // Only keys of turns still on screen count: a re-keyed transcript or another
  // session leaves the old keys behind, and they must not size the selection
  // or reach the context.
  const breakoutSel = useMemo(() => liveKeys(state.turns, pickedKeys), [pickedKeys, state.turns]);
  useEffect(() => {
    setPicking(false);
    setBreakoutSel((sel) => (sel.size ? new Set() : sel));
  }, [state.sessionId]);
  /** A click on an exchange in pick mode toggles all of its turns. */
  const onPickTurn = useCallback(
    (turnKey: string) => {
      const pair = exchangeKeys(controller.getState().turns, turnKey);
      setBreakoutSel((sel) => {
        const next = new Set(sel);
        if (pair.every((k) => sel.has(k))) for (const k of pair) next.delete(k);
        else for (const k of pair) next.add(k);
        return next;
      });
    },
    [controller],
  );
  /** Right-click on a message: pick mode opens with THAT exchange picked (or,
   *  already picking, the exchange toggles). False leaves the native menu: not
   *  under the gate, or the exchange is still streaming or pending. */
  const gateRef = useRef(false);
  const onContextTurn = useCallback(
    (turnKey: string): boolean => {
      if (!gateRef.current) return false;
      const turns = controller.getState().turns;
      if (pickPlan(turns, new Set(), () => {}).get(turnKey)?.locked !== false) return false;
      if (pickingRef.current) {
        onPickTurn(turnKey);
        return true;
      }
      setBreakoutSel(new Set(exchangeKeys(turns, turnKey)));
      setPicking(true);
      return true;
    },
    [controller, onPickTurn],
  );
  const pickProp = useMemo(
    () => (picking ? { keys: breakoutSel, onToggle: onPickTurn } : undefined),
    [picking, breakoutSel, onPickTurn],
  );

  /**
   * HOLD UNTIL DONE — Ctrl+Enter while a run is live (D1462): the line is NOT
   * written into the run. It waits in the outbox as a held line (bubble tag
   * "queued until this turn is done") until the turn is over and every ordinary
   * line ahead of it has been sent and answered, then goes as its own turn;
   * several go one per turn, in typed order (`shiftOldestSendable`, the drain).
   */
  const onSendHeld = useCallback(
    (text: string) => {
      const bubble = text ? controller.postOptimisticUser(text, "held") : "";
      const took = trayTakenRef.current || !sendBusy.current;
      const entryId = `o${++outboxSeq.current}`;
      const clientId = text ? newClientId() : "";
      if (clientId) journalAdd(clientId, text, true);
      setOutbox(
        pushBack(outboxRef.current, {
          id: entryId,
          text,
          hold: true,
          payload: {
            opts: {
              model: defaults.model,
              effort: defaults.effort,
              permission: defaults.permission,
              ...(clientId ? { clientId } : {}),
            },
            bubble,
            entryId,
            taken: took ? takeAttachments() : NO_TAKEN,
            ...(took ? {} : { takeLater: true }),
          },
        }),
      );
      drainRef.current();
    },
    [controller, takeAttachments, setOutbox, defaults.model, defaults.effort, defaults.permission, journalAdd],
  );

  const rc = useRemoteControl(state.sessionId ?? "", file ?? "", () => {
    if (state.sessionId) void controller.refreshHistory(state.sessionId);
  });
  const rcAsk = rc.ask;
  const rcOn = rc.view.state !== "off";
  const rcLive = rc.view.state === "active";
  const rcSayRaw = rc.say;
  const rcSay = useMemo(
    () =>
      rcLive
        ? (text: string) => {
            if (attach.items.length > 0 || ann.hasSendable()) {
              notify({ title: "Pictures and notes can't go through Remote Control yet", tone: "error" });
              strand(text);
              return;
            }
            void rcSayRaw(text).then((sent) => {
              if (!sent) strand(text);
            });
          }
        : null,
    [rcLive, rcSayRaw, attach.items.length, ann, strand],
  );
  const rcConnecting = rc.view.state === "starting";
  /**
   * A LINE SENT WHILE AN APPROVAL OR PLAN IS OPEN (D1583, after T3 Code's
   * `useComposerSend`): `composerCardRoute` says what it does — a plan first in
   * line takes it as its feedback, any other approval is declined (all of them
   * on screen) and the line goes on as a message. A question never comes here:
   * it owns the box, and Enter there is the card's (`boxAnswer`). Null: an
   * ordinary send. Read at the moment of the send, off the controller, so
   * every surface of this chat (pane, popover, rail card, panel) routes the
   * same line the same way; a card the typing guard holds is not on screen to
   * the box, and is left alone.
   */
  const cardRouteFor = useCallback(
    (text: string) => {
      if (!inChat) return null;
      return composerCardRoute(controller.getState().permissions, text, {
        hasAttachments: attach.items.length > 0 || ann.hasSendable(),
        isCommand: !!classifyCommand(text.trim()),
        held: guardHeld.current,
      });
    },
    [inChat, controller, attach.items.length, ann],
  );
  /** Carry out `cardRouteFor`'s answer (`runComposerCardRoute`). True when the
   *  card took the line, and the caller sends nothing itself; `send` is the
   *  caller's own road, for a decline whose line goes on as a message. */
  const toOpenCard = useCallback(
    (text: string, opts: SendOptions): boolean => {
      const route = cardRouteFor(text);
      if (!route) return false;
      const send = (followUp: boolean) =>
        // `orStart`: the status the route read is the one from before the
        // decide (only a poll moves it), so the run may have ended on this very
        // deny — the line then opens a fresh turn instead of coming back "no
        // run to attach", and nothing typed is lost either way.
        dispatchSend(text, followUp ? { ...opts, orStart: true } : opts, followUp);
      const notice = (title: string, tone: "info" | "error" = "error") => notify({ title, tone });
      const focusCard = (id: string) => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-perm-id]"))) {
          if (el.dataset.permId === id) el.querySelector("input")?.focus();
        }
      };
      void runComposerCardRoute(route, text, { controller, strand, notice, focusCard, send });
      return true;
    },
    [cardRouteFor, controller, strand, dispatchSend],
  );
  const onSend = useCallback(
    (text: string, opts: SendOptions) => {
      if (rcSay) return rcSay(text);
      if (toOpenCard(text, opts)) return;
      // OPTIMISTIC, and synchronously BEFORE the dispatch — exactly where T puts
      // it (`enterChat()` in the landing form's own `onsubmit`, T:17935, one line
      // ahead of its `sendMessage(message)`). `inChat` is `entered ||
      // !!state.sessionId` and nothing on this path set `entered`, so the
      // landing stayed up until a POLL reported a session id: one `start`
      // round-trip plus a 400 ms lap, which is the 1-2 s stall the QA measured
      // against :1777.
      //
      // A REFUSED START DOES NOT COME BACK HERE, and T's `enterChat()` is
      // equally one-way: its rollback (T:16693-16720) drops the bubble and posts
      // the failure INTO the chat, where the reader stays to read it. Back is
      // the way out, the same as for a run that started and then failed.
      setEntered(true);
      dispatchSend(text, opts, false);
    },
    [dispatchSend, rcSay, toOpenCard],
  );
  /** A follow-up into the live run. Remote Control takes the words either way. */
  const onFollowUp = useCallback(
    (text: string) => {
      if (rcSay) return rcSay(text);
      const opts = { model: defaults.model, effort: defaults.effort, permission: defaults.permission };
      if (toOpenCard(text, opts)) return;
      dispatchSend(text, opts, true);
    },
    [dispatchSend, defaults.model, defaults.effort, defaults.permission, rcSay, toOpenCard],
  );
  // SEND BACK routes like the composer: a fresh turn when the chat is idle (the
  // card only offers it once the breakout has stopped, so there is no run to
  // follow up into), a follow-up when a run is live.
  breakoutSendRef.current = (text: string) => {
    if (controller.getState().status === "idle") {
      onSend(text, { model: defaults.model, effort: defaults.effort, permission: defaults.permission });
    } else {
      onFollowUp(text);
    }
  };
  /**
   * CTRL+X WITH WORDS: Claude Code's send-now. The line goes in behind
   * whatever is queued, as an ordinary follow-up, and ONE interrupt follows once
   * they have all landed (`settleSendNow`): it ends the MAIN agent's turn, and
   * the CLI runs every queued line next. Background subagents, Bash and
   * Monitors keep running and the run is not stopped. The intent survives a
   * busy door: a parked line drains first, then the interrupt goes.
   */
  const onSendNow = useCallback(
    (text: string) => {
      // A line an open card takes is an answer, not a send-now: no interrupt
      // follows it (the card is what the run is waiting on).
      if (!rcSay && !cardRouteFor(text)) sendNowOwed.current = true;
      onFollowUp(text);
    },
    [onFollowUp, rcSay, cardRouteFor],
  );
  /**
   * STOP MEANS STOP, THE OUTBOX INCLUDED (Akshil's R2-12 rule, kept over Claude
   * Code's own Esc, which lets the queue run on). A line parked behind the
   * stopped send would otherwise drain the instant the latch opened and start
   * a turn the reader has just asked not to have. It stays on screen as "not
   * sent" — theirs to pull back (↑ or a click) and resend, never dropped.
   */
  const stopOutbox = useCallback(() => {
    if (outboxRef.current.some((e) => !e.notSent)) {
      const next = outboxRef.current.map((e) => {
        if (e.notSent) return e;
        // "Not sent" is the reader's to resend: a reload must not do it for them.
        if (e.payload.opts.clientId) journalDrop(e.payload.opts.clientId);
        if (e.payload.bubble) controller.setOptimisticPending(e.payload.bubble, "notSent");
        return { ...e, notSent: true as const };
      });
      setOutbox(next);
    }
    // …AND THE LINE THE DRAIN IS HOLDING RIGHT NOW (Bugbot 4122227255): it is
    // on neither list yet, so it is named here and `dispatchSend` puts it back
    // as "not sent" before the controller ever sees it.
    for (const id of dispatching.current) cancelledDispatch.current.add(id);
  }, [controller, setOutbox, journalDrop]);
  stopOutboxRef.current = stopOutbox;
  // STOP IS FOR EVERY WINDOW ON THIS CHAT: the run is shared, so each seat's
  // outbox parks with it (`onStopping`, this one's `stopOutbox` among them) —
  // a line parked in another window would otherwise drain the moment the run
  // went idle and start the turn the reader just stopped (CodeRabbit, PR #2219).
  const onStop = useCallback(() => {
    void sharedRef.current.stop();
  }, []);
  /**
   * CTRL+X WITH AN EMPTY BOX (or a click on the queued bubble): send the lines
   * that are waiting NOW, the way a typed Ctrl+X does — never Stop, which ends
   * background subagents too. Lines the outbox still holds drain as ordinary
   * follow-ups, then the single `send_now` interrupt goes out.
   */
  const onSendQueuedNow = useCallback(() => {
    sendNowOwed.current = true;
    drainRef.current();
  }, []);
  /**
   * `sched.reset` — declared HERE, ahead of the hook that fills it, because
   * `onBack` is one of its two callers and is itself declared before the PR4
   * block below. A ref rather than the value: both callers are gestures, so
   * they read it when pressed and neither needs re-binding for a new identity.
   */
  const schedReset = useRef<() => void>(() => {});
  /**
   * THE PAGE NOTES GO WITH THE CHAT THEY WERE MADE IN (SPEC §56 WS-55, D1568;
   * review, PR #2616). Every hop below keeps this mount, its params store and
   * its annotation store, and the notes live in that store's `annotations`
   * param — so a Leave on ← Chats or a recent row left chat A's notes as the
   * next chat's chips, tab counts and next send. Foreign posture only: a
   * page's own pane marks its own page, whichever chat is on it.
   */
  const leaveNotes = useCallback(() => {
    const a = annRef.current;
    if (!foreign || !a) return;
    chatNotes.leave(notesChat(), a.stow(), params);
  }, [foreign, chatNotes, notesChat, params]);
  const enterNotes = useCallback(
    (sessionId: string) => {
      const a = annRef.current;
      if (!foreign || !a) return;
      chatNotes.enter(notesKey(sessionId), params);
      a.reload();
    },
    [foreign, chatNotes, params, notesKey],
  );
  // A CHAT LEFT IN PLACE ON ANOTHER MOUNT, REOPENED HERE (review, PR #2616):
  // A's mount moved on to B, so a host door back to A mounts A anew — its
  // notes are in the page's keep, and come back as they would in place.
  useEffect(() => {
    const a = annRef.current;
    const key = notesChat();
    if (!foreign || !a || !chatNotes.held().includes(key)) return;
    chatNotes.enter(key, params);
    a.reload();
  }, [foreign, chatNotes, notesChat, params]);
  /**
   * THE TWO HOPS THAT REPLACE WHAT IS ON SCREEN WITHOUT PUSHING A URL.
   *
   * Back to the landing and opening another session both swap the conversation
   * inside this pane, so `navigate` never runs and the composer's leave guard is
   * never consulted — and the composer does not autosave, so its unsent text
   * would simply be gone. They ask the same question the router asks
   * (`confirmLeave`, platform/lib/router.ts): the dialog is the composer's own,
   * and a `false` is the reader saying "stay".
   *
   * THE HOP IS A SEPARATE FUNCTION (`backNow`, `openSessionNow`) rather than a
   * branch inside the handler: a question answered with Cancel must leave the
   * chat exactly as it was, so nothing the hop does may run before the answer.
   */
  const backNow = useCallback(() => {
    // A fresh transcript is a fresh card policy: an override from the
    // conversation that WAS on screen must not leak a card open in one the user
    // has never touched (ui/cardPolicy.ts).
    resetCardPolicy(cardPolicy);
    // The page notes go with the chat being left, read before the swap moves
    // the ids (`leaveNotes`).
    leaveNotes();
    // WAS THERE A TURN IN FLIGHT? Asked before `newChat` empties the state that
    // knows. A queued send counts: its transcript write has not happened yet
    // either — and so does a send that is INSIDE the `sending` gate with no run
    // id yet, which is the exact window these extra looks exist to cover (a
    // brand-new session's transcript appears only once the CLI has written its
    // first rows). `isBusy()` is `activeRun || sending`, which is the half
    // `ChatState` cannot see (Bugbot, this batch).
    const s = controller.getState();
    setLeftLive(
      controller.isBusy() ||
        s.status === "running" ||
        !!s.runId ||
        s.queued.length > 0,
    );
    // AND A FRESH SCHEDULE. `newChat` puts `transcriptGen` back to 0, and the
    // reset effect below skips gen 0 by construction (a mount must not
    // re-baseline the poller) — so Back alone left the block that belonged to
    // the conversation just closed standing over the landing composer until the
    // next 15 s tick. Called directly, the way `openSession` gets it from the
    // generation bump (Bugbot PR #1075).
    schedReset.current();
    // BACK LEAVES THE SHARED CHAT, it does not empty it: every other window on
    // this conversation keeps it. This mount takes a fresh private chat and
    // empties THAT (its `newChat` clears `session_id`/`run` through the
    // mirror, with its own history rule).
    //
    // THE IDS LEAVE THIS MOUNT'S STORE FIRST, while no mirror is up: the fresh
    // chat has none for its `newChat` to clear, so nothing would carry the
    // clearing down and the stale `session_id` left here would swap this
    // mount straight back (the watcher above). `session_id` with a bare set —
    // newChat's own history rule: going home is a place the reader navigated
    // to — `run` with "replace".
    const home =
      sharedRef.current.key === null && sharedRef.current.controller === controller
        ? controller
        : swapShared(null, {}, sharedFile.current, () => {
            if (params.get("session_id")) params.set({ session_id: null });
            params.set({ run: null }, { history: "replace" });
          }).controller;
    home.newChat();
    setEntered(false);
    // AND THE STRANDED TEXT GOES WITH THE CONVERSATION IT WAS TYPED IN. It was
    // never cleared, and `card.restore` reaches the LANDING's composer as well
    // as the chat's — so words typed for session A sat one Enter away from
    // opening a brand-new conversation, and the per-instance delivery ledger
    // (`Composer`'s `delivered`) restarts on the Home/chat remount, so every
    // Back appended them again.
    setStranded(null);
    // …AND THE OUTBOX. Its bubbles sit in the transcript being emptied, and a
    // parked line belongs to the conversation it was typed into. Its pictures
    // come back to the tray (`emptyOutbox`).
    emptyOutbox();
    // …AND SO DO THE QUEUED CHIPS AND THE LEADER THEY NAME. Both are memories of
    // the messages that were ON SCREEN: the chips sit under a transcript that is
    // being emptied, and the leader would file the next chat's first line under
    // a task it has nothing to do with. The leader especially, now that a chat
    // ADOPTS the session its leader's run opens — left standing it would pull
    // the reader back into the conversation they just left, on the next poll.
    // The entries themselves are untouched; the Tasks page is where they live.
    setWaitingSeeds([]);
    setAdmitAhead(null);
    setAdmitTaskId("");
    // …and the deletions with them: both are memories of the rows that were on
    // this screen, and the next conversation's waiting messages are its own.
    setDroppedEntries(NO_DROPPED);
    paneEpoch.current += 1;
    // …AND THE PROMOTION CLAIM (Bugbot, PR #1124). `claimedNext` reads as true
    // until `recGen` moves, so a claim left standing here would paint
    // `queue_priority` on the NEXT conversation's waiting card until that row
    // re-read. Nothing in this pane SETS it since 2026-09-21 (Run next is gone
    // and Force start claims no spot — it leaves the line), and it is still
    // cleared here because the row it reads is the server's.
    setNextClaim(null);
    leader.forget();
    // AND THE DOOR THIS PANE CAME IN BY. `?queued=` names the conversation that
    // is being left; carried into the next one it would re-adopt the leader the
    // line above just forgot, on the first render after it.
    params.set({ [QUEUED_PARAM]: null }, { history: "replace" });
    // The home's own notes, if this mount left it with some.
    enterNotes("");
    // (#1124 also cleared a LANDING FILL and a CARET REQUEST here. Neither
    // exists on this branch: a draft row's press opens the Tasks card on its
    // own record rather than pouring the words into the landing's composer
    // (design-drafts-one-record.md §1), so there is no fill to strand and no
    // one-gesture focus counter to spend.)
  }, [controller, swapShared, cardPolicy, leader, params, leaveNotes, enterNotes]);
  /** THE CHAT'S OWN DOORS ASK FIRST (← and a session opened from this pane):
   *  this chat's question when it holds something — unsent lines (owner,
   *  2026-12-17: "wait or discard"), or a round / notes — else the router's
   *  guard as before. A Discard marks the sends still on their way, so their
   *  late answers send and file nothing (`discardedSends`); the parked lines
   *  go with the outbox the hop empties. Set below, beside the question. */
  const askLeave = useRef<() => Promise<boolean>>(() => confirmLeave());
  /** THE CHAT'S OWN HOME (`taskHomeTarget`), when the side panel's chat
   *  stands on another file than it — an app's folder chat runs on its entry
   *  page, a canvas node's on the clone. Set at render, off the head's row. */
  const backHome = useRef<{ path: string; backend: string } | null>(null);
  const onBack = useCallback(() => {
    void askLeave.current().then((ok) => {
      if (ok) backNow();
    });
  }, [backNow]);
  /** THE ← BUTTON ITSELF (the head's and the strip's "← Chats"), and a web
   *  chat's Archive (D1797); not the other roads `onBack` serves (any other
   *  Archive, `/clear`, a cancelled queue). */
  const onBackPress = useCallback(() => {
    // ← LANDS ON THE CHAT'S OWN HOME, NOT THE FILE IT RAN ON, NOR THE LEFT
    // TAB'S (D1718; Akshil, 2026-12-19: "back button goes to the home of the
    // chat not the left tab"): that home is another panel view, opened as a
    // rail switch opens one — the chat stays kept behind it (panel-chats), so
    // its unsent words stay with it and browser Back returns to it, and the
    // host asks the leave question a switch asks (`confirmLeave`).
    const home = backHome.current;
    if (!home) return onBack();
    // The chat's agent comes along, as the in-place Back keeps it.
    const backend = params.get("backend") || home.backend;
    onNavigate(paneChatUrl(home.path, "") + (backend ? "&backend=" + encodeURIComponent(backend) : ""));
  }, [onBack, onNavigate, params]);
  /**
   * LEAVING THIS CONVERSATION FOR ANOTHER ONE — every road that does it: a
   * session opened from this pane (`openSessionNow`) and a `session_id` the
   * mount's own store moved to (the swap watcher, Back/Forward or a host id).
   * What this mount holds for the chat being left goes with it; a line parked
   * for chat A must never drain into chat B (Bugbot, PR #2607).
   */
  const leaveForSession = useCallback(() => {
    resetCardPolicy(cardPolicy);
    // The page notes first, while the store still names the chat being left.
    leaveNotes();
    walkGen.current.now += 1;
    setWalkFailed(null);
    setEntered(true);
    // Same rule as Back: a hand-back belongs to the conversation it was typed
    // in, and this is a different one — and so do the queued chips, which sit
    // under a transcript that is about to be replaced.
    setStranded(null);
    emptyOutbox();
    setWaitingSeeds([]);
    setAdmitAhead(null);
    setAdmitTaskId("");
    setDroppedEntries(NO_DROPPED);
    setNextClaim(null);
    paneEpoch.current += 1;
    // …and the LEADER, same as Back: `leaderId` reads `leader.peek()` before
    // it reads the session, so a leader left behind here would keep drawing
    // (and acting on) the previous chat's waiting rows under the new
    // transcript until something else re-rendered (Bugbot, d9f041e11).
    leader.forget();
    params.set({ [QUEUED_PARAM]: null }, { history: "replace" });
  }, [cardPolicy, leader, params, leaveNotes]);
  leaveRef.current = leaveForSession;
  enterRef.current = enterNotes;
  const openSessionNow = useCallback(
    (sessionId: string) => {
      leaveForSession();
      // ANOTHER CONVERSATION IS ANOTHER SHARED CHAT: join the one already open
      // on it (another window), or start one — never re-point the chat this
      // mount shares with others. The `run` this mount's store holds is the
      // conversation being left's, so it is dropped before the mirror is up;
      // `openSession` then writes the new `session_id` with its own history
      // rule, and the mirror carries it out.
      //
      // THE BACK ENTRY: `session_id` is written HERE with a bare set (the
      // store pushes on a gesture, run-controller `setParam`'s contract) before
      // the mirror is up — on the join road the mirror would otherwise copy it
      // in with "replace" and the pane would lose the entry.
      const cur = sharedRef.current;
      const next =
        cur.key === sessionId
          ? cur
          : swapShared(sessionId, { session_id: sessionId }, sharedFile.current, () => {
              params.set({ run: null }, { history: "replace" });
              params.set({ session_id: sessionId });
            });
      enterNotes(sessionId);
      // JOINED a chat another window has on screen (or is loading): nothing
      // to open. A failed restore there is retried (`sessionShown`).
      if (next !== cur && sessionShown(next.controller, sessionId)) return;
      void next.controller.openSession(sessionId, { backend: sessionSeed(sessionId)?.backend || "" });
    },
    [swapShared, leaveForSession, params, enterNotes],
  );
  const onOpenSession = useCallback(
    (sessionId: string) => {
      void askLeave.current().then((ok) => {
        if (ok) openSessionNow(sessionId);
      });
    },
    [openSessionNow],
  );

  // ── SLASH COMMANDS (SPEC C-1/C-3) ──────────────────────────────────────────
  //
  // The folder's list, fetched per `_file` and again when a poll says it moved.
  // PER AGENT (D11): the session's own menu, or the Agent pill's for a new
  // chat — so a Copilot chat never offers Claude's commands, and a pill flip
  // re-asks.
  const { commands: slashCommands, refetch: refetchCommands } = useSlashCommands(file, undefined, {
    sessionId: state.sessionId || "",
    backend: chatBackend,
  });
  commandsChanged.current = refetchCommands;
  // The worktree menu's `/worktree` requests (`ui/WorktreeMenu`).
  const wtSeq = useRef(0);
  const [wtRequest, setWtRequest] = useState<WorktreeRequest | null>(null);
  // ANY TARGET THE PANE HAS NAMED — a folder OR a file inside a repo (user
  // feedback, 2026-10-14: a file chat must offer the same worktrees). The
  // menu's own list answers "is this a repo"; `worktreeReady` carries it.
  const worktreeTarget = worktreeMenuTarget(file, pane.noun);
  /** A worktree menu is MOUNTED and has said this folder is in a repo
   *  (`WorktreeMenu.onReady`). Compact mounts none, and a peek only with `headerInPeek`; a non-repo says false. */
  const worktreeReady = useRef(false);
  const onWorktreeReady = useCallback((isRepo: boolean) => {
    worktreeReady.current = isRepo;
  }, []);
  // THE STRIP LISTS ONLY WHAT THE TRANSCRIPT DOESN'T: a task whose call the live
  // row already draws as running is left out (one running indicator).
  const stripTasks = useMemo(() => stripTasksFor(state.tasks, state.turns, state.status), [state.tasks, state.turns, state.status]);
  // THE TASKS PANEL'S OPEN BIT (SPEC T-5): collapsed by default, toggled by its
  // own head and by `/tasks`, per run/conversation and in memory only
  // (`useTasksOpen`, `tasksPanelScope`): a new scope starts collapsed.
  // The host's `onToggleTasks` still hears `/tasks`.
  const [tasksOpen, toggleTasksPanel] = useTasksOpen(
    tasksPanelScope({
      lastRunId: state.lastRunId,
      tasksRunId: state.tasksRunId,
      sessionId: state.sessionId,
      transcriptGen: state.transcriptGen,
    }),
  );
  const hostToggleTasks = props.onToggleTasks;
  const onToggleTasks = useCallback(() => {
    toggleTasksPanel();
    hostToggleTasks?.();
  }, [toggleTasksPanel, hostToggleTasks]);
  const setModelPick = defaults.setModel;
  const setEffortPick = defaults.setEffort;
  /** A local command from the composer. `false` = refused (bad argument), and
   *  the composer puts the words back. `/help` never arrives: it is the
   *  composer's own menu. */
  const onLocalCommand = useCallback(
    (cmd: ClassifiedCommand): boolean => {
      const plan = planLocalCommand(cmd, {
        backend: liveBackend.current,
        // `/effort` validates against the levels THIS model takes.
        model: defaults.model,
        worktreeReady: worktreeTarget && worktreeReady.current,
        hasSession: !!state.sessionId,
        ...(props.settingsFixed ? { settingsFixed: true } : {}),
      });
      if ("refuse" in plan) {
        // The words stay in the box (`false`), and the reader is told why.
        notify({ title: plan.refuse, tone: "info" });
        return false;
      }
      switch (plan.do) {
        case "clear":
          // A breakout has nowhere to go "back" to: its card is the only door.
          if (props.breakout) {
            notify({ title: "Breakout chats cannot be cleared; close the card instead", tone: "info" });
            return false;
          }
          if (props.onClear) {
            props.onClear();
            return true;
          }
          // THE SAME DOOR AS `← Chats`: a new conversation in this folder.
          onBack();
          return true;
        case "model":
          pickedHere.current.add("model");
          setModelPick(plan.value);
          return true;
        case "effort":
          pickedHere.current.add("effort");
          setEffortPick(plan.value);
          return true;
        case "worktree":
          wtSeq.current += 1;
          setWtRequest({ seq: wtSeq.current, ...(plan.name ? { name: plan.name } : {}) });
          return true;
        case "tasks":
          onToggleTasks();
          return true;
        case "remote-control":
          rcAsk(plan.name);
          return true;
      }
    },
    [onBack, setModelPick, setEffortPick, worktreeTarget, onToggleTasks, state.sessionId, rcAsk,
     defaults.model, props.breakout, props.onClear, props.settingsFixed],
  );
  /** SWITCHING WORKTREE IS OPENING THAT FOLDER'S CHAT, FRESH — the URL the Home
   *  lists open a folder chat on (`paneChatUrl`), with no session, through the
   *  same `onNavigate` (so the composer's leave guard is asked). */
  const onWorktreeSwitch = useCallback(
    (path: string) => onNavigate(paneChatUrl(path, "")),
    [onNavigate],
  );
  /**
   * A DRAFT ROW PRESSED — THE WORDS COME TO THE BOX (Akshil, 2026-09-15).
   *
   * Round 1 made both draft kinds doors: a chat draft entered the chat view, a
   * task draft left the app for the Tasks modal. Neither is what a press on a
   * list sitting under the landing's own composer should do. The row's whole
   * content is unsent words, that composer is where unsent words live, and the
   * reader is looking straight at it — so nothing navigates, nothing enters,
   * and no URL moves. The text lands in the box with the caret after it.
   *
   * THROUGH THE SAME SEAT STRANDED WORDS COME BACK ON (`restore`), with
   * `replace: true` (bug report, 2026-09-15): a row's whole content REPLACES
   * whatever the box held, it does not join onto it — "make sure text before
   * it in composer is cleaned and only draft text is there". Its own counter,
   * because the landing's composer and the chat's are two instances with two
   * delivery ledgers and a hand-back is not a draft press.
   *
   * THIS COMPOSER'S OWN ROW IS A FOCUS REQUEST AND NOTHING ELSE, checked
   * BEFORE anything is read (bug report, 2026-09-15). It is drawn as a row
   * only because it names the key this very box already autosaves under, so
   * pressing it is not a fill at all — replacing from a stale GET would throw
   * away anything typed since the box's own last write, which a request for
   * the keyboard must never do.
   *
   * A SECOND PRESS ON A ROW ALREADY MOVING IS IGNORED, not a second draft
   * (bug report, 2026-09-15: pressing the same row two or three times used to
   * mint a fresh `new:<file>` draft under the same words each time, because
   * nothing here waited for the first move to land or for the list to catch
   * up and drop the row). `movingKeys` guards the SOURCE key — this composer
   * has exactly one destination, so the source is the only side two presses
   * in flight together could disagree about.
   */
  const attachRef = useRef(attach);
  attachRef.current = attach;
  /**
   * PRESSING A DRAFT ROW OPENS THE NEW TASK CARD ON IT (Akshil, 2026-09-16).
   *
   * ONE OUTCOME NOW, and no writes at all: every draft row anywhere opens the
   * same card on the record it is listed under (`draftHref`). The row in THIS
   * composer's own folder used to be the exception — a request for the keyboard
   * rather than a navigation — which made one affordance mean two things
   * depending on where the reader happened to be standing. It is the same
   * record and the same card; the composer keeps autosaving the same key
   * behind it, so nothing is copied and nothing is minted.
   *
   * A SECOND PRESS IS THE SAME PRESS. There is nothing in flight to guard
   * against: two presses on one row are two requests for the same URL, and the
   * modal already keys itself on the draft it opens (shell/Scheduled), so the
   * second press finds the card it is asking for already up.
   */
  const onFillDraft = useCallback((task: Task) => {
    // AN UPCOMING TASK DRAFT IN THIS FOLDER IS HELD, NOT OPENED (Akshil,
    // 2026-09-17): it swaps into the composer, and the one that was there is
    // saved back to the list by the composer's own key change. ONE OF ANOTHER
    // FOLDER (a project below this one, D1819) opens its own card instead:
    // held here, its Send would run in this folder.
    if (isDraftTask(task) && task.draft_kind === "task" && task.draft_id && taskInPane(task, file)) {
      const key = taskDraftKey(task.draft_id);
      if (heldRef.current?.key === key) return;
      setHeld({ key, form: (task.form ?? null) as TaskDraftForm | null });
      return;
    }
    const href = draftHref(task);
    if (href) onNavigate(href);
  }, [onNavigate, file]);

  // T:16714 — one scroll to the tail after the turn has settled, which T runs
  // after the awaited pollLoop. `status` leaving "running" is that moment.
  //
  // THROUGH THE FOLLOW FLAG, not a raw write (Akshil 2026-10-19). T's
  // `scrollBottom()` here moved the reader whatever they were doing, and a
  // reader who had scrolled up to re-read the middle of a long reply was yanked
  // to the tail the moment the run ended — one of the "jumps to a different
  // place" in the report. The settle exists for the working line leaving
  // (the log gets SHORTER, which the follow's ResizeObserver answers only by
  // not moving), so a pinned reader is put back on the tail and a reader who
  // left it is left where they are. A finished run the reader was AWAY for is
  // the other case, and it stays unconditional in `useRepairScroll` below.
  const settled = state.status === "idle";
  const wasRunning = useRef(false);
  useEffect(() => {
    if (!settled) {
      wasRunning.current = true;
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    transcriptFollow.current?.();
  }, [settled]);

  // AND UNCONDITIONALLY AFTER A REPAIR (T:17851, P4-10) — the rule, and why it
  // has to be unconditional, live in `useRepairScroll`. Extracted so the
  // renderer half of P4-10 has a suite of its own (batch review, test gap 1):
  // the controller bumps the nonce, and this is what the nonce is FOR.
  useRepairScroll(state.repaired, rootRef);

  const controls = useMemo(
    () => ({
      model: defaults.model,
      effort: defaults.effort,
      permission: defaults.permission,
      setModel: (value: string) => {
        pickedHere.current.add("model");
        defaults.setModel(value);
      },
      setEffort: (value: string) => {
        pickedHere.current.add("effort");
        defaults.setEffort(value);
      },
      // The pill moves the param/record, AND a live run takes it now (no send).
      setPermission: (value: PermissionMode) => {
        pickedHere.current.add("permission");
        defaults.setPermission(value);
        void controller.applyPermission(value);
      },
      backend: defaults.backend,
      backendFixed: defaults.backendFixed,
      setBackend: (value: string) => {
        pickedHere.current.add("backend");
        defaults.setBackend(value);
      },
      ready: defaults.pillsReady,
    }),
    [defaults, controller],
  );

  const actions = useMemo(
    () => ({
      // Allowing a task's expert_breakout opens the breakout it asked for,
      // seeded with the task's last exchange, with its reason as the question,
      // once the allow has landed.
      decidePermission: (...a: Parameters<typeof controller.decidePermission>) => {
        return controller.decidePermission(...a).then(() => {
          // The row as the server answered (a held or failed decision is not an allow).
          const row = controller.getState().permissions.find((p) => p.id === a[0]);
          if (row?.tool !== EXPERT_BREAKOUT_TOOL || row.decision !== "allow" || row.queuedAhead !== undefined) return;
          const { expert, reason } = row.input as { expert?: string; reason?: string };
          // By id, or by name ignoring case and spacing, as the server's `store.find`.
          const key = (expert || "").split(/\s+/).filter(Boolean).join(" ");
          void listExperts().then((all) => {
            const s = all.find((x) => x.id === key || x.name.toLowerCase() === key.toLowerCase());
            const turns = controller.getState().turns;
            const last = turns[turns.length - 1];
            if (s && last) openBreakoutFor(exchangeKeys(turns, last.key), reason, { id: s.id, name: s.name, home: s.home, backend: s.backend, model: s.model, effort: s.effort });
          }, () => {});
        });
      },
      answerQuestion: controller.answerQuestion,
      answerSecret: controller.answerSecret,
      decidePlan: controller.decidePlan,
      dismissCard: controller.dismissCard,
      // Stop for every window on this chat (`onStop`'s road): another
      // window's parked lines must not drain into the turn just stopped.
      stopRun: () => sharedRef.current.stop(),
      addNote: controller.addNote,
      navigate: onNavigate,
    }),
    [controller, onNavigate, openBreakoutFor],
  );

  const name = file ? file.split(/[\\/]/).filter(Boolean).pop() || file : agentLabel(chatBackend);
  // The web tab a new chat here would start on (D1742): the home names its
  // site, not the profile folder's path.
  const homeWeb = !inChat && file ? webStartFor(props.newTaskHere, file) : null;
  // …and any home in a profile, tab or none (D1816): the profile's by its name
  // alone, a site's with its profile under it, neither with a path.
  const homeWebPlace = useWebPlace(!inChat ? file : null);
  // SUGGESTION PILLS (D1780; the web tab's quick actions of D1748 are this
  // row): in the panel's chat whose agent has the browser tools
  // (`hasBrowserTools`, D1765), with
  // browser profiles live, while this chat is on screen with a composer (not
  // a hidden seat, not a compact tile) — on the home and in a chat whose
  // folder is the web tab's profile (the page's pills; a start page's are a
  // new chat's), and on a new chat's home with no web tab (the person's
  // patterns).
  const chatWeb = file ? (homeWeb ?? webStartFor(props.newTaskHere, file)) : null;
  const profilesNow = useBrowserProfilesWhile(!!props.newTaskHere && hasBrowserTools(chatBackend));
  const assistOn = useBrowserAssist(); // "Assisted calls and suggested actions" off: no pills, no call block, nothing asked (D1815)
  const pillTarget =
    assistOn && !props.seatHidden && !compact && hasBrowserTools(chatBackend) && !!props.newTaskHere && !!profilesNow && profilesOn(profilesNow)
      ? pillTargetOf(chatWeb, !inChat)
      : null;
  const pillRead = () => (file ? pillTargetOf(webStartFor(props.newTaskHere, file), !inChat) : null);
  const { pills, questions: callQuestions, listening: callListening, hold: holdPills } = useSuggestionPills(pillTarget, pillRead);
  // ASK ABOUT THE CALL (D1800, D1802): while a tab on this chat's site
  // listens, the call's card (never the composer) takes a typed question to
  // its own breakout (a quiet "You asked" block), never into this chat.
  const callSite = pillTarget?.site ?? "";
  const canAskCall = callListening && !!callSite && !props.breakout;
  const askCall = useCallback(
    (text: string): Promise<string> => {
      const t = text.trim();
      if (!t || !callSite) return Promise.resolve("");
      const fail = (title: string) => {
        notify({ title, tone: "info" });
        return "";
      };
      return mutateJson<{ ok?: boolean; id?: string; error?: string }>("POST", "/api/browser/call-questions/ask", { site: callSite, text: t })
        .then((r) => (r && r.ok !== false ? (r.id ?? "") : fail(r?.error || "Could not ask that")))
        .catch(() => fail("Could not ask that"));
    },
    [callSite],
  );
  const pickPill = (p: Pill) => {
    notePillClick(pillTarget, p);
    card.onSend(p.prompt, { model: card.controls.model, effort: card.controls.effort, permission: card.controls.permission });
  };
  const running =
    state.status === "running" || state.status === "starting" || state.status === "stopping";
  // A CALL'S QUESTIONS (D1793): their own block above the pills, never mixed
  // into them, on the home and in a chat. Lookups run apart from this chat;
  // only what is handed to the chat waits for a running turn.
  // While the tab listens there is always one place to ask: the block's
  // "+ New question", or with no block yet the "Ask about this call…" row.
  const callBlock = () =>
    callQuestions.length || canAskCall ? (
      <CallQuestions
        questions={callQuestions}
        variant="panel"
        chatBusy={running || !!card.blocked || !!ann.locked || attach.items.length > 0}
        handoff={callHandoff}
        {...(canAskCall ? { ask: askCall } : {})}
      />
    ) : null;
  // What a call's question or breakout window hands to this chat (Add to
  // chat, a lookup the server sends back): one message, as typed. Stable, so
  // a window opened from here keeps a working hand-off (`card` is below).
  const callHandoffRef = useRef<(prompt: string) => void>(() => undefined);
  const callHandoff = useCallback((prompt: string) => callHandoffRef.current(prompt), []);
  // A PILL PRESSED ON THE TAB'S PAGE FOR THIS CHAT (D1784; platform/lib
  // pill-run): taken once this chat is on screen in the panel with its
  // history in — a fresh turn when idle, else a follow-up into the run.
  const pillRunRef = useRef<() => void>(() => undefined);
  pillRunRef.current = () => {
    if (props.seatHidden || compact || !props.newTaskHere || !state.sessionId || state.historyLoading || state.adopting) return;
    const prompt = takePillFollowUp(state.sessionId);
    if (!prompt) return;
    if (running) onFollowUp(prompt);
    else onSend(prompt, { model: card.controls.model, effort: card.controls.effort, permission: card.controls.permission });
  };
  useEffect(() => {
    pillRunRef.current();
  }, [state.sessionId, state.historyLoading, state.adopting, props.seatHidden]);
  useEffect(() => {
    const take = () => pillRunRef.current();
    window.addEventListener(PILL_RUN_EVENT, take);
    return () => window.removeEventListener(PILL_RUN_EVENT, take);
  }, []);
  // Worktrees are Claude's (§7 `worktrees`): no menu for an agent without them.
  const shownHint = shownWorktreeHint(state.worktreeHint, state.tasks, chatWorkdir(file, pane.noun) ?? undefined);
  // A breakout starts in the worktree the header chip names: only an absolute
  // path (an `enter` hint that carried just a name, or an `agent` hint, has none).
  breakoutCwdRef.current = breakoutCwdFor(shownHint);
  const worktreeMenu = worktreeTarget && agentCaps.worktrees ? (
    <WorktreeMenu
      key={file as string}
      file={file as string}
      onSwitch={onWorktreeSwitch}
      request={wtRequest}
      running={running}
      onReady={onWorktreeReady}
      {...(props.onWorktreeRemoved ? { onRemoved: props.onWorktreeRemoved } : {})}
    />
  ) : null;
  // The picker moves into the shared strip below the breakpoint: there is no
  // persistent left column to hang a bar on (`pickerHost`).
  const host = pickerHost(narrowView.narrow, pane.noPane, pane.decision?.leftModes.length ?? 0);
  const paneShown = !chatOnly && !pane.noPane;
  // IS THERE AN ANNOTATE TARGET — the one question the strip's visibility has
  // ever asked, and it is NOT a question about our layout.
  //
  // T's `annPollTarget` (T:8449-8465) resolves `annFrame` to the pane iframe in
  // the split layout OR, in CHAT_ONLY, to the host's marked frame
  // (`annMarkedFrame`, T:6113) — polled, because the mark moves with the host's
  // own mode switcher — and sets `hidden` on the three buttons off that one
  // fact. `#anncta:not(:has(#annbtn:not([hidden])))` then collapses the group.
  // So the ONLY state that hides them is "nothing to act on": a folder listing,
  // or a standalone mount with no pane.
  //
  // Native read `!chatOnly` instead, which is a question about the LAYOUT, and
  // so the hosted `?_side=claude` sidebar — where the app is on screen in the
  // middle column and `annotateTarget` hands us its frame — lost the whole row,
  // on the landing and in the transcript alike, while `:1777` kept all three
  // buttons on the same URL (measured: legacy `#anncta` 312x26 with
  // viewshot/annbtn/annrec all `hidden:false`; native rendered no `.c-anncta`
  // at all).
  //
  // `hostPane` is the polled answer to the second half and already lives above
  // (HOST_PANE_POLL_MS, T's tick), so this is the same OR that `hasPane` makes.
  const annTarget = paneShown || hostPane;
  // THE STRIP ITSELF IS NOT CONDITIONAL any more (P2-1): T's `#anntools` is
  // static markup and it holds the way out and the ⋮ as well as the three
  // preview seats, so the row stands in every layout and `annTarget` decides
  // only whether `AnnStrip` draws anything inside it. The view toggle and the
  // picker stay narrow-only in there (`pickerHost`).
  // PR3: the host pane's seats are gated on `ann.capable` at the `AnnStrip`
  // call site — the strip itself stands, the seats go ("absent beats dead").
  // T:7566 `annFitStrip` — the strip's words collapse to icons only when they
  // MEASURABLY do not fit (QA #2: at 1280px with a pane the chat column is
  // ~308px and the three full labels overflowed it by 8px).
  const stripRef = useFitStrip();
  // Where focus goes when the erase confirm closes, whichever way it closed
  // (T:13293, 13319-13321). It lived in the top bar with the menu; the menu is
  // in the shared strip now, so its seat is too.
  const kebabBtn = useRef<HTMLElement | null>(null);
  // The page must not stay on a transcript that no longer exists
  // (T:13348-13366); the menu has already dropped every cache keyed by it.
  const onErased = useCallback(() => {
    // THE MODE GOES BEFORE THE NAVIGATION (T:13371-13375), and T's own comment
    // says why: back-to-chats "REFUSES while a comment mode holds the reader
    // here (annNavLocked) — and a page must not stay on a transcript that no
    // longer exists (Bugbot, PR #1049). The notes were about a conversation
    // that is gone, so the mode is dropped first, the way its own discard path
    // drops it."
    //
    // T spells this as three lines — `if (annOn) annSetMode(false);
    // annBusyHold = false; annNavLock();` — and `machine.set(false)` is all
    // three here: it drops the settle's hold on its first line ("a disarm,
    // whoever asks […] releases the settle's hold") and ends in
    // `deps.onLock(locked())`, which is `annNavLock`. Unconditional, unlike
    // T's `if (annOn)`, because the lock can also be held by a settle the
    // reader has already left, and `set(false)` is the one door that clears
    // both.
    //
    // Without it, deleting the task left the mode running against a session
    // that no longer existed — pins over a pane whose conversation is gone,
    // and a nav lock refusing the very navigation that was meant to follow.
    ann.setMode(false);
    onBack();
  }, [ann, onBack]);

  // MEMOIZED, like the two callbacks below it: a fresh object per render defeats
  // every `React.memo` in the tree it is handed to, and this one is handed to
  // the composer AND the landing card.
  // ⌘V. `preventDefault` ONLY when a picture was actually found: this listener
  // sits on a box the user types in all day, and stealing an ordinary paste
  // would be a far worse bug than never having had the feature. A paste carrying
  // both an image and its alt text attaches the picture and drops the words,
  // which is the same rule (T:11719-11728).
  const onPaste = useCallback(
    (ev: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const picks = ATTACH_API.filesFromPaste(ev);
      if (!picks.length) return;
      ev.preventDefault();
      void attach.addFiles(picks);
    },
    // THE ONE MEMBER IT CALLS, not the whole hook object (D7). `useAttachments`
    // returns a fresh literal every render, so `[attach]` made this callback —
    // and through it the `card` memo that lists it as a dep — recompute on every
    // render, which is what MASKED the missing `attach.capturing` dep below. The
    // dep list has to be the truth about what a memo reads, not a coincidence
    // that happens to cover it. (`onSend`/`onFollowUp` still move every render,
    // through `dispatchSend`, so `card` is not yet a memo that holds — which is
    // why no test can fail on the missing dep alone. One mask at a time.)
    [attach.addFiles],
  );
  // THE PAPERCLIP'S PICKS (ui/AttachButton): the paste's and the drop's road.
  const onAttachFiles = useCallback(
    (files: File[]) => {
      void attach.addFiles(files);
    },
    [attach.addFiles],
  );

  /**
   * DRAG AND DROP (T:11745-11790). Four listeners, and the class is driven by a
   * COUNTER rather than toggled: dragenter/dragleave fire for every child
   * element the pointer crosses, so a plain toggle flickers the highlight off
   * the moment the cursor moves over a chip. The counter is RESET on drop,
   * because a drop delivers no leave for the enters that preceded it.
   *
   * `dragover` MUST preventDefault or the drop event never fires — the default
   * action is "refuse the drag" — and both it and `dragenter` answer only for a
   * drag that actually carries an attachment, so dragging TEXT out of the log
   * into the box keeps the browser's own insert behaviour.
   */
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const onDragEnter = useCallback((ev: React.DragEvent) => {
    if (!ATTACH_API.dragHasAttachment(ev.dataTransfer)) return;
    ev.preventDefault();
    dragDepth.current += 1;
    setDropping(true);
  }, []);
  const onDragOver = useCallback((ev: React.DragEvent) => {
    if (!ATTACH_API.dragHasAttachment(ev.dataTransfer)) return;
    ev.preventDefault();
    // What makes the cursor say "copy" rather than show the forbidden sign.
    ev.dataTransfer.dropEffect = "copy";
  }, []);
  // NO `dragHasAttachment` GUARD HERE, unlike its three neighbours — AND
  // UNLIKE T, which does guard this one (T:11771). A DELIBERATE divergence and
  // the better answer: several engines expose no `types` at all on
  // `dragleave` — it is the one drag event whose DataTransfer is deliberately
  // protected — so a guarded leave never fired, the depth never came back down,
  // and the accent ring stayed on the column until the next drop. An extra
  // decrement is free: the counter floors at zero and only an ENTER that carried
  // an attachment ever raised it.
  const onDragLeave = useCallback(() => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDropping(false);
  }, []);
  const onDrop = useCallback(
    (ev: React.DragEvent) => {
      if (!ATTACH_API.dragHasAttachment(ev.dataTransfer)) return;
      ev.preventDefault();
      dragDepth.current = 0;
      setDropping(false);
      // REAL PATHS FIRST. Both payloads can ride one drag (a source that sets
      // the path type may set `files` too), and when they do they describe the
      // same file — one by where it lives, one by a copy of its bytes. The path
      // is the better answer for every reader downstream: no upload, no 12-hour
      // expiry, and an edit the agent makes lands on the user's own file
      // (T:11777-11787).
      const paths = ATTACH_API.pathsFromDrop(ev.dataTransfer);
      if (paths.length) void attach.addPaths(paths);
      else void attach.addFiles(Array.from(ev.dataTransfer.files || []));
    },
    [attach],
  );

  /** The viewer's Discard: the one place the user can judge that this is the
   *  wrong picture (T:10961). Only ever offered for a PENDING shot, so the tray
   *  is where it is looked up. */
  const onDiscardShot = useCallback(
    (shot: Viewable) => {
      // BY ID. Every refusal has `view: null`, so the old `view === shot.view &&
      // kind === shot.kind` match could not tell two failed pictures apart:
      // Discard on the second one removed the first (`Viewable.id`, PR2 review).
      const att = attach.items.find((a: Attachment) => a.id === shot.id);
      if (att) attach.remove(att);
    },
    [attach],
  );

  /**
   * THE VIEWER READS THE LIVE ROW, not the snapshot it was opened from (D8).
   *
   * `attachApi.liveViewable` is the rule and carries the why; what is this
   * file's own is WHERE the sent rows are: the receipts hang off the user turns
   * in the store, which is the copy `settleAttachments` rewrites.
   */
  const liveViewing = useMemo<Viewable | null>(() => {
    if (!viewing || !viewing.id) return viewing;
    const sent: Receipt[] = [];
    for (const turn of state.turns) {
      if (turn.role === "user" && turn.attachments) sent.push(...turn.attachments);
    }
    return liveViewable(viewing, attach.items, sent);
  }, [viewing, attach.items, state.turns]);

  // ── PR4: scheduled runs, the standing watch, the artifact strip ───────────

  const followBottom = useCallback(() => {
    transcriptFollow.current?.();
  }, []);

  /**
   * THE ENTRY THIS CHAT'S MESSAGES ARE GROUPED UNDER while it has no session of
   * its own (`sched/queue-leader`) — read here, for the render, as well as in the
   * send window where it is written.
   *
   * `useSchedule` takes it because three things hang off it and all three are
   * that hook's: which entries are this conversation's (`waitingFor`), whether
   * there is a card at all, and which `/api/tasks` row to read (a queued new chat
   * is named `pending:<leader>`, never after the entry at the front of its line).
   */
  const leaderId = leader.peek() || (state.sessionId ? "" : queuedParam);

  const sched = useSchedule({
    controller,
    file,
    running,
    sessionId: state.sessionId ?? "",
    leaderId,
    inChat,
    // A Retry now press watching its entry needs the rows with the queue off
    // too (D1716).
    watchRows: !!retryQueuedId || !!retryFiredId,
    navLocked: ann.locked,
    followBottom,
    // T:17437 — `history: "replace"`: a fired scheduled run is not a place
    // anyone navigated to, so re-attaching from it must buy no Back entry.
    setRunParam: (runId) => params.set({ run: runId }, { history: "replace" }),
    // Every mount on a shared chat polls the schedule; only the FRONT one acts
    // on a fired run, or each would append the same turn.
    // …and with no window SHOWN (every seat kept, hidden), the newest seat
    // acts, as a lone mount always did.
    isFront: () => {
      const s = sharedRef.current;
      const f = s.frontId();
      const all = s.seats();
      return f ? f === seat.id : all[all.length - 1]?.id === seat.id;
    },
  });
  comebackBookedAtRef.current = sched.comebackBookedAt;
  /** Stable across renders (`useSchedule` memoises it on the watcher), so the
   *  delete below may depend on it by name. */
  const schedRefresh = sched.refresh;

  /**
   * A SEED COMES DOWN WHEN ITS ENTRY GOES — and not one poll sooner.
   *
   * "The entry fired" is exactly "it is no longer pending", and it is also what a
   * cancel from the Tasks page looks like. `pendingIds` is the schedule poll's
   * UNFILTERED pending set rather than `waitingHere`, because the chat that most
   * needs this is a brand-new one with no session yet, for which the
   * session-filtered list is empty by construction.
   *
   * NOT A PLAIN FILTER, and that was the bug the chip version shipped with: a
   * non-null `pendingIds` is a photograph taken up to a poll interval before this
   * send existed, so the entry the admission has just created is legitimately
   * missing from it (`sched/waiting`).
   */
  const liveSeeds = useLiveSeeds(waitingSeeds, sched.pendingIds);

  /**
   * …AND A DELETION IS FORGOTTEN once a poll agrees the entry is gone.
   *
   * In an effect rather than a render for the liveness watch's reason: a render
   * that writes the memory it read answers differently depending on how many
   * times React ran it.
   */
  useEffect(() => {
    setDroppedEntries((cur) => pruneDropped(cur, sched.pendingIds));
  }, [sched.pendingIds]);

  /**
   * THE WAITING MESSAGES THIS CHAT DRAWS — ONE list, asked of the whole schedule.
   *
   * It used to be two, swapped on one fact: with a session, the session-filtered
   * pending list; without one, the leader's followers. Adoption flips exactly
   * that fact and both lists miss the followers in the instant it does — the
   * server fills a follower's session only when it CLAIMS it, and the leader id
   * is a client memory a reload drops — so the reader's queued messages vanished
   * from the transcript while sitting safely in the line (Bugbot PR #1124).
   * `sched.waitingHere` is now `waitingFor`: the group, by session AND by
   * `follow_of` in either direction, off every row the poll saw.
   *
   * IT IS THE SERVER'S ANSWER, which is the whole point: a reload re-reads the
   * same list and paints the same rows, where the chip this replaces was client
   * state and vanished.
   */
  const serverWaiting = sched.waitingHere;
  /** The rows themselves — server first, then the seeds no poll has listed yet,
   *  one row per entry id. */
  const waiting = useMemo(
    () => waitingRows(serverWaiting, liveSeeds, droppedEntries),
    [serverWaiting, liveSeeds, droppedEntries],
  );
  /**
   * WHAT IS IN FRONT, for every one of those rows and for the card above the box.
   *
   * ONE ANSWER, from this conversation's own `/api/tasks` row (`sched.rec`, which
   * the schedule hook already fetches) — the server's, so a reload says the same
   * thing. A chat with no session has one too: it is named after its leader
   * (`pending:<id>`), which is the key the row read falls back to. `admitAhead`
   * is the fallback for the paint before that row lands, and `claimedNext` the
   * one thing that outranks both — for one lap, after a Run next the server has
   * already accepted.
   */
  /**
   * THE QUEUED LINES, drawn in the strip above the composer and never in the
   * transcript: lines typed while a turn runs, until the CLI echoes them. The
   * run's own inbox (`state.inbox`, reported by every poll and history read) is
   * the source for a line this page did not mint, so a reload or another tab
   * shows the same queue; `protocol/queued-lines` merges it with this page's
   * outbox and in-flight lines, one row per line id. The bubbles it lifts out
   * of `state.turns` return to the transcript the moment nothing names them as
   * queued.
   */
  const queuedView = useMemo(
    () => queuedLines({ turns: state.turns, queuedKeys: state.queuedKeys, inbox: state.inbox }),
    [state.turns, state.queuedKeys, state.inbox],
  );
  // A line still on its way to the run ("sending") is not yet something to send
  // now or pull back: the composer's queue verbs wait until it has landed.
  const hasQueued = queuedView.lines.some((l) => l.pending !== "held" && l.pending !== "sending");
  const transcriptState = useMemo(
    () =>
      queuedView.hiddenKeys.size
        ? { ...state, turns: state.turns.filter((t) => !queuedView.hiddenKeys.has(t.key)) }
        : state,
    [state, queuedView],
  );
  /**
   * THE COMPOSER'S ↑ HISTORY: this session's own prompts, oldest first, as
   * Claude Code's prompt history walks them. The CLI's interrupt marker is a
   * user row but not a prompt anyone typed, and a line sent twice in a row is
   * one step, not two.
   */
  const promptHistory = useMemo(() => {
    const out: string[] = [];
    for (const t of state.turns) {
      if (t.role !== "user") continue;
      const words = t.text;
      if (!words.trim() || isInterruptMark(words)) continue;
      if (out[out.length - 1] !== words) out.push(words);
    }
    return out;
  }, [state.turns]);
  const claimedNext = nextClaim !== null && nextClaim === sched.recGen;
  const waitFacts = useMemo(
    () => waitingFacts(sched.rec, admitAhead, claimedNext),
    [sched.rec, admitAhead, claimedNext],
  );
  /**
   * HOW MANY MESSAGES THE CARD SAYS ARE WAITING — the server's own count.
   *
   * NOT `waiting.length`, which is the number of ROWS this chat is drawing and a
   * different question: it includes a message scheduled for next Tuesday (drawn,
   * correctly, as `scheduled`) and a seed no poll has confirmed, so a chat with
   * one calendar entry a week out read "1 message waiting" for six days about
   * nothing anybody was waiting behind (Bugbot PR #1124). `queue_waiting` is
   * counted where every entry can be seen and means DUE AND HELD (design.md, UI).
   *
   * The fallback for a chat with no row yet counts only the rows that are
   * actually in the line — the same sentence, said with what is in hand.
   */
  const waitCount = useMemo(() => {
    const said = sched.rec?.queue_waiting;
    if (typeof said === "number") return said;
    return waiting.filter((r) => r.word === "queued").length;
  }, [sched.rec, waiting]);

  /**
   * FORCE START — run this conversation's OLDEST waiting message right now,
   * beside whatever is holding its folder.
   *
   * IT IS THE FLAG-OFF BEHAVIOUR FOR ONE MESSAGE (`POST /api/tasks/queue/force`,
   * whose docstring carries the whole rule). Run next held this seat until
   * 2026-09-21 and was a statement about the ORDER of the line; this takes the
   * message out of the line altogether. The run holding the folder is NOT
   * interrupted — it keeps running, and for a while two turns are live in one
   * tree, which is exactly what the pref exists to stop happening by accident
   * and what this press exists to allow on purpose.
   *
   * THE ENTRY, NOT THE TASK. The server resolves the oldest due message either
   * way, so the name only has to be one it can still find — and an entry id is
   * minted once and never rekeyed, while a key frozen at admission time
   * (`pending:<leader>`) is stale the moment the leader's run mints a session
   * (`api.forceStart`). The key is the fallback for a chat drawing no rows yet.
   *
   * NOTHING IS PAINTED ON THE ANSWER, unlike the skip this replaces. A skip
   * produced a CLAIM the card had to show (`queue_priority`, "next in this
   * folder") because no listing would say it for a while. This produces a RUN,
   * and the schedule poll is already the thing that draws one: `schedRefresh`
   * asks for a lap immediately, the entry comes back `sending`, and the row
   * reads "starting" — the same word, on the same road, as a message the pump
   * dispatched (`sched/waiting.waitingRows`).
   */
  const forceStartNow = useCallback(async () => {
    // THE OLDEST WAITING ONE, which is the message the server will start: a
    // scheduled row further down the list is not in the line at all, and naming
    // it would be this press asking about the wrong message. `waiting` is in the
    // server's own due order (`sched/waiting.waitingRows`).
    // No queued row → name the TASK (the server resolves its oldest due
    // message itself) rather than a future-dated row the line never held.
    const first = waiting.find((r) => r.word === "queued")?.entryId || "";
    const key = sched.rec?.key || "";
    if (!first && !key) return;
    setForcing(true);
    try {
      await forceStart(first ? { entry_id: first } : { key });
      // THE SEED IS SPENT. It is this pane's optimistic memory of a message the
      // server now has AND has dispatched, and a seed that outlived its entry
      // would re-draw the row the poll is about to replace.
      if (first) setWaitingSeeds((cur) => cur.filter((q) => q.entryId !== first));
      schedRefresh();
    } catch (err) {
      // AND A REFUSAL IS SAID OUT LOUD. The press has a visible control behind
      // it, so silence is a button that did nothing. What is left here is a
      // real failure — a stale row (404), a task with nothing waiting (400) —
      // since a conversation that cannot take the message YET is a 200 with
      // the scheduler's sentence as `reason` (2026-09-21): that message is out
      // of the queue for good and the next tick sends it, so the poll below is
      // the honest answer rather than an error about work that is on its way.
      const t = troubleFromError(err, liveBackend.current);
      controller.reportTrouble({ ...t, message: "The queue did not take that: " + t.message });
    } finally {
      setForcing(false);
    }
  }, [controller, schedRefresh, sched.rec, waiting]);

  /**
   * RETRY NOW, on a chat the plan's usage limit paused (Akshil, 2026-11-23:
   * "I can switch Claude accounts and then the limit-reset wait is gone").
   * The server sends the continue prompt now and keeps the booked comeback
   * until a reply retires it (`POST /api/tasks/limit/retry`), so a press that
   * is still limited leaves exactly one comeback behind. The run it starts is
   * adopted like any other run on this session (`sched/scheduled` tick), and
   * the schedule poll is asked for a lap at once so the banner reads it.
   */
  /** The banner over the composer is showing the usage-limit comeback — the
   *  Retry now seat. Without it (cancelled, never booked) the limit card in
   *  the log carries the press instead, so it is on screen exactly once. */
  const comebackBanner = sched.comebackBooked;
  // ONE PRESS IN FLIGHT PER SESSION, shared with every Retry now for it — the
  // Tasks page's included (D1716).
  const limitRetrying = useLimitRetrying(state.sessionId ?? "");
  // The press is spent once the RETRY'S turn has run and ended (`sched.busy`
  // covers one the scheduler runs that this chat has not adopted), or the chat
  // moved on. A turn seen while the press's answer is out, or while the retry
  // still waits in the queue behind it, is not the retry's (`retryPressStep`).
  const retryTurnSeen = useRef(false);
  const turnBusy = running || sched.busy;
  // A QUEUED retry holds the press until the schedule poll says it left
  // pending — not merely until the press's answer (`queuedRetryStep`).
  const pendingIdsNow = useRef(sched.pendingIds);
  pendingIdsNow.current = sched.pendingIds;
  const retryWatch = useRef<QueuedRetryWatch>({ base: null, laps: 0, listed: false });
  useEffect(() => {
    if (!retryQueuedId) return;
    const step = queuedRetryStep(retryWatch.current, retryQueuedId, sched.pendingIds);
    retryWatch.current = step.watch;
    if (step.gone) {
      setRetryFiredId(retryQueuedId);
      setRetryQueuedId("");
    }
  }, [retryQueuedId, sched.pendingIds]);
  // …and its own verdict spends the press even when its whole turn fell
  // between two polls — before any lap saw it leave the queue, and with no
  // busy turn ever seen (`retryEntrySpent`).
  useEffect(() => {
    if (!retryPressed || !retryEntrySpent(sched.allRows, retryQueuedId, retryFiredId, turnBusy)) return;
    setRetryPressed(false);
    setRetryQueuedId("");
    setRetryFiredId("");
  }, [retryPressed, retryQueuedId, retryFiredId, turnBusy, sched.allRows]);
  const retryHeld = limitRetrying || !!retryQueuedId;
  useEffect(() => {
    if (!retryPressed) {
      retryTurnSeen.current = false;
      return;
    }
    const step = retryPressStep(retryTurnSeen.current, turnBusy, retryHeld);
    retryTurnSeen.current = step.seen;
    if (step.spent) {
      setRetryPressed(false);
      setRetryQueuedId("");
      setRetryFiredId("");
    }
  }, [retryPressed, turnBusy, retryHeld]);
  // A PRESS NO TURN EVER ANSWERS is spent after a short wait: its retry ran
  // where this chat never saw it busy, or never ran (held with the queue off
  // behind a turn this chat did not see) — and the card's "a follow-up is
  // scheduled" line must not stay hidden until the session changes.
  useEffect(() => {
    if (!retryPressTimes(retryPressed, retryTurnSeen.current, turnBusy, retryHeld)) return;
    const timer = setTimeout(() => {
      if (retryTurnSeen.current) return;
      setRetryPressed(false);
      setRetryFiredId("");
    }, RETRY_PRESS_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [retryPressed, turnBusy, retryHeld]);
  useEffect(() => {
    setRetryPressed(false);
    setRetryQueuedId("");
    setRetryFiredId("");
    // …and the last press's line: it was about that chat (D1716).
    setLimitRetryNote("");
  }, [state.sessionId]);
  // A turn that runs supersedes the last press's line (D1716).
  useEffect(() => {
    if (running) setLimitRetryNote("");
  }, [running]);
  // THE CHAT'S OWN MODEL AND EFFORT ride with every Retry now: a retry naming
  // none ran on the CLI default (Haiku) while the composer showed Fable. Lent
  // to the one press, so a Retry now from the Tasks page runs on them too
  // (D1716). A key is sent only when settled: an absent one lets the server
  // fall back to the task row, then the comeback.
  const pickModel = defaults.modelSettled ? defaults.model : "";
  const pickEffort = defaults.effortSettled ? defaults.effort : "";
  const lentPick = useRef({ model: pickModel, effort: pickEffort });
  lentPick.current = { model: pickModel, effort: pickEffort };
  useEffect(() => {
    const sid = state.sessionId;
    if (!sid) return;
    return lendLimitRetryPick(sid, () => ({ ...lentPick.current }));
  }, [state.sessionId]);
  // A RETRY NOW TAKEN FROM ANY SURFACE (a Tasks row, the board) takes this
  // chat's warnings down, as its own press does (D1716, CodeRabbit #3062).
  useEffect(() => {
    const sid = state.sessionId;
    if (!sid) return;
    return onLimitRetryTaken(sid, () => controller.dismissWarnings());
  }, [state.sessionId, controller]);
  /** EVERY RETRY NOW IN THIS CHAT (D1716): the limit card, the banner over
   *  the composer, the waiting row, "Switch to <Model>" and the red chat's
   *  banner all run this, which runs the one press (`performLimitRetry`). */
  const retryLimitNow = useCallback(async (override?: { model?: string; effort?: string }): Promise<string> => {
    const sid = state.sessionId;
    // One press at a time per session, from any button: the card's button
    // cannot be disabled, so a second press is swallowed here.
    if (!sid || limitRetryInFlight(sid)) return "";
    setRetryPressed(true);
    setLimitRetryNote("");
    // "Switch to <Model>"'s "" effort is sent as "" on purpose (D1707).
    const out = await performLimitRetry({ key: sid }, override, { ...lentPick.current });
    if (!out) return "";
    // A LATE ANSWER ABOUT ANOTHER CONVERSATION: the chat moved on while the
    // press was out — its line, its watch and its warnings belong to the
    // conversation now shown, not to this press (CodeRabbit #3062).
    if (controller.getState().sessionId !== sid) return out.accepted ? "" : out.note;
    if (!out.accepted || !out.res) {
      setRetryPressed(false);
      setLimitRetryNote(out.note);
      if (!comebackBanner) controller.addNote(out.note, undefined, { retire: "limit" });
      return out.note || "Retry did not go through.";
    }
    const res = out.res;
    // TAKEN: the old warnings go at once (D1716). A refusal above keeps its
    // one line as the newest warning.
    controller.dismissWarnings();
    // An answer that started nothing ("already retrying", a lost claim)
    // leaves no turn of its own to wait for: the press is spent now.
    if (!retryPressAwaits(res)) setRetryPressed(false);
    retryWatch.current = { base: pendingIdsNow.current, laps: 0, listed: false };
    setRetryFiredId("");
    setRetryQueuedId(res.queued && res.entry ? String(res.entry.id || "") : "");
    setLimitRetryNote(out.note);
    // The limit card has no note line of its own: a press from it that did
    // not simply go says so in the log, where the card is.
    if (out.note && !comebackBanner) controller.addNote(out.note, undefined, { retire: "limit" });
    schedRefresh();
    return "";
  }, [comebackBanner, controller, schedRefresh, state.sessionId]);
  /** A non-limit Retry the server took, from the red chat's banner (D1716):
   *  the old warnings go, and its note is said where a Retry now's is. */
  const retriedHere = useCallback((note: string) => {
    controller.dismissWarnings();
    // A warning note (D1715): it goes with the next turn that lands.
    if (note) controller.addNote(note, undefined, { retire: "limit" });
    schedRefresh();
  }, [controller, schedRefresh]);
  // A PER-MODEL LIMIT ("You've hit your Fable limit · … Switch to another model
  // to continue."): the card offers the strongest other model the composer
  // lists, while the composer is still on the limited one. Pressed, the pill
  // moves to it (recorded like a pick) and the same retry runs on it.
  const limitedModel = state.trouble?.kind === "limit" ? limitedModelOf(state.trouble.message) : "";
  const settingsFixed = !!props.settingsFixed;
  const switchTo = useMemo(() => {
    // A chat whose settings are fixed (an expert's) never offers another model.
    if (!limitedModel || !state.sessionId || settingsFixed) return null;
    const labels = modelLabelsOf(defaults.backend);
    const list = modelsOf(defaults.backend).map((id) => ({ id, label: labels[id] || id }));
    const cur = list.find((m) => m.id === defaults.model);
    const onLimited = !!cur && switchModelFor(limitedModel, [cur]) === null;
    return onLimited ? switchModelFor(limitedModel, list) : null;
  }, [limitedModel, state.sessionId, settingsFixed, defaults.backend, defaults.model]);
  const switchModelRetry = useCallback(() => {
    if (!switchTo) return;
    const efforts = effortsForModel(defaults.backend, switchTo.id);
    pickedHere.current.add("model");
    defaults.setModel(switchTo.id);
    // An effort the chat never settled is left out (the server reads the
    // row's); a settled one the new model does not take is sent as "" (D1707).
    void retryLimitNow({
      model: switchTo.id,
      ...(defaults.effortSettled ? { effort: efforts.includes(pickEffort) ? pickEffort : "" } : {}),
    });
  }, [switchTo, defaults, pickEffort, retryLimitNow]);

  /**
   * DELETE, from a waiting row: the words are dropped and nothing runs.
   *
   * THE SAME ENDPOINT the Tasks page's cancel posts — `POST /api/schedule/cancel`
   * on the ENTRY id. One press and no arming: a repeat's stop spends every future
   * run and has to be confirmed; this drops one message, whose words are in the
   * bubble directly above the word the reader pressed.
   *
   * AND THE ROW GOES ON THE ANSWER, not on the next poll: a row that stayed up
   * for fifteen seconds after a successful delete reads as a control that did
   * nothing. It is remembered as dropped until a poll stops listing the entry,
   * because the poll's own list is up to a lap older than the press and would
   * otherwise put the row straight back (`sched/waiting` `pruneDropped`).
   */
  // THE ROWS AS OF THE ANSWER, through a ref (Bugbot, PR #1228): the callback
  // below is created once per dependency change, and a listing that landed
  // during the cancel request — a second entry this chat queued — would be
  // invisible to a `waiting` captured at creation. The ref is rewritten every
  // render, so the check reads the rows the pane is drawing right now.
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  const deleteWaiting = useCallback(
    async (entryId: string, stopId: string = "") => {
      setDeleting((cur) => new Set(cur).add(entryId));
      try {
        // THE TEMPLATE WHEN THERE IS ONE (`schedStopTarget`, handed in by the
        // row): cancelling a repeat's OCCURRENCE only skips that run and the
        // template arms the next, so "stop repeating" has to reach the template
        // or it is the same button as "skip this run" wearing another word.
        await cancelScheduledMessage(stopId || entryId);
        // ASKED ON THE ANSWER, not before the press: the chat this leaves behind
        // is judged from the state the cancel actually returned into — a turn
        // that landed, a second entry a poll listed, a run that started — and
        // never from a render that is up to a lap older than the request.
        const chatNow = controller.getState();
        const leaving =
          queueOn &&
          emptyAfterDrop(
            {
              turns: chatNow.turns.length,
              pending: chatNow.inbox.length + chatNow.queued.length,
              settling: chatNow.historyLoading || chatNow.adopting,
              busy:
                controller.isBusy() || chatNow.status === "running" || !!chatNow.runId,
              rows: waitingRef.current.map((r) => r.entryId),
            },
            entryId,
          );
        setDroppedEntries((cur) => new Set(cur).add(entryId));
        setWaitingSeeds((cur) => cur.filter((q) => q.entryId !== entryId));
        schedRefresh();
        // …AND A CHAT THAT WAS ONLY THIS MESSAGE GOES WITH IT (Akshil,
        // 2026-09-19). A brand-new conversation whose one queued send has just
        // been cancelled has nothing left to be a conversation about, and the
        // pane it leaves up is an empty transcript over a composer that says
        // nothing about why the reader is still standing in it.
        //
        // THE SAME DOOR `← Chats` SPENDS (`onBack`), and not a second spelling
        // of it: Back is the one hop that resets the card policy, the seeds, the
        // leader, the Run next claim and the `?queued=` param together, and a
        // hand-rolled hop that forgot any one of them would carry this
        // conversation's memory into the next one. It also asks the composer's
        // leave question, which is the right question here too — an empty chat
        // can still have unsent words in its box.
        //
        // AFTER THE AWAIT, NEVER BEFORE IT: a cancel that failed leaves the
        // message in the line, and a pane that had already left would be the
        // reader told their message is gone when it is not. The `catch` below is
        // that road and it still stays put.
        if (leaving) onBack();
      } catch (err) {
        const t = troubleFromError(err, liveBackend.current);
        controller.reportTrouble({
          ...t,
          message: stopId
            ? "This repeat was not stopped: " + t.message
            : "This message was not deleted: " + t.message,
        });
      } finally {
        setDeleting((cur) => {
          const next = new Set(cur);
          next.delete(entryId);
          return next;
        });
      }
    },
    [controller, schedRefresh, queueOn, onBack],
  );


  /**
   * THE LEADER RAN, SO THIS CHAT HAS A SESSION NOW — adopt it.
   *
   * The gap this closes: a new chat whose first message was queued has no
   * session, so every later send joins that entry as a follower
   * (`sched/queue-leader`). The SCHEDULER runs the leader, not this page — and
   * none of the chat's roads to a session id begin anywhere but here. The
   * schedule watcher's attach is the nearest thing and it is not enough: it
   * needs a live `run_id` to probe, so a leader that ran and finished while this
   * tab was in the background leaves nothing to attach to, and a FOLLOWER's run
   * is written off outright (`scheduledRunIsOurs` adopts only entries naming no
   * session on a session-less screen). Without this the chat stays a chat with
   * no session for ever: new followers behind a leader that is long gone, and a
   * transcript showing none of what it said.
   *
   * THE ENTRY IS THE RECORD — `claude_session_id`, read off the poll this pane
   * already pays for (`sched.ranSessions`) — and the adoption is `openSession`,
   * which is what every other "open that conversation" gesture in this file
   * spends (`onOpenSession`, the sessions list, Peek). It brings the real
   * transcript with it, which is the point: the optimistic bubbles are replaced
   * by what the run actually said.
   *
   * THE ROWS STAY, AND THEY STAY BY THEMSELVES. They are the server's
   * (`sched/waiting.waitingFor`, through `sched.waitingHere`): those follower
   * entries are still waiting in this folder's line, and the group they belong to
   * is read off `follow_of` and the leader's own session — so the very poll that
   * hands this chat its session id goes on listing them. Nothing here has to
   * carry them across, and nothing here may drop them: the adoption replaces the
   * TRANSCRIPT, not the line.
   *
   * NO GUARD REF. `openSession` emits the id, `state.sessionId` stops being ""
   * and `leaderSession` answers "" from then on — the effect's own dependency is
   * what closes it. `setEntered` is for the landing case: this chat may never
   * have been anywhere else.
   */
  const adoptSession = leaderSession(sched.ranSessions, leader.peek(), state.sessionId ?? "");
  useEffect(() => {
    if (!adoptSession) return;
    resetCardPolicy(cardPolicy);
    setEntered(true);
    // THE ENTRY WAS THE NAME UNTIL NOW. `openSession` writes the real one, and
    // leaving `?queued=` beside it would re-remember a leader this chat has just
    // outgrown on any later render (see `queuedParam`).
    params.set({ [QUEUED_PARAM]: null }, { history: "replace" });
    // AND THE UNSENT WORDS COME WITH IT — BY THE COMPOSER'S OWN DOOR, not by a
    // move here (merge of PR #1124 into design-drafts-one-record, 2026-09-17).
    //
    // #1124 copied the `new:<file>` record onto the session and deleted it
    // (`moveChatDraft`), because a chat with no session autosaved under
    // `new:<file>` and the flip would otherwise have left that record standing
    // beside the session's: one unsent message, two drafts, and a draft ROW on
    // the Tasks page beside the conversation it belongs to (review, PR #1124).
    //
    // THERE IS NO SUCH RECORD ANY MORE. A session-less composer never
    // autosaves (§4 — the words are in the box and nowhere else until the
    // reader says otherwise, through the leave guard or Schedule), so there is
    // nothing under `new:<file>` to carry and nothing to delete. What the flip
    // needs is what it has always needed one seat over: the WORDS, stated once
    // on the session's own syncer. `Composer`'s `hasSession` layout effect is
    // exactly that statement and it fires on this adoption like any other — the
    // session lands as a prop, the key changes, and the box's text is handed to
    // `draftSyncer(<session>).setText(...)`. One record, minted by the flip that
    // needs it, with no second key to reconcile.
    void controller.openSession(adoptSession, { backend: sessionSeed(adoptSession)?.backend || "" });
  }, [adoptSession, controller, cardPolicy, params]);

  /**
   * T:16776/18000 — the block and both attach sets belong to the conversation
   * that WAS on screen, so a REPLACED transcript takes them with it.
   *
   * KEYED ON THE REPLACEMENT, not on the session id. T calls
   * `scheduleResetForNewTranscript()` from `loadHistory`'s non-refresh branch
   * and from nowhere else, and `openSession` is this port's only such branch.
   * The id is a different fact: it also changes on MOUNT (a second
   * `/api/schedule` fetch racing the one `watcher.start()` already issues) and
   * when the first poll of a brand-new chat reports one, MID-RUN — where the
   * reset re-arms `baselined = false` and the next tick then silently baselines
   * away a scheduled run that fired in that window, which is the exact failure
   * T's "at LOAD, not one interval later" note exists to prevent.
   *
   * `transcriptGen` starts at 0, so the mount is skipped by construction.
   */
  schedReset.current = sched.reset;
  const transcriptGen = state.transcriptGen;
  useEffect(() => {
    if (!transcriptGen) return;
    schedReset.current();
  }, [transcriptGen]);

  /** `inChat` is the fifth argument because the strip's two lifecycle rules —
   *  emptied on BOTH crossings, read on the way into a chat (P4-01/P4-02) — are
   *  facts about the strip, and the hook is where they can be tested. */
  const art = useArtStrip(
    file,
    state.sessionId ?? "",
    undefined,
    inChat,
  );
  artTick.current = art.poll;
  const [snapNonce, setSnapNonce] = useState(0);
  // The seeded parent messages, as a chip above the composer until the first
  // send carries them into the transcript.
  const breakoutWire = useMemo(
    () => (props.breakout && props.breakoutContext ? breakoutContextIn(props.breakoutContext.block) : null),
    [props.breakout, props.breakoutContext],
  );
  const breakoutChip =
    breakoutWire && !state.turns.some((t) => t.role === "user") ? (
      <div className="annsum annsum-composer">
        <BreakoutContextChip context={breakoutWire} />
      </div>
    ) : null;
  snapInvalidate.current = () => setSnapNonce((n) => n + 1);

  /**
   * THE STANDING LIVE WATCH (D415). Armed for the life of a chat that has a
   * session, disarmed on the way home — the landing page has no conversation to
   * adopt a turn into, and `live_run` with no session matches on the target
   * alone, which would drag another chat's run onto this screen.
   *
   * `ownRunEndedAt` is milliseconds in `ChatState` (the controller's own clock)
   * and EPOCH SECONDS in the follower's rule, because that is the unit
   * `os.stat` reports. Converted here, at the seam, rather than in either.
   */
  useEffect(() => {
    if (!inChat || !state.sessionId) return;
    const watch = createLiveWatch({
      sessionId: () => controller.getState().sessionId ?? "",
      busy: () => controller.isBusy(),
      // The NARROW one, for the external line's OFF edge only (T:17709).
      hasActiveRun: () => controller.hasActiveRun(),
      adopt: (id) => controller.adoptLiveRun(id, { laps: 1, quiet: true }),
      transcriptMark: () => controller.getState().transcript,
      ownRunEndedAt: () => controller.getState().ownRunEndedAt / 1000,
      liveness: (path) => getClaudeSessionLiveness(path),
      refreshHistory: (id) => controller.refreshHistory(id),
      setExternalWorking: (on) => controller.setExternalWorking(on),
      activityKey: CHAT_ACTIVITY_KEY,
    });
    return watch.start();
  }, [controller, inChat, state.sessionId]);

  /**
   * THE DRAFT'S TASK NUMBER FOLLOWS THE SESSION THE CHAT TURNS OUT TO BE — and
   * NOT FROM HERE (design.md, Round 2: "Every draft has a TASK number").
   *
   * A brand-new conversation drafts under `new:<file>` and is numbered under
   * that key; the first send creates the session, and the number has to follow
   * it or the row the reader has been watching is stranded. This page used to
   * make that move itself, and four rounds of bugbot said it cannot: every way
   * a page has of telling "this session id is the one MY send created" is an
   * inference, and each one had a gap — a send that threw, a refusal that never
   * left `idle`, a Back before the id landed — that left the note for the next
   * session id to claim, walking an unsent row onto a conversation the send had
   * nothing to do with (Bugbot, PR #1118, 2026-09-12).
   *
   * What the send CAN say is which draft it is spending — it knows that before
   * it leaves — so a session-less start carries the key (`draft_key`,
   * `protocol/run-controller.ts`), `agent._start` writes it into the run's
   * `meta.json`, and the server moves the number onto the session that run
   * turns out to have made (`routers/tasks.py::_settle_new_chats`). Nothing on
   * this page decides which session that was; all it still owes the draft is
   * the DELETE the composer already fires on send.
   */

  // THE PAGE TOOLS (SPEC §56 WS-55; Akshil, 2026-12-02): the foreign posture's
  // Screenshot · Comment · Annotate are the chat's own three seats
  // (`ui/AnnStrip`, its orange accent), drawn in the chat head's first row
  // right before the ⋮ (TaskHead `tools`), on the home view and in a chat
  // alike. NEVER HIDDEN: where the page on screen cannot be acted on — a
  // system page (Home, Settings, Tasks, a listing, a Git view), a page still
  // loading, a view with nothing to mark — all three are drawn DISABLED,
  // titled with why. Words while row 1 has room, glyphs when it is tight
  // (task-head.css, the head's ladder); never dropped.
  const toolsPage = foreignSeen.page;
  const toolsMarkable = foreignSeen.marked && ann.capable;
  const toolsName = toolsPage?.label || "This page";
  /** Why the seats cannot act on the page on screen; "" when they can. */
  const toolsWhy = toolsMarkable
    ? ""
    : !toolsPage || toolsPage.kind === "page"
      ? PAGE_CANT_MARK
      : foreignSeen.waitedOut
        ? "This view of " + toolsName + " can't be commented on or captured — switch to another view"
        : toolsName + " is still loading";
  const recLive = recSnap.state === "starting" || recSnap.state === "recording";
  /**
   * A ROUND IS ON, OR PAUSED: comment mode armed, a walkthrough recording, or
   * a comment round paused on a page with nothing to mark — the target went,
   * which disarmed it, and `annmode` still says "1" so the next markable page
   * re-arms it (`ann/mode` `pausesWithoutTarget`). Read live (the param is not
   * React state), for the leave question.
   */
  const roundOnNow = useCallback((): boolean => {
    const a = annRef.current;
    if (!a) return false;
    const r = recorder.snapshot().state;
    return a.machine.armed() || r === "starting" || r === "recording" || a.store.modeParam() === "1";
  }, [recorder]);
  // SUBSCRIBED (review, PR #2616): a paused round's ✓ Done and trash write
  // only `annmode=0` — no mode transition to repaint on — so a one-off read
  // here kept the bar, the armed face and the leave guard up until some
  // unrelated render.
  const annModeParam = useChatParam(params, ANN_MODE_PARAM);
  const roundPaused = foreign && !ann.armed && annModeParam === "1" && !walkthroughOwns(ann.mode);
  const roundOn = foreign && (ann.armed || recLive || annModeParam === "1");
  const commentSeat = useRef(ann.onCommentSeat);
  commentSeat.current = ann.onCommentSeat;
  const annDone = useRef(ann.done);
  annDone.current = ann.done;
  /** The leave question's Done: finish the round as the bar would — ✓ Done
   *  for a comment round (commit the open card, send, disarm; on a page with
   *  nothing to mark, send and clear the stored armed state), ■ for a
   *  walkthrough (stop, keep, transcribe, auto-send). A refused send keeps the
   *  round, and the chat says why (`onSendRefused`). */
  const finishRound = useCallback(async () => {
    const r = recorder.snapshot().state;
    if (r === "starting" || r === "recording") {
      void recorder.end();
      return;
    }
    await annDone.current();
  }, [recorder]);
  // BESIDE THE TASKS PAGE (owner, 2026-12-07: "only in tasks page since we
  // have screenshot and comment disabled, we shouldn't show it [unless that
  // mode is active, in which case we show it but only to do it done/discard]
  // … we bring open button next to kebab menu, left side of it"): the seats
  // step aside for an Open that shows this chat's place in the left tab.
  const onTasksPage = foreign && !!topWorkspaceHost() && isTasksUrl(currentPageUrl());
  const pageToolsNode =
    onTasksPage && !roundOn ? null :
    // Only the SHOWN chat draws its tools: a chat kept hidden behind it marks
    // nothing (its host tells it there is no page), and its head is not on
    // screen.
    foreign && !props.noAnnTools && !props.seatHidden ? (
      <AnnStrip
        paneNoun={pane.paneNoun}
        shown
        mode={ann.mode}
        // A comment round paused here (or for a frame not there yet) keeps
        // the armed face on its disabled seat: the round is still on.
        armed={ann.armed || (!!toolsWhy && roundPaused)}
        capturing={attach.capturing}
        shotFace={{ capturing: attach.capturing }}
        blocked={sched.blocked}
        disabledWhy={toolsWhy}
        onScreenshot={() => void attach.capture()}
        // ONE SEAT FOR COMMENT AND ANNOTATE in the head (Akshil, 2026-12-03):
        // the pick and a chevron menu that switches it (AnnStrip `combined`).
        combined
        onAnnotate={() => void recorder.begin()}
        annotateAvailable={micShown}
        annotateReady={recSnap.state === "off"}
        onComment={() => {
          // ESCAPE DURING A WALKTHROUGH'S SETTLE left the mode with its words
          // still coming: a new comment round may start then (`seatsAria`),
          // but the seat's door refuses any mode but off and comment, so the
          // seat arms directly.
          if (!ann.armed && walkthroughOwns(ann.mode)) ann.arm();
          else commentSeat.current();
        }}
        recSeat={
          <RecControls
            rec={recSnap}
            // A walkthrough under way keeps its seat even if the mic probe
            // flips to unavailable: in the combined head seat it is the only
            // way to stop (Bugbot, PR #2669).
            shown={micShown || recSnap.state !== "off"}
            commentArmed={ann.mode === "comment"}
            blocked={sched.blocked}
            why={toolsWhy}
            discardable={false}
            onBegin={() => void recorder.begin()}
            onEnd={() => void recorder.end()}
            onDiscard={() => void recorder.discard()}
          />
        }
      />
    ) : null;
  // THE MODE BAR ON A PAGE WITH NOTHING TO MARK (SPEC §56 WS-55; Akshil,
  // 2026-12-02: "show it on every page we switch to … on system level show a
  // warning"). While a round is on and the page on screen cannot take its
  // clicks, the SHOWN chat draws the bar in the host's row above the tab's
  // frame (`pageBarHost`): the same node and paint as the page's bar, the
  // sentence swapped for a warning, its trash and ✓ Done (■ and the clock
  // through a walkthrough) the page bar's own handlers. Never with an injected
  // bar: that one stands only over a marked frame.
  const hostMode = hostBarMode({
    recLive,
    paused: roundPaused,
    markable: toolsMarkable,
    page: toolsPage,
    waitedOut: foreignSeen.waitedOut,
  });
  const hasUnsentNotes = ann.annotations.some((n) => !n.sent);

  // LEAVING THIS CHAT ASKS, while it holds a round or unsent notes (SPEC §56
  // WS-16, WS-55; owner's timelines, 2026-12-02). The host's doors that swap or
  // close the panel's chat — a ring on the rail, the rail's +, the panel's
  // hide, a drag shut, a link that opens another chat there — all ask the
  // router's leave guard (`WorkspaceHost.openRightView` → `confirmLeave`), and
  // until now nothing was registered: the notes and the tab badges vanished
  // with no word. Registered only in the foreign posture and only while
  // something is held, so every other surface asks exactly what it did. The
  // chat's own doors (← Chats, a recent row) ask the same question; the nav
  // lock already holds them through an armed round. The browser's Back is not
  // a door the router can guard (router.ts `guarded`).
  const [leaveAsk, setLeaveAsk] = useState<LeaveHeld | null>(null);
  const [leaveQuestion] = useState(() => createLeaveQuestion(setLeaveAsk));
  const leaveNow = useRef<() => LeaveHeld | null>(() => null);
  leaveNow.current = () => {
    const a = annRef.current;
    const unsent = unsentCount();
    if (!foreign || !a) return leaveHeld(0, false, false, unsent);
    const r = recorder.snapshot().state;
    return leaveHeld(
      a.store.pending().length,
      roundOnNow(),
      r === "starting" || r === "recording",
      unsent,
    );
  };
  /** The question, and on a yes every send still on its way is discarded —
   *  read at the answer, so one begun while the question was up goes too: the
   *  chat it was typed in is being left (review). Both roads use it: the
   *  chat's own doors and the router's guard. */
  const askHeld = async (held: LeaveHeld | null): Promise<boolean> => {
    const ok = await leaveQuestion.guard(held);
    // Only an ANSWERED question discards: nothing held asks nothing and leaves
    // every send as it was.
    if (ok && held) {
      for (const id of untakenSends.current) discardedSends.current.add(id);
      // …and the parked lines go NOW, not at the hop: a send that ends in
      // between would drain the next one into a send nobody marked (Bugbot).
      for (const e of outboxRef.current) if (e.payload.bubble) controller.dropOptimisticUser(e.payload.bubble);
      emptyOutbox();
    }
    return ok;
  };
  const askHeldRef = useRef(askHeld);
  askHeldRef.current = askHeld;
  askLeave.current = () => {
    const held = leaveNow.current();
    return held ? askHeld(held) : confirmLeave();
  };
  // Only the chat the panel SHOWS: one kept hidden behind it (panel-chats) is
  // not the one a door would leave, and the router asks only the newest guard.
  const seatHidden = !!props.seatHidden;
  const leaveGuarded = foreign && !seatHidden && (roundOn || hasUnsentNotes);
  useEffect(() => {
    if (!leaveGuarded) return;
    // Read LIVE at the knock: a round that ended a moment ago asks nothing.
    return registerLeaveGuard(() => askHeldRef.current(leaveNow.current()));
  }, [leaveGuarded, leaveQuestion]);
  // A FIRST SEND ON ITS WAY IS A TASK, NOT AN EMPTY CHAT (2026-12-15). The
  // panel's home follows the active tab only while it is empty ("if there is a
  // task then don't switch", owner 2026-12-07), and the host reads "empty" off
  // `_right`, which names no session until `start` answers. Between the send
  // and that answer the words have left the box (the Home's draft hold, D1663,
  // went with it) and sit in this chat's bubble: a tab switch then re-pointed
  // the panel at the other folder's home and this chat, naming nothing yet,
  // was not kept — the message ran on, out of sight. So this chat holds its
  // folder the way a draft does while its send is out. Read off the send latch
  // (`sendLocked`), not `inChat`: a refused start, a chat queued behind a
  // limit or a Stop before the answer releases the latch, and none of them may
  // pin the panel to this folder for good. The WHOLE latch, not only until the
  // session id lands: that id reaches `_right` through the throttled params
  // store (up to 400 ms later), and the latch lifts only once the run is live.
  // A follow-up holds too, harmlessly: `_right` already names its session, so
  // the home-follow never asks.
  const firstSendOut = foreign && !seatHidden && sendLocked;
  useEffect(() => {
    if (!firstSendOut || !file) return;
    return registerDraftHold(file, () => true);
  }, [firstSendOut, file]);
  // A question left up when this chat goes or is hidden (the browser's Back
  // took it): the door that asked does nothing.
  useEffect(() => {
    if (seatHidden && leaveQuestion.open()) leaveQuestion.answer(false);
  }, [seatHidden, leaveQuestion]);
  useEffect(() => () => leaveQuestion.answer(false), [leaveQuestion]);
  // LEFT, BUT KEPT: the panel keeps a chat mounted behind the next one, so
  // leaving is no unmount and the hosted teardown's keep-only stop never ran.
  // A comment round pauses by itself (a hidden chat is told there is no page,
  // and re-arms when shown); a LIVE walkthrough would keep recording a page
  // nobody marks — it gets the teardown's own stop: kept, never transcribed or
  // sent (`forceOff`).
  useEffect(() => {
    if (!foreign || !seatHidden) return;
    const r = recorder.snapshot().state;
    if (r === "starting" || r === "recording") annRef.current?.machine.forceOff();
  }, [foreign, seatHidden, recorder]);
  const leaveModal = leaveAsk ? (
    <LeaveChatModal
      held={leaveAsk}
      onLeave={() => leaveQuestion.answer(true)}
      // FINISH, AND STAY: the send is not synchronous (the card's commit, the
      // page's picture, the upload), so the door is refused and the reader
      // presses it again once the notes are away — then nothing is held and
      // it simply goes. A refused send keeps the round and says why, as ✓ Done
      // does.
      onDone={() => {
        leaveQuestion.answer(false);
        void finishRound();
      }}
      onStay={() => leaveQuestion.answer(false)}
    />
  ) : null;

  const card = useMemo(
    () => ({
      file,
      sessionId: state.sessionId ?? "",
      controls,
      status: state.status,
      // HOW FULL THE WINDOW IS, for the composer's context meter. Straight off
      // the controller — it moves with the transcript and with nothing else, so
      // the landing composer (no conversation) and a brand-new chat both get
      // `null` and draw no meter.
      context: state.context,
      // Whose live host the context popover asks for `/context`'s split.
      runId: state.runId ?? state.lastRunId,
      onSend,
      onFollowUp,
      onStop,
      // ONLY INSIDE A CHAT (FIX-9). T focuses the box from `enterChat()`
      // (T:13087-13094) — which runs on a send from the landing, on opening a
      // recent row, on "new chat", and on a BOOT that arrives carrying a
      // `session_id`/`run` (T:19267) — and from nowhere else. The landing page
      // never takes the keyboard: `focusBox` has exactly three callers and not
      // one of them is boot.
      //
      // Native focused on MOUNT, unconditionally, so the landing came up with
      // `:focus-within` already true and its composer painted
      // `--border-strong` where legacy paints `--border` — the whole of the
      // measured "composer border colour" delta — and opening a file with the
      // panel on moved the reader's keyboard into the chat.
      //
      // `&& inChat` gets both halves from one expression, because the flip to
      // true is a re-render and the composer's focus effect is keyed on this
      // prop: no focus on the landing, focus the moment a conversation is
      // entered, which is `enterChat` exactly.
      autoFocus: props.autoFocus && inChat,
      ...(props.smallCard ? { smallCard: true, smallCardShown: !!props.smallCardShown } : {}),
      ...(props.composerAlwaysOpen ? { alwaysOpen: true } : {}),
      columnRef,
      onNavigate,
      boxRef,
      // The nav lock reaches BOTH composers' When pills — and a Send that would
      // schedule (T:12075/12099 guarded the old `.schedbtn` the same way) —
      // unlike the schedule block, which is chat-only. This is the guard for
      // the hand and the keyboard, which `pointer-events: none` never stopped.
      navLocked: ann.locked,
      navLockedReason: NAV_LOCKED_REASON,
      // Pictures — and NOTES — alone are sendable, with no words at all
      // (T:17903, and ✓ Done's whole gesture: a round of comments IS the
      // message).
      // ...and the ONE predicate the send path and ✓ Done read as well
      // (`ann/store.isSendableNow`): a chip with neither words nor a recording
      // stamp is not a sendable note, so Send must not light up for one — a
      // single click in Comment mode makes exactly that chip, and the three
      // answers used to disagree about it.
      //
      // ASKED AT THIS MOMENT, because a walkthrough's marks are stamped long
      // before their words land: while it records or settles a wordless mark is
      // not sendable, so Send does not light up for one and `beginSend` (which
      // filters by the same predicate) cannot fold it into a line the reader
      // typed meanwhile. Sending it there uploaded an empty note and the
      // transcript then wrote words onto it after it was stamped `sent`
      // (Bugbot, PR #1074).
      // The scheduler handoff's two directions (owner E2E R1, F4): what the
      // tray holds when Continue is pressed, and the paths that come back with
      // "Back to chat" (task-shots copies, registered as real paths — no
      // upload, `useAttachments.addPaths`).
      attachments: () => attach.items,
      // A SESSION'S COMPOSER SEEDS ITS TRAY FROM THE RECORD, the same way it
      // seeds its words: that draft is this conversation's unsent message, and
      // half of one is not it. Task-shots copies, registered as real paths — no
      // upload (`useAttachments.addPaths`).
      //
      // A SESSION-LESS COMPOSER NEVER CALLS IT (Akshil, 2026-09-16): its record
      // is an Upcoming row, "Back to chat" from that card lands on a CLEAN box,
      // and a tray re-filled from a row nobody opened would be the same
      // disagreement in files.
      //
      // AND THE PROMISE IS HANDED BACK, not swallowed (Bugbot 4027549715).
      // `addPaths` commits the chips PAST AN AWAIT, so the render that paints
      // the restored words still has an empty tray — and the composer's
      // autosave, told the record already held these files, pushed that empty
      // tray over them. It holds its writes until this resolves.
      onRestoreAttachments: (paths: string[]) => attach.addPaths(paths),
      // Emptying the tray is the other half: an adopted record, an answered
      // unsent-message question, and a scheduled send once the files are on
      // the task (`useAttachments.discard`).
      onDiscardAttachments: attach.discard,
      hasAttachments:
        attach.items.length > 0 ||
        ann.chips.some((c) => isSendableNow(c.note, walkthroughOwns(ann.mode))),
      // THE SAME FACT, LIVE, for the send ✓ Done fires one microtask after
      // committing a note: the line above is a render-time snapshot and is a
      // paint behind that write, which is how a round could be disarmed with
      // nothing sent (`ann/useAnnotations.hasSendable`, Akshil 2026-09-17).
      hasAttachmentsNow: ann.hasSendable,
      // ... but not while one of them is still on its way: `take()` leaves a
      // `pending` chip in the tray, so a send fired now would go out WITHOUT
      // the files whose chips made it sendable (Bugbot, PR #1064).
      //
      // AND THE CAMERA COUNTS, even though it plants no chip. `capture()` puts
      // nothing in the tray until the bytes are in hand — the seat swap is the
      // whole of its commit — so its window (up to the native path's several
      // seconds on a large pane) was invisible to this gate: the flash had
      // already fired, so the picture LOOKED taken, an Enter in that window went
      // out without it, and it then landed in the tray for the NEXT message. T
      // holds the send for the in-flight shot for the same reason
      // (`shotBusy`/`shotAttachPane`); `capturing` is that flag.
      attachPending: attach.capturing || attach.items.some((a: Attachment) => a.pending),
      chips: (
        <>
        {breakoutChip}
        <AttachTray
          items={attach.items}
          paneNoun={pane.paneNoun}
          onOpen={setViewing}
          onRemove={attach.remove}
          notice={attach.refusal}
        >
          {/* The SAME pill a screenshot's chip is, in the same row: both are
              things this message is about to carry and both come off with the
              same ✕ (T:927). The tray renders them first. */}
          <AnnChips
            items={ann.chips}
            onEdit={ann.editNote}
            onRemove={ann.removeNote}
            {...(foreign && hasShowPage ? { onShowPage: showPage } : {})}
          />
        </AttachTray>
        </>
      ),
      // T:8505 — whichever composer is mounted hands its send in, for the
      // walkthrough's auto-submit and for ✓ Done.
      submitRef: submitBox,
      insertRef: insertBox,
      // THE SEND WINDOW, for the button's title only: a line that arrives while
      // it is shut is PARKED by `dispatchSend`, never refused.
      sendBusy: sendLocked,
      // THE OUTBOX'S SEAT IN THE COMPOSER: the count for the hint line, ↑ to
      // pull the newest parked line back, Ctrl+X to stop and send now, Ctrl+Enter to hold.
      queuedCount: outboxCount,
      notSentCount,
      onPullQueued,
      onUnqueue,
      history: promptHistory,
      onSendNow,
      onSendHeld,
      onSendQueuedNow,
      hasQueued,
      onPaste,
      onAttachFiles,
      dictate,
      walkthroughFailed,
      // The chip row is ABOVE the control row and changes the composer's height,
      // never the row's width — but T re-measures on exactly this kind of change
      // (its MutationObserver watches the rows' subtree), and the footnote's
      // two-line budget is measured in the same pass (T:12455-12474).
      fitRevision: attach.items.length + ann.chips.length,
      // The composer closes for as long as the schedule holds a pending message
      // for this session — box AND When pill, off the SAME answer (T:17217-17246).
      // The SEND button is deliberately left alone: while a run is live it is
      // the STOP button, and a chat that cannot stop its own running turn is a
      // worse state than the one this feature prevents.
      // …AND FOR AN AGENT SWITCHED OFF IN PREFERENCES (D17): same closed box,
      // its own sentence, and the link to the switch under it.
      ...(picking
        ? {
            pickPlaceholder: "Ask the breakout · Enter starts it",
            pickSubmit: {
              canStart: breakoutSel.size > 0,
              onStart: (text: string) => {
                openBreakoutFor([...breakoutSel], text, withExpert);
                setPicking(false);
                setBreakoutSel(new Set());
              },
            },
            pickStartRef,
          }
        : {}),
      blocked: sched.blocked || agentOff || rcConnecting,
      blockedPlaceholder: agentOff
        ? `${agentLabel(state.backend)} is turned off in Preferences.`
        : rcConnecting ? REMOTE_CONTROL_CONNECTING : sched.placeholder,
      blockedReason: agentOff
        ? `${agentLabel(state.backend)} is turned off in Preferences.`
        : rcConnecting ? REMOTE_CONTROL_CONNECTING : sched.reason,
      blockedNote: agentOff ? (
        <>
          {agentLabel(state.backend)} is turned off in Preferences.{" "}
          <a href={AGENT_PREFS_URL} onClick={(e) => { if (takeNewTabClick(e, AGENT_PREFS_URL)) return; e.preventDefault(); onNavigate(AGENT_PREFS_URL); }}>
            Turn it on
          </a>
        </>
      ) : rcOn ? (
        <RemoteControlNote view={rc.view} onStop={rc.stop} />
      ) : undefined,
      slashCommands,
      onLocalCommand,
      // ONLY INSIDE A CONVERSATION. `card` is spread into `Home`'s composer as
      // well as the chat's, and a hand-back is about the turn that was running
      // — the landing has none.
      ...(stranded && entered ? { restore: stranded } : {}),
      ...(props.extraParams ? { noSchedule: true } : {}),
      ...(props.settingsFixed ? { settingsFixed: true } : {}),
    }),
    [
      props.extraParams,
      props.settingsFixed,
      picking,
      breakoutSel,
      withExpert,
      openBreakoutFor,
      file,
      state.sessionId,
      state.backend,
      agentOff,
      rc.view,
      rc.stop,
      state.status,
      state.context,
      state.runId,
      state.lastRunId,
      controls,
      onSend,
      onFollowUp,
      onStop,
      props.autoFocus,
      props.smallCard,
      props.smallCardShown,
      props.composerAlwaysOpen,
      // The enter transition IS the focus trigger (see `autoFocus` above).
      inChat,
      onNavigate,
      boxRef,
      stranded,
      entered,
      sendLocked,
      outboxCount,
      notSentCount,
      onPullQueued,
      onUnqueue,
      promptHistory,
      onSendNow,
      onSendHeld,
      onSendQueuedNow,
      hasQueued,
      attach.items,
      attach.remove,
      // THE CAMERA'S OWN WINDOW (D7). `attachPending` reads `attach.capturing`,
      // which moves without the tray moving (a capture puts nothing in `items`
      // until the bytes land), so without it here the send gate went stale for
      // the whole of the in-flight shot. It was masked only by `onPaste`
      // depending on the whole `attach` object — a coincidence, not a dep.
      attach.capturing,
      onPaste,
      onAttachFiles,
      dictate,
      walkthroughFailed,
      pane.paneNoun,
      ann.chips,
      ann.hasSendable,
      // THE MOMENT `hasAttachments` IS ASKED AT: while a walkthrough records or
      // settles its wordless marks are not sendable, so the Send affordance has
      // to be recomputed when the mode moves and not only when the chips do.
      ann.mode,
      // The Schedule seat's guard reads it, so the card has to be rebuilt when
      // the lock moves — otherwise the seat stays live through the whole of an
      // armed round.
      ann.locked,
      ann.editNote,
      ann.removeNote,
      sched.blocked,
      sched.placeholder,
      sched.reason,
      slashCommands,
      onLocalCommand,
      foreign,
      hasShowPage,
      showPage,
    ],
  );
  /**
   * THE SPENT ANCHOR IS REMOVED WITH `replace` (T:12978-12984, P4-20).
   *
   * T argues it: "arriving on the message is not a place anyone navigated to
   * twice, and a Back that re-fired the flare would be a history entry nobody
   * made. Left behind it would also re-scroll a reload the reader has since
   * scrolled away from."
   *
   * A bare `set` reaches the replace path only while no gesture has happened on
   * the document (`params/store.ts:292`), which is not guaranteed here at all:
   * the anchor is spent when the turn it names is on screen, which is usually
   * after the reader has clicked something.
   */
  const onAnchorSpent = useCallback(
    () => params.set({ msg: null }, { history: "replace" }),
    [params],
  );

  /**
   * T:17198-17213 — a bottom-pinned transcript is put back at the bottom when
   * the banner appears, because the banner SHRINKS the scrollport.
   *
   * ONLY A PINNED ONE. This used to write `scrollTop = scrollHeight` off a raw
   * `.chat-logwrap` lookup, which jumped a reader who had scrolled up to the
   * latest turn the moment a pending message landed (Bugbot, PR #1075). T
   * calls `followBottom()` here, not `scrollBottom()`, and that function is
   * the follow FLAG's — so the port asks the flag too, through the handle the
   * scrollport lends out (`Transcript`'s `followRef`).
   *
   * The flag, not a geometry read taken here: this banner shrinks the
   * scrollport as it appears, so by the time an effect could measure, the gap
   * to the tail has crossed any threshold because the VIEWPORT moved and not
   * because the reader did (T:17211-17213). A flag survives a resize.
   */
  const transcriptFollow = useRef<(() => void) | null>(null);
  /**
   * "WHILE YOU WERE AWAY" (.claude-design/session-recap.md).
   *
   * The three facts the hook cannot read for itself:
   *
   *   * `recapAnchor` — WHERE the transcript stands. The last user turn's uuid,
   *     because assistant turns carry none (protocol/recap.ts);
   *   * `hasDraft` — read off the TEXTAREA, not off state. The composer's text
   *     is its own `useState` and only that component can see it (Composer's
   *     `submitRef` note says so in as many words), and `boxRef` is the seat
   *     this file already holds for exactly that reason. A function, sampled at
   *     the moment of the check, so nothing here re-renders per keystroke.
   */
  const recapFor = useMemo(() => recapAnchor(state.turns), [state.turns]);
  const hasDraft = useCallback(
    () => !!boxRef.current && boxRef.current.value.trim().length > 0,
    [boxRef],
  );
  /** The mount's own box, for the hook's on-screen check — a getter because
   *  the ref is null on the render that binds the listeners and only the check
   *  runs late enough to have it. */
  const recapRoot = useCallback(() => rootRef.current, [rootRef]);
  // The chat recap switch (default on): off means no fold anywhere and no
  // endpoint call; on, the fold also shows on open (see `useAwayRecap`
  // `eager`), not only after an absence. Subscribed, so toggling it in
  // Preferences reaches an open chat (storage broadcast).
  const recapOn = useChatRecapEnabled();
  const away = useAwayRecap({
    file,
    sessionId: state.sessionId,
    forUuid: recapFor,
    running,
    hasDraft,
    // TWO facts: this mount being a conversation rather than the landing, and
    // the host having said this is the chat the reader opened (`recap`,
    // above), plus the Preferences switch (default on).
    enabled: inChat && !!props.recap && recapOn,
    eager: recapOn,
    root: recapRoot,
  });
  // Heads-up notes (server: claude_agent/headsup.py): a side check polled while
  // a turn runs. Claude chats only. The card clears itself after the reader's
  // next two messages, counted off the transcript's own user rows.
  const userTurnCount = useMemo(() => countUserTurns(state.turns), [state.turns]);
  // The heads-up's "Ask in chat" goes through the page's own send path, so the
  // send latch, outbox parking, queue admission and optimistic bubble all apply.
  const headsupSend = useMemo(
    () => ({
      sendFollowUp: async (t: string) => onFollowUp(t),
      sendMessage: async (t: string) =>
        onSend(t, { model: defaults.model, effort: defaults.effort, permission: defaults.permission }),
    }),
    [onFollowUp, onSend, defaults.model, defaults.effort, defaults.permission],
  );
  // A BREAKOUT CARD'S FIRST MESSAGE: typed while picking, sent once on mount
  // (the context rides on it, as on any first send). The ref holds it across a
  // strict-mode replay; the store forgets it so a remount cannot resend.
  const breakoutPromptSent = useRef(false);
  useEffect(() => {
    const text = props.breakout ? props.breakoutPrompt : undefined;
    if (!text || breakoutPromptSent.current) return;
    breakoutPromptSent.current = true;
    props.onBreakoutPromptSent?.();
    onSend(text, { model: defaults.model, effort: defaults.effort, permission: defaults.permission });
  }, [props.breakout, props.breakoutPrompt, props.onBreakoutPromptSent, onSend, defaults.model, defaults.effort, defaults.permission]);
  const headsup = useHeadsUp({
    runId: state.runId || state.lastRunId || "",
    running,
    enabled: inChat && chatBackend === "claude",
    userTurns: userTurnCount,
    controller: headsupSend,
  });
  // The task number this session is (`#session`, T:12696 showSession). Read here
  // rather than inside the topbar so the landing's kebab and the erase dialog
  // see the same one answer.
  //
  // A CHAT THAT HAS NEVER RUN IS ASKED ABOUT BY ITS LEADER. Its `/api/tasks` row
  // is keyed `pending:<entry id>` — there is no session to key on — and that key
  // is all `useTaskId` ever compares, so the same read answers for both kinds of
  // conversation.
  const taskKey = state.sessionId || (leaderId ? PENDING_KEY_PREFIX + leaderId : "");
  const listedTaskId = useTaskId(taskKey);
  // …and the three sources in freshness order (`sched/waiting.headerTaskId`), so
  // a queued chat wears its number from the admission rather than waiting a poll
  // interval for a listing to repeat it.
  const taskId = headerTaskId(listedTaskId, sched.rec?.task_id, admitTaskId);
  /** Has this conversation NEVER RUN, because its first message is still in its
   *  folder's line? What the kebab drops its terminal and archive items on —
   *  there is no transcript to continue in a terminal and nothing to archive.
   *
   *  `!state.sessionId` IS THE WHOLE QUESTION, and the row's `queued` only
   *  narrows it (🟡 review, 2026-09-12). A chat WITH a session whose folder
   *  happens to be held is filed `queued` too — it is waiting for its next
   *  message, not for its first — and reading that word alone took Archive and
   *  Continue away from a real conversation with a real transcript for as long
   *  as somebody else held the folder.
   *
   *  `inChat` gates it because the LANDING's one item is "New session in
   *  terminal", which is about no conversation at all and must never be taken
   *  away. */
  const queuedChat =
    inChat && !state.sessionId && (sched.rec?.status === "queued" || !!leaderId);
  /** …and the other thing this chat's row can say: the plan's usage limit
   *  stopped this session and it starts again at a known time — "paused ·
   *  resumes 4:00 AM" at the top of the pane. "" on every ordinary chat.
   *
   *  READ FOR `taskKey`, NOT OFF `sched.rec` (Bugbot PR #1124). That row is
   *  fetched only while the scheduled-message card is drawn, so a session that
   *  hit the limit with nothing waiting behind it — the ordinary case — had no
   *  row and the header said nothing at all. `useLimitWord` asks for this
   *  conversation's own row, on mount and on `tasks-changed` (which the
   *  comeback's own POST rings), floored at five seconds. */
  // Only where the header is drawn, and only under the flag: the read is one
  // listing per hook instance, and a cards wall mounts a dozen.
  // …or where a host's head seats it (`headGitHost`): the paused word rides
  // the host's seat there, as it rode the slim line.
  const pausedWord = useLimitWord(
    queueOn && (showHead || !!props.headGitHost || !!props.headStatusHost) ? taskKey : "",
  );
  // A TURN ON SCREEN IS NOT PAUSED (Akshil, 2026-12-07): the word is the last
  // listing read's, and a resumed turn (a comeback, Retry now, a typed
  // "continue") is answering under it until the next read. "running" wins.
  const limitWord = running ? "" : pausedWord;
  /**
   * THE LISTING'S ROW FOR THE CONVERSATION ON SCREEN, for the header
   * (`ui/Topbar.tsx` draws the task side peek's identity block from it).
   *
   * Asked for only while a chat is up — the same window in which the landing's
   * list is NOT subscribed — so the two never hold the listing open at once.
   *
   * THREE ANSWERS, not two (`SessionIdentity`): the row, "not read yet", or
   * "read, and there is no row for this session". Only the last of those is the
   * ✻ Claude line's own state — a brand-new chat — and the middle one draws the
   * header's skeleton, so a deep link no longer wears the wrong identity for
   * the length of an 800-row listing read (Akshil, 2026-09-14).
   */
  //
  // AND ONLY WHERE THE HEADER IS DRAWN (2026-09-15). The Topbar this feeds is
  // taken away by the compact and peek cuts (`{showHead ? …}` below; a peek that
  // opts in with `headerInPeek` keeps a slim one),
  // so a cards wall of twelve tiles held twelve subscriptions for a header none
  // of them renders. The rows are one shared feed now, so the cost is no longer
  // twelve sockets — but it is still twelve listings narrowed and twelve
  // re-renders per change for nothing.
  const head = useSessionTask(
    inChat && showHead ? (state.sessionId ?? null) : null,
    file,
  );
  const tasksOpenHref = onTasksPage && inChat && head.task ? placeTabHref(head.task) : null;
  // The side panel's ← (`onBackPress`): the chat's own home when it is not the
  // file this chat runs on.
  const ownHome = props.placeInHead && inChat && head.task ? taskHomeTarget(head.task) : "";
  backHome.current =
    ownHome && canonFsPath(ownHome) !== canonFsPath((file ?? "").replace(/[/\\]+$/, ""))
      ? { path: ownHome, backend: head.task?.backend && head.task.backend !== "claude" ? head.task.backend : "" }
      : null;
  const tasksOpenNode = tasksOpenHref ? (
    <a
      className="task-head-open is-wordy c-head-open"
      href={tasksOpenHref}
      aria-label="Open this chat's place in a tab"
      data-hint="Open this chat's place in a tab"
      onClick={(e) => {
        if (e.button !== 0 || e.altKey || e.shiftKey) return;
        e.preventDefault();
        openInNewTab(tasksOpenHref);
      }}
    >
      <span className="task-head-open-word">Open</span>
    </a>
  ) : null;
  // …AND THE ROW A HOST'S HEAD SHOWS, for the git menu's pull requests: the
  // chat portals its git menu into the host's head (`headGitHost`), and only
  // the chat that head names is handed that seat — one listing narrowed, not
  // one per kept chat. Nothing else of the chat reads it.
  const hostHead = useSessionTask(
    inChat && !showHead && props.headGitHost ? (state.sessionId ?? null) : null,
    file,
  );
  // …AND THE ROW THE RED-TASK BANNER READS (D1668), wherever the composer is
  // drawn: the head's row when there is one, else its own (the same shared
  // feed, narrowed to this session). A compact tile has no composer and asks
  // for nothing.
  const ownRow = useSessionTask(
    inChat && !compact && !showHead && !props.headGitHost ? (state.sessionId ?? null) : null,
    file,
  );
  const stuckRow = state.sessionId ? (head.task ?? hostHead.task ?? ownRow.task) : null;
  breakoutTitle.current = head.task?.title || undefined;
  // "New chat" until the chat has a session; then its task's title; nothing
  // (no destination shown) for a session whose title is not read yet.
  destTitle.current = state.sessionId ? head.task?.title || null : "New chat";
  // Built AFTER `destTitle` is set for this render (review, PR #2616): read
  // above it, the bar's "→ <chat>" named the chat before a swap.
  const hostBar =
    foreign && !props.seatHidden && props.pageBarHost && hostMode
      ? createPortal(
          <div className="c-tokens c-hostbar">
            <AnnBar
              handlers={annBarHandlers}
              paint={{
                mode: hostMode,
                clock: annBarPaint.clock,
                picker: null,
                destination: destTitle.current,
                warning: PAGE_CANT_MARK + ".",
              }}
            />
          </div>,
          props.pageBarHost,
        )
      : null;
  // The header's last seat: the task's PR chip when the host asked for it (the
  // chip draws nothing for a task that names no pull request), then the
  // host's own node.
  // THE PLACE TAGS (shell/claude-rail PlaceTags): the identity row's right
  // end, for a host that said where it stands — the same tags the rail's
  // small window wears.
  const placeTag =
    head.task && props.pageRoot !== undefined ? (
      <PlaceTags
        scope={railScope(head.task, ownPlace(head.task))}
        at={ownPlace(head.task)}
        pageRoot={props.pageRoot ?? null}
        sessionId={head.task.session_id ?? null}
        web={head.task.web ?? null}
        // The merged head leaves the folder's own name off: a tag that goes
        // nowhere would put it back (reviewer).
        onlyDoor={!!props.mergedHead}
        secondaryOnly
      />
    ) : null;
  // THE UNIFIED HEAD SEATS THE TAGS APART (Akshil, 2026-11-16): a pane IS
  // its place, so the place's own name is not drawn; where in it — Canvas,
  // the node, the file — stands at the head's right end, before the count
  // slot, with its icon (TaskHead `where`). A place with no where-tag (a
  // whole folder, a file) draws none.
  const whereTag =
    placeTag && head.task && hasWhereTag(railScope(head.task, ownPlace(head.task)), ownPlace(head.task)) ? (
      <PlaceTags
        scope={railScope(head.task, ownPlace(head.task))}
        at={ownPlace(head.task)}
        pageRoot={props.pageRoot ?? null}
        sessionId={head.task.session_id ?? null}
        web={head.task.web ?? null}
        // No `onlyDoor` here: that rule keeps the folder's own name off the
        // merged head, and the where-tag never carries it — one with no door
        // is plain text, as on every other head (CodeRabbit on #2287).
        part="where"
      />
    ) : null;
  // A CHAT ON NO PAGE (`placeInHead`, the workspace's panel) names its place
  // in the head's place seat, as a rail card does. (Its Git is the head's git
  // menu now, right after the tags — 2026-12-02.)
  const headPlace =
    props.placeInHead && placeTag && inChat && head.task ? (
      <PlaceTags
        scope={railScope(head.task, ownPlace(head.task))}
        at={ownPlace(head.task)}
        pageRoot={props.pageRoot ?? null}
        sessionId={head.task.session_id ?? null}
        web={head.task.web ?? null}
        part="place"
      />
    ) : undefined;
  // THE HOME'S PLACE TAGS (owner, 2026-12-07: "these pills have them in
  // expanded sidebar as well, in new task chat page — folder pills, folder
  // and file pills"): a chat on no page with no task yet wears the tags its
  // task will — read off its target (claude-rail-lib `homeTask`).
  const homeDir = props.placeInHead && props.pageRoot !== undefined && !inChat ? chatWorkdir(file, pane.noun) : null;
  const homeAt = homeDir && file ? homeTask(file, homeDir) : null;
  // …in the HEAD's place seat, top left, as a chat's are (owner,
  // 2026-12-07: "this should be in top left in the chat instead of below it").
  const homeOwn = homeAt ? ownPlace(homeAt) : null;
  const homeScope = homeAt && homeOwn ? railScope(homeAt, homeOwn) : null;
  // THE CHAT IS FOR ANOTHER PLACE THAN THE ACTIVE TAB'S (ui/PlaceSwitchRow;
  // D1689): the test that makes the head's place tag a door (claude-rail-lib
  // `standsOn`), so the row and the accent tag come and go together.
  // …and a new chat's home that kept its folder after the tab moved (a draft
  // in its box, D1663): its place is its target's (`homeOwn`, below).
  const switchAt: { at: ReturnType<typeof ownPlace>; scope: ReturnType<typeof railScope>; sessionId: string | null; web: TaskWeb | null } | null =
    inChat && head.task
      ? { at: ownPlace(head.task), scope: railScope(head.task, ownPlace(head.task)), sessionId: head.task.session_id ?? null, web: head.task.web ?? null }
      : !inChat && homeOwn && homeScope
        ? { at: homeOwn, scope: homeScope, sessionId: null, web: null }
        : null;
  // A WEB CHAT IS NAMED BY ITS PROFILE on the row (D1742, BT-16): "Chat in
  // Work", whichever of its sites it lives in.
  const switchProfile = switchAt?.web?.profile ? webProfileDir(switchAt.scope, switchAt.at, true) : null;
  const switchPath = switchAt ? (switchProfile ?? chipPath(switchAt.scope, switchAt.at)) : "";
  // TWO TONES (D1698): another PLACE than the tab's is the warning; the same
  // place but another part of it (a node, a file, the whole) the quiet note.
  // …AND IT STANDS ON ANY TAB OF ITS PROFILE (D1742, scope D6): another site
  // of the same profile is no row at all, not the quiet note.
  const switchTone =
    !props.newTaskHere || !props.placeInHead || !switchAt
      ? null
      : switchProfile !== null && standsInProfile(switchProfile, props.pageRoot)
        ? null
        : switchToneOf(
          switchAt.at,
          props.pageRoot,
          // …and a new chat that kept its draft after the tab moved within
          // its place (Akshil, 2026-12-15: an app's index.html home while the
          // tab shows its CLAUDE.md) — its target is the home's (D1698).
          inChat ? head.task?.target : (homeAt?.target ?? null),
          props.newTaskHere.target,
          // the node the server resolved, not the target's spelling (D1698)
          inChat ? head.task?.canvas?.file : (homeAt?.canvas?.file ?? null),
        );
  callHandoffRef.current = (prompt) => card.onSend(prompt, { model: card.controls.model, effort: card.controls.effort, permission: card.controls.permission });
  const placeSwitch =
    switchTone && switchAt && props.newTaskHere ? (
      <PlaceSwitchRow
        tone={switchTone}
        switchBack={
          <PlaceTags
            scope={switchAt.scope}
            at={switchAt.at}
            // THE QUIET NOTE'S PILL IS A DOOR TOO (Akshil, 2026-12-15: "this
            // click on say-hi doesn't work"): its place is the tab's own, so
            // the tags drew the folder as plain text. A folder's or file's
            // pill opens the chat's own part; a canvas keeps its in-place
            // node/Canvas doors (D1698).
            pageRoot={switchTone === "where" && switchAt.at.kind !== "canvas" ? null : (props.pageRoot ?? null)}
            sessionId={switchAt.sessionId}
            web={switchAt.web}
            part="joined"
            doorFace={<SwitchBackFace name={placeName(switchPath)} />}
            doorFaceLabel={placeName(switchPath)}
          />
        }
        placePath={switchPath}
        here={props.newTaskHere.word}
        hereIsFallback={props.newTaskHere.fallback}
        onNewTask={() => {
          // THE WORDS GO WITH IT (Akshil, 2026-12-15: "new task should carry
          // my words"): handed to the new chat's box, and taken out of this
          // one only once they have landed there.
          const box = boxRef.current;
          const words = box?.value.trim() ? box.value : "";
          props.newTaskHere?.open(words, () => writeBoxText(box, "", "replace"));
        }}
      />
    ) : null;
  const homePlace = homeScope && homeOwn ? (
    <PlaceTags scope={homeScope} at={homeOwn} pageRoot={props.pageRoot ?? null} part="place" />
  ) : null;
  // …AND WHERE IN IT, as a chat's head says (Akshil, 2026-12-08: the home's
  // path pill must be the task page's — `folder › index.html`, one crumb).
  const homeWhere =
    homeScope && homeOwn && hasWhereTag(homeScope, homeOwn) ? (
      <PlaceTags scope={homeScope} at={homeOwn} pageRoot={props.pageRoot ?? null} part="where" />
    ) : null;
  // THE GIT BUTTONS (shell/TaskGitMenu; Akshil, 2026-12-02 / 12-03) after
  // the folder tag — after the where-tag when the head shows one — in place
  // of the worktree tag, the worktree hint, the PR tag and the place's git
  // door: the git icon opens Git in a new tab (a dot on it while the hint is
  // live), its chevron opens the worktree switcher (Claude's worktrees only,
  // §7), and the PR button shows the newest PR's number and lists them all.
  // Keyed on the chat's folder, as the worktree menu was.
  const gitTask = showHead ? head.task : hostHead.task;
  const gitMenu = inChat ? (
    <TaskGitMenu
      key={file ?? ""}
      task={gitTask}
      dir={chatWorkdir(file, pane.noun)}
      worktree={
        worktreeTarget && agentCaps.worktrees
          ? {
              file: file as string,
              onSwitch: onWorktreeSwitch,
              request: wtRequest,
              running,
              onReady: onWorktreeReady,
              ...(props.onWorktreeRemoved ? { onRemoved: props.onWorktreeRemoved } : {}),
            }
          : null
      }
      hint={shownHint}
    />
  ) : null;
  // THE SLIM LINE'S SEAT (the legacy Topbar, a peek that opts in): the task's
  // PR chip when the host asked for it, then the host's own node.
  const headerExtra =
    props.prChip && head.task ? (
      <>
        <TaskPrChip task={head.task} />
        {props.headerExtra}
      </>
    ) : (
      props.headerExtra
    );

  // THE MERGED HEAD (`mergedHead`, the explorer's folder sidebar): when the
  // strip would hold nothing but `← Chats` and the menu, those two ride the
  // identity row as its lead and tail instead of a row of their own. Any seat
  // that has something to say (a target, the picker, the view toggle) keeps
  // the two-row layout. The view toggle only shows when there is a pane
  // (viewClassNames drops `narrow` for a no-pane chat).
  const mergedHeadRow =
    !!props.mergedHead &&
    inChat &&
    showHead &&
    !compact &&
    !peek &&
    !(annTarget && !props.noAnnTools) &&
    host !== "anntools" &&
    !(narrowView.narrow && !pane.noPane && !props.noAnnTools);
  // One definition each, placed by the strip or by the merged `Topbar`.
  const backBtn = (
        <button
          type="button"
          className="c-back"
          // AND WHY, while it is locked (T:6896 writes exactly this
          // sentence onto `#back.title` and clears it on unlock). It goes
          // into the accessible NAME as well as the `title`, because
          // `disabled` takes the button out of tab order: a hover-only
          // answer is no answer for a control the keyboard cannot land
          // on, and a dead way-out that will not say why is the one
          // refusal face worth spelling twice.
          aria-label={
            ann.locked ? "Back to chats — " + NAV_LOCKED_REASON : "Back to chats"
          }
          title={ann.locked ? NAV_LOCKED_REASON : undefined}
          // PR3: locked while a comment round or a walkthrough owns the
          // page (`useAnnotations().locked`) — leaving mid-round would
          // orphan the notes. Main moved Back from the top bar into this
          // strip (P2-1), so the lock moved with it.
          disabled={ann.locked}
          aria-disabled={ann.locked ? "true" : "false"}
          onClick={onBackPress}
        >
          ← Chats
        </button>
  );
  // BREAKOUT PICK MODE: the composer-side door toggles it, open while a run is
  // going too (the breakout is its own run). Entering pre-selects the latest
  // exchange that is neither streaming nor pending. Placed by the strip, or as
  // the merged head row's tail (that layout has no strip).
  const togglePicking = () => {
    if (picking) {
      setPicking(false);
      setBreakoutSel(new Set());
      return;
    }
    const pre = pickDefault(controller.getState().turns);
    setBreakoutSel(new Set(pre));
    setWithExpert(undefined);
    setPicking(true);
  };
  const startBreakout = () => {
    if (!breakoutSel.size) return;
    // The composer spends its words into the breakout's first message.
    if (pickStartRef.current) pickStartRef.current();
    else {
      openBreakoutFor([...breakoutSel], undefined, withExpert);
      setPicking(false);
      setBreakoutSel(new Set());
    }
  };
  // The same gate the bar's old button had: the kebab item and the right-click
  // on a message both start a breakout under it.
  const breakoutGate = !!(
    props.onBreakout && inChat && chatBackend === "claude" && state.sessionId && file
  );
  gateRef.current = breakoutGate;
  const togglePickingRef = useRef(togglePicking);
  togglePickingRef.current = togglePicking;
  const stableToggle = useCallback(() => togglePickingRef.current(), []);
  const { onBreakoutControl } = props;
  useEffect(() => {
    onBreakoutControl?.({ available: breakoutGate, picking, toggle: stableToggle });
  }, [onBreakoutControl, breakoutGate, picking, stableToggle]);
  useEffect(() => () => onBreakoutControl?.(null), [onBreakoutControl]);
  // ESCAPE WHILE PICKING cancels the pick and nothing else: captured on window
  // so no outer Escape handler (peek, side pane, sidebar) sees it first.
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const a = document.activeElement as Element | null;
      if (a?.closest?.("[role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']")) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      setPicking(false);
      setBreakoutSel(new Set());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking]);
  const kebabMenu = (
      <Kebab
        {...(breakoutGate ? { breakout: { picking, onToggle: togglePicking } } : {})}
        // OPEN IN TASKS (off the Tasks page): only a chat with a task
        // row — the landing and a never-run chat have none to open.
        {...openInTasksProps(
          openInTasksItem({
            on: headUnified,
            taskKey: inChat ? (head.task?.key ?? null) : null,
            onOpen: (href) => void navigateUrl(href),
          }),
        )}
        file={file}
        sessionId={inChat ? (state.sessionId ?? "") : ""}
        btnRef={kebabBtn}
        running={running}
        // Only a RUNNING turn's hold is lifted by its open card: a
        // `stopping` turn with a card still painted is a process on its
        // way out, and the menu waits for it like before.
        asking={!!openCards && state.status === "running"}
        landing={!inChat}
        onErased={onErased}
        // ARCHIVE LEAVES THROUGH THE SAME DOOR DELETE DOES (Akshil,
        // 2026-10-14): the task is filed, so the page goes back to the
        // landing rather than staying on a transcript the reader has just
        // put away. `onBack`, not `onErased`: the transcript still EXISTS,
        // so there is no comment mode to tear down ahead of the hop (the
        // item is greyed while one holds the page anyway), and the
        // composer's leave guard keeps its say — a Cancel on unsent text
        // leaves the reader on the filed chat, menu reading "Unarchive",
        // which is the honest state. The Tasks page's peek is the other
        // surface and has its own rule (`advancePast` slides to the next
        // row); this is the chat page's.
        onArchived={onBack}
        // PR3: Archive and Delete both carry the reader off this chat,
        // and a comment round or a walkthrough is about the app beside it
        // — the same nav lock that greys ← Chats and every recent row
        // (`annNavLocked`, T:6888/18181/18779).
        locked={ann.locked}
        lockedReason={NAV_LOCKED_REASON}
        // WAITING WORK OFFERS NEITHER A TERMINAL NOR A FILE (Akshil,
        // 2026-09-12). The row says `queued`, or this conversation is a
        // message that has never run — either way there is no session to
        // resume and nothing finished to put away. Delete stays: calling
        // the message off is exactly what a reader wants here.
        queued={queuedChat}
      />
  );
  const kebabEl = (
    <>
      {kebabMenu}
    </>
  );
  /**
   * THE SHARED HEAD (shell/TaskHead): the strip and the identity line
   * as ONE row, in every task view's order —
   *
   *   [× hide pane][← Back to chats] │ ring ★ TASK-nnn title [queue][paused]
   *   [place] │ [worktree · PR][seats: picker · toggle · camera][⋮]
   *
   * The lead is the hide-pane × on the landing (when the host gives one) and
   * ← in a chat; a pane that has no other close keeps its × BEFORE the ← there.
   * The identity is the full block — ring, star, number — in the explorer's
   * pane too. Every seat is the node the strip draws, under the strip's
   * own conditions.
   */
  const hidePaneBtn = props.onHidePane ? (
    <button
      type="button"
      className="task-head-btn c-hide-pane"
      aria-label="Hide the Claude panel"
      data-hint="Hide the Claude panel"
      onClick={props.onHidePane}
    >
      <X size={14} aria-hidden="true" />
    </button>
  ) : null;
  // The queue facts the identity reads (Topbar's `queue`), and their line.
  const headQueue =
    inChat && queueOn
      ? headerQueue(sched.row, waitFacts, waitCount, running || sched.row?.status === "in_progress")
      : null;
  const headLine = headQueue ? queueCaption(headQueue) : null;
  /**
   * A CHAT WITH NO TASK ROW YET still says what it is (Topbar's fallback line,
   * same words): the agent's mark — or, waiting in a line, the queued ring —
   * its name, the target's name, and the task number or the session hash
   * until the number lands; "running" while a turn is live and no pause word
   * is said. Not while nobody has answered (`pending`, the skeleton) — unless
   * a queued line is the answer.
   */
  const fallbackSid = state.sessionId ?? "";
  const fallbackLabel =
    shortTaskId(taskId || knownTaskId(fallbackSid) || "") || (fallbackSid ? fallbackSid.slice(0, 8) : "");
  const fallbackTitle =
    inChat && !head.task && (!head.pending || headLine) ? (
      <span className="c-tb-fallback" title={fallbackSid || undefined}>
        {headLine ? (
          <span className="task-side-peek-status" title="Queued">
            <StatusIcon status="queued" />
          </span>
        ) : (
          <AgentMark backend={chatBackend} className="c-spark" />
        )}
        <span className="c-tb-title">{agentLabel(chatBackend)}</span>
        {props.mergedHead ? null : (
          <span className="c-tb-file" title={name || undefined}>
            {name}
          </span>
        )}
        {fallbackLabel ? (
          <span className="c-session" title={fallbackSid || undefined}>
            {fallbackLabel}
          </span>
        ) : null}
        {!limitWord && running ? (
          <span className="c-tb-run" aria-live="polite">
            running
          </span>
        ) : null}
      </span>
    ) : null;
  // NO TAGS ON THE RIGHT (Akshil, 2026-12-02): the PR tag and the branch tag
  // (2026-11-19's "PR first, then worktree" priority) are the git menu's rows
  // now, behind its one icon on the left (`gitMenu`); only a host's own
  // `headerExtra` keeps a chip seat.
  const unifiedHead = headUnified ? (
    <TaskHead
      className="c-task-head"
      {...(inChat && hidePaneBtn ? { preLead: hidePaneBtn } : {})}
      lead={
        inChat && props.noBack
          ? null
          : inChat
          ? {
              kind: "back",
              label: "Back to chats",
              hint: "Back to chats",
              onPress: onBackPress,
              disabled: ann.locked,
              reason: NAV_LOCKED_REASON,
            }
          : props.onHidePane
            ? { kind: "close", label: "Hide the Claude panel", onPress: props.onHidePane }
            : null
      }
      task={inChat ? head.task : null}
      // Two lines, the rail window's layout (Akshil, 2026-11-17) — and the
      // home's row 1 (crumb + band) when it names its place (2026-12-08).
      twoLine={inChat || !!homePlace}
      star
      {...(fallbackTitle ? { title: fallbackTitle } : {})}
      pending={inChat && head.pending && !headLine}
      running={running}
      queue={headQueue}
      status={inChat ? limitWord : ""}
      place={
        headPlace ??
        (inChat && head.task
          ? (placeTag || props.mergedHead ? null : <TaskPeekProject task={head.task} />)
          : homePlace)
      }
      {...(inChat && whereTag ? { where: whereTag } : !inChat && homeWhere ? { where: homeWhere } : {})}
      chips={inChat && props.headerExtra ? props.headerExtra : null}
      git={gitMenu}
      // The page tools, right before the ⋮ — on the home view too; beside
      // the Tasks page, the Open instead (`tasksOpenNode`).
      tools={onTasksPage && !roundOn ? tasksOpenNode : pageToolsNode}
      seats={
        <>
          <AnnStrip
            paneNoun={pane.paneNoun}
            shown={annTarget && !props.noAnnTools}
            commentShown={!(paneShown && narrowView.narrow && narrowView.view === "chat")}
            capable={ann.capable}
            mode={ann.mode}
            armed={ann.armed}
            capturing={attach.capturing}
            blocked={sched.blocked}
            onScreenshot={() => void attach.capture()}
            onComment={ann.onCommentSeat}
            recSeat={
              <RecControls
                rec={recSnap}
                shown={micShown}
                commentArmed={ann.mode === "comment"}
                blocked={sched.blocked}
                discardable={false}
                onBegin={() => void recorder.begin()}
                onEnd={() => void recorder.end()}
                onDiscard={() => void recorder.discard()}
              />
            }
          />
          {host === "anntools" ? (
            <LeftModePicker modes={pane.decision?.leftModes ?? []} params={params} leftMode={leftMode} />
          ) : null}
          {narrowView.narrow && !props.noAnnTools ? <ViewToggle narrowView={narrowView} /> : null}
            </>
      }
      kebab={kebabMenu}
      // The ring's Archive leaves through the ⋮'s door (`onBack`,
      // the landing); an Unarchive stays on the chat.
      onFiled={(kind) => {
        if (kind === "archive") onBack();
      }}
      // The seat labels fold the way they did on the strip (`.tight`).
      seatsRef={stripRef}
    />
  ) : null;
  return (
   <AgentProvider backend={chatBackend}>
   <CardPolicyProvider value={cardPolicy}>
   <FilePreviewProvider cwd={chatWorkdir(file, pane.noun)} enabled={inChat} sessionKey={state.sessionId}>
    <RemoteControlConfirm open={rc.asking} onGo={rc.start} onCancel={rc.cancel} />
    {leaveModal}
    {hostBar}
    <div
      ref={rootRef}
      onFocusCapture={markFront}
      onPointerDownCapture={markFront}
      className={rootClass(
        props,
        [
          narrowView.classNames,
          split.dragging ? "dragging" : "",
          pane.noPane ? "nopane" : "",
          // T:1466 — A MODE LOCKS THE CHAT: while Comment or Annotate is on, or
          // a recording is still settling, the ways OUT are drawn inert. The
          // notes belong to this chat and this app; leaving would strand them.
          ann.locked ? "annlock" : "",
        ]
          .filter(Boolean)
          .join(" "),
      )}
      data-variant={variantOf(props)}
      {...(file ? { "data-file": file } : {})}
    >
      {paneShown ? (
        <>
          <AppPane
            pane={pane}
            params={params}
            file={file}
            narrowView={narrowView}
            {...(split.width ? { width: split.width } : {})}
            flags={flags}
            watcher={watcher}
            frameRef={setPaneFrame}
            // The frame's own `load` re-wires the six listeners inside the new
            // document and repaints every pin against it (T:8544).
            onFrameLoad={ann.onFrameLoad}
            stageRef={setStage}
            onRemeasure={ann.remeasure}
            annBar={
              <AnnBar
                handlers={annBarHandlers}
                paint={annBarPaint}
                barRef={ann.bindBar}
              />
            }
          />
          <SplitDivider split={split} />
          {/* The ring and the pin host, created into `.c-leftview` — ordinary
              nodes of THIS document, because in the split layout the pane is
              ours (the other two layouts build the same two boxes inside a
              shadow root over there). */}
          <AnnPins stage={stage} onBind={ann.bindPins} />
        </>
      ) : null}
      <div
        className={"c-chat" + (dropping ? " dropping" : "")}
        ref={columnRef}
        // The chat column is the head's window: the pointer anywhere on it
        // shows the head's star and Open (TaskHead `is-hot`), whatever the
        // layout was when the head mounted.
        data-task-window=""
        // DRAG AND DROP ON THE WHOLE COLUMN rather than on the textarea: a
        // target the size of a one-line input is a target people miss, and
        // everything in this column is part of the same message (T:11745-11751).
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {unifiedHead ? unifiedHead : !compact && !peek && !mergedHeadRow ? (
          // ONE HEADER ROW, WHICH IS WHAT T HAS (T:3934-4010, P2-1). `#anntools`
          // is a real layout row above both views and it carries FIVE things:
          // `← Chats` at its left end, then the picker, the three preview seats,
          // the view toggle and `#kebab` riding the right-hand end — on the
          // landing and in the transcript alike (`#chat.home #topbar` hides only
          // the IDENTITY row below, T:1277). Native had split those across three
          // rows — this strip, `.c-hdr-tools` in the top bar and
          // `.c-home-tools` on the landing — so the seats sat on a left-aligned
          // row of their own ABOVE the row that held the ⋮ (Akshil, 2026-09-09:
          // "just follow the UI we had previously").
          //
          // THE ROW IS ALWAYS THERE, and only its CONTENTS answer to the target:
          // T's markup is static and `annPollTarget` hides the three buttons, so
          // a folder listing keeps the row with the way out and the menu in it
          // (T:526 `body.nopane #kebab { margin-left: auto }` is that exact
          // state). `AnnStrip` returns null for itself when there is nothing to
          // photograph.
          <div className="c-anntools" ref={stripRef}>
            {/* The host pane's close, the row's very first seat (`onHidePane`).
                In BOTH views, landing and transcript: the pane is the host's,
                not the conversation's. */}
            {props.onHidePane ? (
              <button
                type="button"
                className="bar-ctl bar-ctl-icon c-hide-pane"
                title="Hide the Claude panel"
                aria-label="Hide the Claude panel"
                onClick={props.onHidePane}
              >
                <X size={16} strokeWidth={2} aria-hidden="true" />
              </button>
            ) : null}
            {/* The way back, at the strip's left end (T:3941). Absent on the
                landing: there is no chat to leave. */}
            {inChat && !mergedHeadRow ? backBtn : null}
            {/* NO SPACER ELEMENT HERE. The slack is `#anncta`'s own
                `margin-left: auto` (T:255-262, chat.css), which is not the same
                thing: a spacer is a flex ITEM, so it kept its 12px gap even
                after collapsing to zero width — and on the landing the seats
                already fill the content box, so the whole group sat +10.34px
                right of legacy's and `⋮` overflowed its 16px padding down to
                5.66px (visual pass 2, FIX-6B). An auto margin contributes 0
                when there is no slack. `.c-hdr-slack` itself stays for the
                composer row that still uses it. */}
            <AnnStrip
              paneNoun={pane.paneNoun}
              // The row itself follows the ANNOTATE TARGET — ours or the
              // host's — because all three seats act on it
              // (`enterNoPane`'s step 6 note).
              shown={annTarget && !props.noAnnTools}
              // NO CAMERA GATE — T RENDERS THIS SEAT IN THE NARROW CHAT VIEW,
              // and the owner's rule is identical UX (visual pass 2, FIX-18).
              // T:3823's `body.view-chat .viewshot { display: none }` has
              // specificity 0,2,1 and LOSES to `#anncta button`, so it never
              // fires: measured live at a 736px pane, `#viewshot` computes
              // `display: flex` and 106px. T's own comment above that rule
              // argues the seat should go ("a view that shows no preview offers
              // no features OF the preview") — but the argument is not what
              // legacy draws, and the pane is parked rather than unmounted here
              // (`pane.css`: `visibility: hidden` keeps a real viewport), so
              // the photograph it takes is a real one. `AnnStrip` keeps
              // `cameraShown` for the hosts that do have nothing to shoot.
              // THE COMMENT SEAT, THOUGH, DOES GO in that view (T:3822
              // `body.view-chat #annbtn { display: none }` — specificity 0,2,1
              // against `#annbtn`'s own 1,0,0, so unlike its neighbour above
              // this one WINS and legacy hides it too): the pane the
              // clicks would land on is parked off screen, so there is nothing
              // to arm against — and arming anyway put the framed document's
              // capture-phase click swallower live over an invisible pane.
              // `useNarrowView`'s `onArriveChat` disarms on ARRIVAL only, and
              // nothing stopped a fresh arm afterwards. Same expression as the
              // camera's, deliberately: it is the same fact about the same
              // pane, and a prop rather than a CSS rule so `useFitStrip` keeps
              // reading a stable node set.
              commentShown={!(paneShown && narrowView.narrow && narrowView.view === "chat")}
              capable={ann.capable}
              mode={ann.mode}
              // `annOn` beside the mode, because the seat follows the READER's
              // mode and the mode value follows the RECORDER's phase — and they
              // part company for the width of an Esc'd transcription.
              armed={ann.armed}
              capturing={attach.capturing}
              // ALL THREE SEATS END IN THE COMPOSER, and a pending scheduled
              // message has it shut (P4R1-2): a picture lands as a chip above
              // the box, a comment round and a walkthrough send their notes
              // through it. The banner right below says why, so the seats carry
              // no second wording of it.
              blocked={sched.blocked}
              onScreenshot={() => void attach.capture()}
              onComment={ann.onCommentSeat}
              recSeat={
                <RecControls
                  rec={recSnap}
                  shown={micShown}
                  commentArmed={ann.mode === "comment"}
                  blocked={sched.blocked}
                  // NO SECOND TRASH IN THE STRIP. Discard moved off the strip
                  // and onto the bar over the app on 2026-09-06 (T:6240-6248,
                  // inventory 02 §I), so the strip carries only Screenshot ·
                  // Comment · Annotate in every state. `RecControls` still
                  // knows how to draw its own trash — a host that has no bar to
                  // put one on can ask for it — but this mount has
                  // `ann/AnnBar`'s, and two identical destructive controls on
                  // screen at once is the decision undone.
                  discardable={false}
                  onBegin={() => void recorder.begin()}
                  onEnd={() => void recorder.end()}
                  onDiscard={() => void recorder.discard()}
                />
              }
            />
            {host === "anntools" ? (
              <LeftModePicker
                modes={pane.decision?.leftModes ?? []}
                params={params}
                leftMode={leftMode}
              />
            ) : null}
            {narrowView.narrow && !props.noAnnTools ? <ViewToggle narrowView={narrowView} /> : null}
            {/* The menu rides the same seat in BOTH views (T's `#kebab` is on
                the one strip they share), so it never appears out of nowhere on
                entering a chat. On the landing it is the one item that can mean
                anything without a session (T:13415). */}
            {kebabEl}
          </div>
        ) : null}
        {inChat ? (
          <>
            {/* Taken away by the compact and peek cuts: the card's own head and
                the popup's own head already say which task this is
                (T:1412-1438). */}
            {headUnified ? null : showHead ? (
              <Topbar
                slim={peek}
                {...(mergedHeadRow
                  ? { lead: backBtn, tail: kebabEl, noProject: true }
                  : {})}
                {...(headerExtra ? { extra: headerExtra } : {})}
                {...(placeTag ? { placeTag } : {})}
                // The hint names where the work is; the menu would only repeat the
                // original checkout's branch.
                worktree={shownHint ? undefined : worktreeMenu}
                worktreeHint={<WorktreeHintChip hint={shownHint} currentPath={chatWorkdir(file, pane.noun) ?? undefined} />}
                sessionId={state.sessionId ?? ""}
                subtitle={name}
                {...(taskId ? { taskId } : {})}
                task={head.task}
                pending={head.pending}
                running={running}
                // THE PLAN'S PAUSE, in the seat "running" rides: a session the
                // usage limit stopped says `paused · resumes 4:00 AM` instead
                // (platform/lib/usage-limit). Read off this chat's own row, which
                // is the same field the Tasks page draws the red ring from.
                status={limitWord}
                // …AND THE QUEUE'S OWN STATE, off this conversation's LIVE row
                // (`useSchedule.row`, the tasks change feed). The Tasks list has
                // always shown a queued chat as a dashed ring and "1st in line ·
                // behind TASK-046"; this header said nothing, so a reader whose
                // send was behind somebody else's run could not tell it from an
                // idle chat (Akshil, 2026-09-17). `Topbar` draws it only while
                // the row says `queued`.
                //
                // …AND THE CARD'S OWN ANSWER WHEN THAT FEED HAS NOT SPOKEN
                // (`headerQueue`, Akshil 2026-09-18). The feed's row is the fast
                // answer and not always AN answer — its long-poll parks while the
                // document is hidden — so a pane left open in a background tab
                // kept a done ring over a send the server had already queued,
                // while the waiting bubble and the card over the box, both fed by
                // `waitFacts`, were right the whole time.
                queue={
                  queueOn
                    ? headerQueue(
                        sched.row,
                        waitFacts,
                        waitCount,
                        running || sched.row?.status === "in_progress",
                      )
                    : null
                }
              />
            ) : props.headGitHost || props.headStatusHost ? (
              // THE HOST'S HEAD IS THE ONE LINE (ChatMount `headGitHost`):
              // the git menu (branch and worktrees, the hint, the task's PRs,
              // Open Git) and the host's extra, portaled into the host's git
              // seat after its folder tag, and no top bar of the chat's own.
              <>
                {props.headGitHost
                  ? createPortal(
                      <>
                        {gitMenu}
                        {/* THE PLAN'S PAUSE, the slim line's own span — here only
                            when the host gave it no seat of its own (below). */}
                        {limitWord && !props.headStatusHost ? (
                          <span className="c-tb-paused" aria-live="polite">
                            {limitWord}
                          </span>
                        ) : null}
                        {props.headerExtra}
                      </>,
                      props.headGitHost,
                    )
                  : null}
                {/* …AND IN ITS OWN SEAT when the host has one (ChatMount
                    `headStatusHost`): beside the identity, on no rung of the
                    head's ladder — the chips fold first, and "paused · resumes
                    4:00 AM" is the one fact the ring cannot carry. */}
                {props.headStatusHost && limitWord
                  ? createPortal(
                      <span className="c-tb-paused" aria-live="polite">
                        {limitWord}
                      </span>,
                      props.headStatusHost,
                    )
                  : null}
              </>
            ) : null}
            <TasksContext.Provider value={tasksById}>
            <AgentPeekContext.Provider value={peekAgent}>
            <AllowDeniedContext.Provider value={allowDenied}>
            <DeniedRiskContext.Provider value={deniedRisk}>
            <ChatBusyContext.Provider value={state.status !== "idle"}>
            <AutoApprovedContext.Provider value={state.autoApproved}>
            <CallHandoff.Provider value={props.breakout ? null : callHandoff}>
            <Transcript
              showLineStop={compact}
              followRef={transcriptFollow}
              onOpenCardVisible={setOpenCardVisible}
              jumpRef={jumpToCard}
              cwd={chatWorkdir(file, pane.noun)}
              state={transcriptState}
              /* "A follow-up is scheduled" only for a booked comeback still
                 pending, and never over a running turn — ours, or one the
                 server's row says the scheduler fired — nor from the moment
                 Retry now is pressed: a Retry now's continue carries the same
                 prompt and is no follow-up (QA 2026-12-07). */
              comebackPending={!running && !sched.busy && !retryPressed && sched.comebackBookedAt > 0}
              /* No second Retry now on the limit card over a turn that is
                 already running (the retry itself, usually). */
              {...(state.sessionId && !comebackBanner && !running ? { onLimitRetry: () => void retryLimitNow() } : {})}
              {...(switchTo && !running && !limitRetrying
                ? { limitSwitch: { label: "Switch to " + switchTo.label, onPick: switchModelRetry } }
                : {})}
              limitRetrying={limitRetrying}
              actions={actions}
              liveMode={state.permissionMode}
              tail={tail}
              pickerMode={defaults.permission}
              msgAnchor={msgAnchor}
              onAnchorSpent={onAnchorSpent}
              {...(debugSent ? { onShowSent: setSent } : {})}
              onPullPending={onPullPending}
              {...(chatBackend === "claude" && !running && !props.breakout ? { onFork } : {})}
              {...(chatBackend === "claude" && props.onBreakout && pickProp ? { pick: pickProp } : {})}
              {...(breakoutGate ? { onBreakoutContext: onContextTurn } : {})}
              onOpenShot={setViewing}
              paneNoun={pane.paneNoun}
              what={file ? "using the chat on " + file : "using the chat"}
              recap={
                headsup.note || away.recap ? (
                  <>
                    <HeadsUp
                      note={headsup.note}
                      onGotIt={() => void headsup.gotIt()}
                      onAsk={() => void headsup.askInChat()}
                      onDismiss={() => void headsup.dismiss()}
                    />
                    {away.recap ? <RecapFold text={away.recap.text} /> : null}
                  </>
                ) : null
              }
              trailing={
                <>
                {/* THE MESSAGES THIS CHAT HAS NOT SENT YET, at their place in the
                    conversation. They are the LAST rows of the transcript by
                    construction — the scheduler sends in `due` order, which for a
                    chat's own sends is the order they were typed, and nothing of
                    this conversation's can be after them — so drawing them
                    immediately under the log IS drawing them in the transcript,
                    without threading a per-turn slot through it for rows that belong
                    to the schedule rather than to the run.

                    DRAWN FROM THE SERVER (`waiting`), which is what makes a reload
                    paint the identical picture. The row the admission puts up a
                    second after Enter is the same row, minted early from the
                    answer and replaced by the server's own on the next poll.

                    NOTHING HERE FOR A FOLLOW-UP INTO THIS CHAT'S OWN RUNNING TURN.
                    Those bubbles are ordinary bubbles the controller posted, they
                    are held by the live host for a matter of seconds, and there is
                    no entry to be behind, to run next, or to delete — so they get no
                    second row, no card, and (under the flag) not even the composer's
                    old footnote. A count of something nobody can act on was three
                    pieces of chrome for a state that resolves itself. */}
                {queueOn &&
                  waiting.map((row) => (
                    <WaitingRow
                      key={row.entryId}
                      row={row}
                      facts={waitFacts}
                      deleting={deleting.has(row.entryId)}
                      onDelete={() => void deleteWaiting(row.entryId)}
                      /* A REPEAT'S SECOND VERB. `delete` on an occurrence skips one
                         run and the template arms the next, so the row offers the
                         thing the reader actually meant — and it posts the TEMPLATE
                         id the row carries, which is the only id that stops it. */
                      onStopRepeat={() => void deleteWaiting(row.entryId, row.stopId)}
                      {...(state.sessionId && row.comeback ? { onRetry: () => void retryLimitNow() } : {})}
                      retrying={limitRetrying}
                    />
                  ))}
                </>
              }
            />
            </CallHandoff.Provider>
            </AutoApprovedContext.Provider>
            </ChatBusyContext.Provider>
            </DeniedRiskContext.Provider>
            </AllowDeniedContext.Provider>
            </AgentPeekContext.Provider>
            </TasksContext.Provider>
            {/* …AND ONE SUMMARY OVER THE BOX. The rows are in a transcript that
                scrolls; this is pinned where the composer is, so a reader twenty
                turns down still knows something of theirs is held, what by, and
                the one press that changes it. */}
            {queueOn && waitCount > 0 ? (
              <WaitingCard
                count={waitCount}
                facts={waitFacts}
                busy={forcing}
                onForceStart={() => void forceStartNow()}
              />
            ) : null}
            {/* DIRECTLY ABOVE THE COMPOSER and kept by BOTH host cuts, which is
                T's own arrangement: `body.chat-compact` and `body.chat-peek`
                take the topbar, the strip, the box and the footnote and leave
                this (T:1412-1438). A compact tile whose chat is shut has to be
                able to say so — it is the only thing in that tile that explains
                why the wall's own composer refuses. */}
            <SchedBlock
              blockers={sched.blockers}
              rec={sched.rec}
              armed={sched.armed}
              refused={sched.refused}
              stopping={sched.stopping}
              tick={sched.tick}
              onStop={sched.onStop}
              cardRef={sched.cardRef}
              {...(state.sessionId ? { onRetry: () => void retryLimitNow() } : {})}
              retrying={limitRetrying}
              retryNote={limitRetryNote}
            />
            {/* FORK NOTICE: the next send starts a NEW session from the message
                above; Cancel puts the hidden turns back. */}
            {state.fork && !props.breakout ? (
              <div className="fork-notice" role="status">
                <span>Forking from an earlier message</span>
                <button type="button" className="fork-notice-cancel" onClick={() => controller.cancelFork()}>
                  Cancel
                </button>
              </div>
            ) : null}
            {/* BREAKOUT PICK MODE: the picked exchanges, above the composer. */}
            {breakoutGate && picking ? (
              <BreakoutSelectionBar
                count={state.turns.filter((t) => t.role === "user" && breakoutSel.has(t.key)).length}
                expert={withExpert}
                onExpert={setWithExpert}
                onStart={startBreakout}
                onCancel={() => {
                  setPicking(false);
                  setBreakoutSel(new Set());
                }}
              />
            ) : null}
            {/* A card is READ, not typed into: compact is the one cut that takes
                the composer away, which is the whole difference from peek
                (T:1412-1422). The strip rides INSIDE the composer's own block
                (between the box and the footnote, T:4203) when there is one,
                and stands alone in the compact tile that has none. */}
            {/* The artifacts strip is Claude's (§7 `artifacts`). */}
            <QueuedStrip
              lines={queuedView.lines}
              running={running}
              onSendNow={onSendQueuedNow}
              onPull={onPullPending}
              compact={compact}
              ready={!state.historyLoading && !state.adopting}
            />
            {/* THE COMPOSER NEVER STEPS ASIDE FOR A CARD (D1583): Stop stays
                reachable while the run is blocked on one; an open question owns
                the box (`boxAnswer`), and a line sent over an approval or plan
                declines it or is its feedback (`toOpenCard`). What is left of
                the old waiting bar is its jump, only while the card is off
                screen. */}
            {!compact && waitKind && !openCardVisible ? (
              <WaitingBar
                kind={waitKind}
                agentName={agentLabel(chatBackend)}
                what={waitingSecretLabel(state.permissions)}
                showJump
                onJump={() => jumpToCard.current?.()}
              />
            ) : null}
            {/* A RED TASK'S WAY OUT (D1668): Retry or Mark as archived,
                directly above the box, never over a turn that is running. */}
            {!compact && !running ? (
              <TaskStuckBanner
                task={stuckRow}
                onLimitRetry={retryLimitNow}
                onRetried={retriedHere}
              />
            ) : null}
            {!compact ? composerTop : null}
            {!compact && pillTarget ? callBlock() : null}
            {!compact && pillTarget ? (
              // A running turn, a blocked composer or a draft with attachments
              // holds the pills: they send a new message of their own words.
              <SuggestionPills
                pills={pills}
                disabled={running || !!card.blocked || attach.items.length > 0}
                onPick={pickPill}
                onHold={holdPills}
              />
            ) : null}
            {!compact ? (
              <Composer
                {...card}
                {...(placeSwitch ? { lead: placeSwitch } : {})}
                {...(cardPlaceholder ? { cardPlaceholder } : {})}
                holdDraft={holdsSecretCard}
                answer={rcLive ? null : boxAnswer}
                onBoxActivity={typingGuard.onActivity}
                {...(agentCaps.bg_tasks && stripTasks.length
                  ? {
                      tasksChip: (
                        <TasksChip
                          tasks={stripTasks}
                          open={tasksOpen}
                          onToggle={toggleTasksPanel}
                          panel={{
                            runId: state.tasksRunId,
                            sessionId: state.sessionId ?? null,
                            parentModel: defaults.model,
                            // The peek is drawn by the shell's overlay (App's
                            // `BreakoutCards`), which an embed and the phone page
                            // do not mount: there the row opens its output inline.
                            ...(peekAgent ? { onPeekAgent: peekAgent } : {}),
                          }}
                        />
                      ),
                    }
                  : {})}
                artStrip={agentCaps.artifacts ? <ArtStrip items={art.items} /> : null}
              />
            ) : agentCaps.artifacts ? (
              <ArtStrip items={art.items} />
            ) : null}
          </>
        ) : (
          <Home
            {...(placeSwitch ? { lead: placeSwitch } : {})}
            snapInvalidation={snapNonce}
            {...card}
            name={name}
            // ON A WEB TAB (D1742): "about this page".
            {...(homeWebPlace ? (homeWebPlace.site ? { path: homeWebPlace.profile } : {}) : homeWeb ? (homeWeb.site ? { path: homeWeb.name } : {}) : file ? { path: file } : {})}
            placeholder={homePlaceholderFor(homeWeb ? "page" : homeWebPlace && !homeWebPlace.site ? "" : pane.noun, agentLabel(chatBackend))}
            recent={recent}
            listed={recentWide}
            split={homeCut}
            onOpenSession={onOpenSession}
            onFillDraft={onFillDraft}
            listsDisabled={ann.locked}
            heldKey={held?.key ?? null}
            // The panel's live listening view (D1786) first, then the one-tap
            // prompts: the web tab's page, else the person's patterns (D1780).
            {...(pillTarget
              ? {
                  actionsRow: (
                    <>
                      {composerTop}
                      {callBlock()}
                      <SuggestionPills pills={pills} disabled={!!ann.locked || !!card.blocked || attach.items.length > 0} onPick={pickPill} onHold={holdPills} />
                    </>
                  ),
                }
              : composerTop
                ? { actionsRow: composerTop }
                : {})}
            heldForm={heldForm}
            heldHanded={handedHere ? handed!.seq : 0}
            onHeldGone={onHeldGone}
            worktree={worktreeMenu}
            holdsPanelDraft={foreign && !seatHidden}
          />
        )}
        {/* THE NOTE COMPOSER'S IDLE HOME (T:7291): ONE node, parked in the chat
            column while it is not lent to the target's document — and parked
            OUTSIDE the home/chat branch, because the round of notes survives the
            first send that leaves the landing. */}
        <AnnPopover handlers={ann.popHandlers} popRef={ann.bindPop} />
      </div>
      <SentPop
        open={!!sent}
        onClose={() => setSent(null)}
        outgoing={sent?.raw ?? ""}
        paneNoun={pane.paneNoun}
        onOpenShot={setViewing}
      />
      {/* ABOVE the popup (z 90 against 80): a picture opened from inside it must
          land ON TOP or the click looks dead (T:1147-1148). */}
      <ShotViewer
        shot={liveViewing}
        paneNoun={pane.paneNoun}
        onClose={() => setViewing(null)}
        onDiscard={onDiscardShot}
      />
    </div>
   </FilePreviewProvider>
   </CardPolicyProvider>
   </AgentProvider>
  );
}

export default ClaudeChat;
