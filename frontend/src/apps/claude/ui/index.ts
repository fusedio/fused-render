// Barrel for the chat's React surface. Composer / chrome / home exports only —
// the transcript, cards and panes append their own below.
export {
  Composer,
  ComposerCard,
  CHAT_PLACEHOLDER,
  HOME_PLACEHOLDER,
} from "./Composer";
export type {
  ComposerProps,
  ComposerCardProps,
  ComposerControls,
} from "./Composer";
export { ModelSelect } from "./ModelSelect";
export { EffortSelect } from "./EffortSelect";
export { PermissionSelect } from "./PermissionSelect";
export { PillSelect } from "./PillSelect";
export type { PillOption, PillSelectProps } from "./PillSelect";
/** The window `blur`/`resize` dismissals Base UI does not cover (T:12602,
 *  T:12605). Exported because the composer's popovers (the pills, the When
 *  menu) all want them. */
export { useDismissOnWindow } from "./useDismissOnWindow";
export type { DismissOnWindowOptions } from "./useDismissOnWindow";
export { WhenSelect } from "./WhenSelect";
export { schedulerUrl } from "../sched/scheduled";
export { Topbar } from "./Topbar";
export type { TopbarProps } from "./Topbar";
export { Kebab, forgetTaskCaches, knownTaskId, useTaskId } from "./Kebab";
export { useLimitWord, LIMIT_REFRESH_MS } from "./useLimitWord";
export { ClaudeMark, CLAUDE_MARK_PATH } from "./ClaudeMark";
export type { ClaudeMarkProps } from "./ClaudeMark";
export { SentPop } from "./SentPop";
export { Home } from "./Home";
export type { HomeProps } from "./Home";
export { HomeCard } from "./HomeCard";
export type { HomeCardProps } from "./HomeCard";
export { Lists, RecentSkeleton, LIST_LABELS } from "./Lists";
export type { ListsProps } from "./Lists";
export { useRecentTasks, useSessionTask } from "./useRecentTasks";
export { ArtifactRow } from "./ArtifactRow";
export type { ArtifactRowProps } from "./ArtifactRow";
export { SnapRow } from "./SnapRow";
export type { SnapRowProps } from "./SnapRow";
export { SchedBlock } from "./SchedBlock";
export type { SchedBlockProps } from "./SchedBlock";
export { ArtStrip, useArtStrip } from "./ArtStrip";
export type { ArtStripProps, ArtStripStore } from "./ArtStrip";
export { Snapshots } from "./Snapshots";
export type { SnapshotsProps } from "./Snapshots";
export { useArtifacts } from "./useArtifacts";
export { useRepairScroll } from "./useRepairScroll";
export { useSnapshots } from "./useSnapshots";
export type { SnapshotsState } from "./useSnapshots";
export {
  computeLists,
  filledTabs,
  isAlone,
  isFilled,
  nextTab,
  LIST_NAMES,
} from "./lists-visibility";
export type { ListCounts, ListName, ListVisibility } from "./lists-visibility";
export {
  MODELS,
  MODEL_LABELS,
  EFFORTS,
  PERMISSION_MODES,
  PERMISSION_LABELS,
  PERMISSION_SHORT,
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  DEFAULT_PERMISSION,
  GROUP_LABELS,
  PILL_ARIA,
  resolveModel,
  resolveEffort,
  resolvePermission,
  useComposerDefaults,
} from "./composer-defaults";
export type { ComposerDefaults } from "./composer-defaults";
export { permissionLabelsFor } from "./composer-defaults";
export { AgentSelect, fixedAgentTitle } from "./AgentSelect";
export { AgentProvider, useAgent } from "./agent-context";
export {
  ago,
  draftHref,
  paneChatUrl,
  paneSlashes,
  sessionTitle,
  taskInPane,
  taskPane,
} from "./list-rows";
export {
  rowNeed,
  pickRowFit,
  fitFlags,
  pickHomeTitleStep,
  HOME_TITLE_STEPS,
  fitSelect,
  measureRowNeed,
  measureTextIn,
  readRow,
} from "./fit";
export type { RowFit, Seat, RowBox } from "./fit";

