// Which component draws which setting. Typed against `SettingId`, so a row
// added to the registry without a control here does not compile.
import type { ComponentType } from "react";
import type { SettingId } from "./registry";
import type { PrefControlProps } from "./SettingRow";
import {
  AppearanceControl,
  AutoUpdateControl,
  HolidayDecorationsControl,
  LauncherHotkeyControl,
  SearchHotkeyControl,
  NativeWindowsControl,
  SpotlightAppsControl,
  ThemeControl,
} from "./general";
import {
  ClaudeAgentControl,
  CodexAgentControl,
  CopilotAgentControl,
  DefaultAgentControl,
  GeminiAgentControl,
  OpencodeAgentControl,
  CursorAgentControl,
} from "./ai";
import {
  CanvasesControl,
  BrowserListenVoicesControl,
  BrowserCallLookupModelControl,
  BrowserControl,
  GitSyncControl,
  LivePreviewsControl,
  MonitorControl,
  NotifyTerminalControl,
  ProjectQueueControl,
  ReaderControl,
  ShareSheetControl,
  ChatRecapControl,
  AutoRetryControl,
  TaskSummaryTitlesControl,
  ClaudeStrictMcpControl,
  ContribRemixControl,
  ClaudeDefaultPermissionControl,
} from "./toggles";
import {
  IndexingControl,
  LowImpactControl,
  RankedSearchControl,
  RebuildIndexControl,
  SkippedFoldersControl,
} from "./indexing";
import { LanControl, LanRemoteControl } from "./lan";
import { ConnectionsPointer } from "../Connections";
import { ClaudeCliMissing } from "./claude";
import {
  GitHubControl,
  HuggingFaceControl,
} from "./accounts";
import {
  WorkbenchDefaultPointer,
  WorkbenchDeploymentsPointer,
  WorkbenchHostedPointer,
  WorkbenchProdPointer,
  WorkbenchStagingPointer,
  WorkbenchUnstablePointer,
} from "./workbench";
import {
  CallLogControl,
  CallParamsControl,
  CallRetentionControl,
  ClaudeMaxSessionsControl,
  DiagnosticsControl,
  UdfSavedControl,
  IndexQueryControl,
} from "./advanced";
import { CanvasScreenshotsControl, CanvasScreenshotsFallbackControl } from "./screenshots";
import { RollbackControl } from "./rollback";

export const CONTROLS: Record<SettingId, ComponentType<PrefControlProps>> = {
  appearance: AppearanceControl,
  theme: ThemeControl,
  "holiday-decorations": HolidayDecorationsControl,
  "native-windows": NativeWindowsControl,
  "spotlight-apps": SpotlightAppsControl,
  "search-hotkey": SearchHotkeyControl,
  "launcher-hotkey": LauncherHotkeyControl,
  "auto-update": AutoUpdateControl,
  rollback: RollbackControl,
  "agent-claude": ClaudeAgentControl,
  "agent-copilot": CopilotAgentControl,
  "agent-codex": CodexAgentControl,
  "agent-gemini": GeminiAgentControl,
  "agent-opencode": OpencodeAgentControl,
  "agent-cursor": CursorAgentControl,
  "agent-default": DefaultAgentControl,
  "claude-cli-missing": ClaudeCliMissing,
  "project-queue": ProjectQueueControl,
  "chat-recap": ChatRecapControl,
  "auto-retry": AutoRetryControl,
  "task-summary-titles": TaskSummaryTitlesControl,
  "claude-strict-mcp": ClaudeStrictMcpControl,
  "claude-default-permission": ClaudeDefaultPermissionControl,
  "canvas-screenshots": CanvasScreenshotsControl,
  "canvas-screenshots-fallback": CanvasScreenshotsFallbackControl,
  "claude-max-sessions": ClaudeMaxSessionsControl,
  "notify-terminal": NotifyTerminalControl,
  "git-sync": GitSyncControl,
  "share-sheet": ShareSheetControl,
  "live-previews": LivePreviewsControl,
  "contrib-remix": ContribRemixControl,
  indexing: IndexingControl,
  "ranked-search": RankedSearchControl,
  "low-impact": LowImpactControl,
  "skipped-folders": SkippedFoldersControl,
  "rebuild-index": RebuildIndexControl,
  canvases: CanvasesControl,
  browser: BrowserControl,
  "browser-listen-voices": BrowserListenVoicesControl,
  "browser-call-lookup-model": BrowserCallLookupModelControl,
  monitor: MonitorControl,
  reader: ReaderControl,
  lan: LanControl,
  "lan-remote": LanRemoteControl,
  connections: ConnectionsPointer,
  "workbench-hosted": WorkbenchHostedPointer,
  "workbench-prod": WorkbenchProdPointer,
  "workbench-deployments": WorkbenchDeploymentsPointer,
  "workbench-unstable": WorkbenchUnstablePointer,
  "workbench-staging": WorkbenchStagingPointer,
  "workbench-default": WorkbenchDefaultPointer,
  github: GitHubControl,
  huggingface: HuggingFaceControl,
  "call-log": CallLogControl,
  "call-params": CallParamsControl,
  "call-retention": CallRetentionControl,
  "index-query": IndexQueryControl,
  "udf-saved": UdfSavedControl,
  diagnostics: DiagnosticsControl,
};