// ---- transcript / cards (owned by the transcript agent) --------------------
// Restored after this file was overwritten by mistake; if that agent's own
// barrel differs, theirs wins.
export {
  Transcript,
  ANCHOR_FLARE_MS,
  ANCHOR_SETTLE_MS,
  lastAssistantKey,
  lastErrorKey,
  openCardIds,
} from "./Transcript";
export type { TranscriptProps, TranscriptTail } from "./Transcript";
export { Turn } from "./Turn";
export type { TurnProps } from "./Turn";
export { formatStamp, stampTitle } from "./stamp";
export { SegmentView } from "./SegmentView";
export type { SegmentViewProps, SegmentTail } from "./SegmentView";
export { Caret } from "./Caret";
export { MarkdownView, INNER_HTML_SITES } from "./MarkdownView";
export type { MarkdownViewProps } from "./MarkdownView";
export { ToolChip } from "./ToolChip";
export type { ToolChipProps } from "./ToolChip";
export { RunTrigger } from "./RunTrigger";
export type { RunTriggerProps } from "./RunTrigger";
export { ThinkingView } from "./ThinkingView";
export type { ThinkingViewProps } from "./ThinkingView";
export { NoticeView } from "./NoticeView";
export { PermCard } from "./PermCard";
export type { PermCardProps } from "./PermCard";
export { QuestionCard } from "./QuestionCard";
export type { QuestionCardProps } from "./QuestionCard";
export { PlanCard } from "./PlanCard";
export type { PlanCardProps } from "./PlanCard";
export { CardStack } from "./CardStack";
export type { CardStackProps, CardActions } from "./CardStack";
export {
  WorkingLine,
  VERBS,
  retryVerb,
  activityVerb,
  activityDetail,
} from "./WorkingLine";
export type { WorkingLineProps, VerbStats } from "./WorkingLine";
export { NO_TARGET_SAID, TroubleView } from "./TroubleView";
export type { TroubleViewProps } from "./TroubleView";
export {
  CardPolicyProvider,
  createCardPolicy,
  resetCardPolicy,
  cardKey,
  runKey,
  useCardOpen,
  useCardOpens,
  useHoldTail,
  cardOverride,
  type CardPolicy,
} from "./cardPolicy";

// ---- attachments (PR2, inventory 03) --------------------------------------
export { AttachTray, ShotThumb } from "./AttachTray";
export type { AttachTrayProps } from "./AttachTray";
export { ShotViewer, ShotViewerBody } from "./ShotViewer";
export type { ShotViewerProps } from "./ShotViewer";
export { BreakoutContextChip, Receipts } from "./Receipts";
export type { ReceiptsProps } from "./Receipts";
export { AnnStrip } from "./AnnStrip";
export { AttachIcon, MarkerText } from "./AttachIcon";
export type { AttachIconProps } from "./AttachIcon";
export type { AnnStripProps } from "./AnnStrip";
export { useAttachments } from "./useAttachments";
export { fitStrip, useFitStrip } from "./useFitStrip";
export { mergeSendOptions, sendBlocks } from "./sendMerge";
export type {
  Attachments,
  OutgoingAttachments,
  UseAttachmentsOptions,
} from "./useAttachments";
export {
  ATTACH_API,
  failLabel,
  glyphDoor,
  liveViewable,
  prunedLabel,
  previewSrcFor,
  receiptFor,
  receiptsFromWire,
  receiptViewable,
  settleReceipts,
  shotAlt,
  shotNoun,
  shownSize,
  sizeLabel,
  toViewable,
  viewerOpens,
  SHOT_GONE,
} from "./attachApi";
export type { AttachApi, Viewable } from "./attachApi";
export { SentPopBody } from "./SentPop";
export type { SentPopProps } from "./SentPop";
export { RecapFold } from "./RecapFold";
export type { RecapFoldProps } from "./RecapFold";
export { HeadsUp } from "./HeadsUp";
export type { HeadsUpProps } from "./HeadsUp";
export { useHeadsUp, countUserTurns } from "./useHeadsUp";
export type { HeadsUpApi, HeadsUpNote } from "./useHeadsUp";
export { useAwayRecap, AWAY_MS, MAX_FAILURES } from "./useAwayRecap";
export type { AwayRecapOptions, AwayRecapResult } from "./useAwayRecap";
export { CommandMenu, MENU_MAX_ROWS, acceptText, menuKey, menuQuery } from "./CommandMenu";
export type { CommandMenuProps, MenuKey } from "./CommandMenu";
export { WorktreeMenu, WorktreeMenuBody } from "./WorktreeMenu";
export type { WorktreeMenuProps, WorktreeMenuBodyProps, WorktreeRequest } from "./WorktreeMenu";
export { TasksChip, TasksPanel, tasksPanelScope, useTasksOpen } from "./TasksPanel";
export type { TasksPanelProps, FetchTaskOutput } from "./TasksPanel";
export { AgentPeekContext, TasksContext, useAgentPeek, useTaskIndex } from "./tasksContext";
export {
  AllowDeniedContext,
  ChatBusyContext,
  DeniedRiskContext,
  useAllowDenied,
  useChatBusy,
  useDeniedRisk,
} from "./allowDeniedContext";
export { AutoApprovedContext, useAutoApproved } from "./autoApprovedContext";
