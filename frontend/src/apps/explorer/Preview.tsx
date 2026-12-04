// File preview. Dispatch is exactly two-way (ARCHITECTURE §6):
//   1. stat.templates non-empty -> render active mode in iframe (+_file on iframe URL)
//   2. else                      -> fallback metadata card
// No file-type checks live in the shell — html arrives through stat.templates
// like everything else, via the "_render" sentinel (SPEC PT-12).
import { usePanePresence } from "@platform/lib/pane-presence";
import { canonFsPath } from "@platform/lib/path-url";
import { isBackendEnabled, useAgentBackends } from "@platform/lib/agent-backends";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  getAppEntry,
  setAppPreview,
  rawUrl,
  statPath,
  resolveConditions,
  renameEntry,
  copyEntry,
  revealPath,
  deleteEntry,
  getRegistryEntryForPath,
  resetRegistryBinding,
  repairTemplateRegistry,
  getGitSnapshot,
} from "@platform/lib/api";
import type { StatResult, TemplateEntry, RegistryEntryForPath } from "@platform/lib/api";
import { captureAppPreview, cropRect } from "@platform/lib/appShot";
import { confirmLeave, navigate, navigateUrl, urlForFsPath, viewUrlForFsPath, embedUrlForFsPath, replaceSearch, IS_EMBED, IS_FOREIGN_EMBED, IS_PREVIEW, IS_WS_FRAME, NO_SIDE_PANE, WS_ROLE } from "@platform/lib/router";
import { explainErrorPrompt, explainWithAi } from "@platform/lib/explain-with-ai";
import { useUrlVersion } from "@platform/lib/hooks";
import { formatSize, formatMtimeFull, basename } from "@platform/lib/format";
import {
  dirname,
  join,
  freeDuplicatePath,
  copyToClipboard,
  notePathDeleted,
  remapClipboardPath,
  trashEntry,
  buildOpenWithItems,
  friendlyFsError,
  claudeTerminalCommand,
  claudeTerminalCwd,
} from "@apps/explorer/lib/fs-actions";
import { crumbMenu, fileMenu, splitItems } from "@apps/explorer/lib/bar-menus";
import { getShareFileStatus, openShareFile } from "@platform/lib/share-file";
import { openShareBot } from "@platform/lib/share-bot";
import { shareBotRow } from "@apps/explorer/lib/share-bot-row";
import { useBotsAvailable } from "@platform/lib/bots-available";
import { useAppSharingFeature } from "@platform/lib/share-app-flag";
import { enterPanel } from "@apps/explorer/lib/split-actions";
import { publishTopbarMenu } from "@apps/explorer/topbar-menu";
import { acquireOverlay, releaseOverlay } from "@platform/lib/ui-overlay";
import { setClipboard } from "@apps/explorer/lib/fs-clipboard";
import { recordFsOp } from "@apps/explorer/lib/fs-undo";
import { dismissNotification, dismissPopup, notify } from "@platform/lib/notifications";
import { syncRegistryToast, troubleReport } from "@platform/lib/trouble";
import { templateModeIcon, modeTitle, KNOWN_SENTINEL_MODES } from "@apps/explorer/ModeSwitcher";
import { embedSrc } from "@platform/lib/layout-codec";
import { askInWorkspace, openInNewTab, openInWorkspace, takeWorkspaceModeSwitch, useWorkspacePlace } from "@platform/lib/workspace-bridge";
import { flushedBeforeSwitch, isAppPath, modeSwitchQuery } from "@apps/explorer/lib/frame-mode-url";
import { TabModeUrl, type ModeAskAnswer } from "@apps/explorer/TabModeUrl";
import { nodeOfFile, nodePageShot, type NodeOfFile } from "@apps/explorer/lib/node-shot";
import { useCanvasPageShotResponder } from "@apps/claude/shots/canvas-page-shot-responder";
import {
  isModePending,
  isNodeEntry,
  isSidebarMode,
  modesUnderSnapshot,
  partitionModes,
  unavailableReason,
  visibleModes,
  defaultMode,
  effectiveActive,
} from "@platform/lib/mode-visibility";
import { useDirMode } from "@apps/explorer/lib/dir-mode";
import { takeClaudeAsk, claudeEntryReady, resolveClaudeAskRoute } from "@apps/explorer/lib/claude-ask";
import {
  pendingClaudeAskVersion,
  subscribePendingClaudeAsk,
  takePendingClaudeAsk,
} from "@platform/lib/pending-claude-ask";
import {
  sideSplit,
  parseSide,
  resolveSide,
  sideFromMemory,
  sideParam,
  writeQueryParam,
  sideToggleTarget,
  reconcileSideSearch,
  sideReopenedByUrl,
  type SideRequest,
} from "@apps/explorer/lib/preview-side";
import { getSideHidden, setSideHidden } from "@apps/explorer/lib/side-hidden-store";
import { getSideTab, setSideTab } from "@apps/explorer/lib/side-tab-store";
import {
  isSha,
  setResolvedSnapshot,
  shortSha,
  snapshotFrameSrc,
} from "@platform/lib/snapshot-param";
import { disarmSidebarOnFailedSelect } from "@apps/explorer/lib/snapshot-clear";
import { usePreviewSnapshot } from "@apps/explorer/lib/usePreviewSnapshot";
import { ModeMenu, OverflowMenu } from "@apps/explorer/BarMenu";
import { SideReopenEdge, SideToggleButton, startSideReopenPull } from "@apps/explorer/SideChrome";
import { ClaudeRail, RAIL_W, paneHomeHref } from "@shell/claude-rail/ClaudeRail";
import { placeRoot } from "@shell/claude-rail/claude-rail-lib";
import { useAppActionRows } from "@apps/explorer/EntryActionsMenu";
import { useCanRunInTerminal, openTerminal } from "@platform/lib/terminalDockStore";
import { runOrCopyInTerminal } from "@platform/lib/runOrCopyInTerminal";
import { McpDialog } from "@apps/explorer/McpDialog";
import PreviewSidebar from "@apps/explorer/PreviewSidebar";
import { CANVAS_SHOT_FROM_PARENT, ChatMount } from "@apps/claude";
import { OPEN_CHAT_EVENT, armFocusOnRegister } from "@platform/lib/chat-focus";

/** The chat companion's mode key, in `templates` and in `_side` alike. */
const CHAT_MODE = "claude";
// `?_noann=1` on this document's URL (an embed a host frames): the content-pane
// chat renders without its annotate seats (ChatMount `noAnnTools`).
const NO_ANN_TOOLS = new URLSearchParams(location.search).get("_noann") === "1";
// `?_canvasshot=1`: the host is a canvas page that can photograph its
// workbench on request (CanvasWorkspace's `fused-canvas-shot`) — the chat's
// Screenshot seat takes that picture (ChatMount `canvasShot`).
const CANVAS_SHOT = new URLSearchParams(location.search).get("_canvasshot") === "1";
// `?_hidepane=1`: the host frames this chat in a pane it can shut (the canvas
// page's Claude pane): the chat draws the pane's close at its top row's left
// end, and a click asks the parent to shut it (`fused-canvas-hide-pane`).
const HIDE_PANE = new URLSearchParams(location.search).get("_hidepane") === "1";
const hidePaneInParent = () => {
  window.parent.postMessage({ type: "fused-canvas-hide-pane" }, location.origin);
};
// …and, in that pane, the chat head's place tag asks the editor to select
// the node (apps/claude ui/PlaceTag; CanvasWorkspace `fused-canvas-select-node`).
// `?_canvas=<env>:<name>` (CanvasWorkspace `nodeEmbedSrc`): the canvas this
// node pane stands in — the tag's place root, and named in the ask so the
// editor acts for its own canvas only.
const FRAME_CANVAS = (() => {
  const v = new URLSearchParams(location.search).get("_canvas");
  const i = v ? v.indexOf(":") : -1;
  return v && i > 0 ? { env: v.slice(0, i), name: v.slice(i + 1) } : null;
})();
const selectNodeInParent = (udfName: string | null, sessionId?: string | null) => {
  window.parent.postMessage({ type: "fused-canvas-select-node", udfName, sessionId: sessionId ?? null, ...FRAME_CANVAS }, location.origin);
};
// `?_saveon=blur`: the host frames this document as a canvas node's code pane
// (CanvasWorkspace). Forwarded onto the CONTENT frame's render URL, where the
// code template reads it and saves on blur / Shift+Enter instead of 250 ms
// after each edit (every save of a node file runs the node on the canvas).
const SAVE_ON_FLAG =
  new URLSearchParams(location.search).get("_saveon") === "blur" ? "&_saveon=blur" : "";
import { subscribePreviewSideSlot, previewSideSlot } from "@apps/explorer/preview-side-slot";
import { subscribeTopbarSlot, topbarSlot } from "@apps/explorer/topbar-slot";
import ContextMenu, { type MenuEntry, type MenuItem } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { Button } from "@platform/shadcn/ui/button";
import { PromptDialog, ConfirmDialog, nameError } from "@apps/explorer/FsDialogs";
import Listing from "@apps/explorer/Listing";
import { FileSearchField } from "@apps/explorer/FileSearchField";
import { folderViewWearsBox } from "@apps/explorer/listing/search-frame";
import { breakoutOpener } from "@platform/lib/breakouts";

// The window global the injected runtime calls to hand this shell the commit the
// git sidebar just selected (static/runtime.js `noteSnapshotSelected`, reached
// from the template as `window._fusedSelectSnapshot`). Declared here, beside the
// assignment that installs it, exactly as main.tsx declares `_fusedFsChanged`
// beside its own — the other half of the same ancestor-global contract with
// that runtime. The handler resolves `/api/git/snapshot` and writes
// `_snapshot=<sha>` onto the shell's own URL (see the effect below) — a URL
// write, unlike the in-memory selection the predecessor `_fusedRevSelected`
// held, because every frame under this shell (not only the content pane) has
// to see the same commit.
//
// `_fusedClaudeAsk` is the git sidebar's "Fix with AI" hop (static/runtime.js
// `noteAskClaude`, reached from the git template as `window._fusedAskClaude`):
// the git template hands over the prompt, and this shell remembers it and
// switches to Claude, which reads it once through the ask ledger (see the
// effect below for why the prompt is never a param).
declare global {
  interface Window {
    _fusedSnapshotSelected?: (sha: unknown) => void;
    _fusedClaudeAsk?: (text: unknown) => void;
  }
}

interface HeaderProps {
  fsPath: string;
  stat: StatResult;
  children?: ReactNode;
  // Rendered right after the name, in the same group (e.g. the directory
  // listing's "Open as app" button) — nothing renders there by default.
  afterName?: ReactNode;
  // Right-click on the header chrome opens the file context menu for the open
  // file (views hosting a real preview wire this; transient resolving/loading
  // headers leave it undefined).
  onContextMenu?: (e: React.MouseEvent) => void;
}

function Header({ fsPath, stat, children, afterName, onContextMenu }: HeaderProps) {
  return (
    <div className="preview-header" onContextMenu={onContextMenu}>
      <div className="preview-title">
        <h1 title={fsPath}>{stat.name}</h1>
        {afterName}
      </div>
      <div className="preview-actions">{children}</div>
    </div>
  );
}

// Explorer variant: the second header bar is gone (the name is redundant with
// the breadcrumb), so the view's actions render into the breadcrumb bar's
// `#topbar-mode-slot` (Breadcrumb.tsx) via a portal. The slot node comes from
// a store rather than a getElementById at mount: over a folder the crumb bar
// itself portals down into the listing's left column, which rebuilds the slot
// — and a node captured once would be a detached div from then on
// (topbar-slot.ts).
function TopbarActions({ children }: { children: ReactNode }) {
  const slot = useSyncExternalStore(subscribeTopbarSlot, topbarSlot, () => null);
  return slot ? createPortal(children, slot) : null;
}

// The preview sidebar's slot, up at StatView level (preview-side-slot.ts). The
// sidebar is a PAGE-LEVEL column — a sibling of the crumb bar and the content
// TOGETHER, not something inside the body under the bar — so the bar ends at the
// divider and the sidebar's own header is the top of its column. This view is
// what knows whether there is a sidebar, so it renders the content and StatView
// renders the box: same arrangement as TopbarActions above, other way round.
function usePreviewSideSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribePreviewSideSlot, previewSideSlot, () => null);
}

/** Whether the open file can be shared, and why not when it can't —
 *  `share_file.py`'s `/status`, which resolves the extension against the
 *  Fused catalog (share_file_rules.py). Loading/unknown reads the same as
 *  `canShare: false`, so the row starts disabled and only turns on once the
 *  server actually says yes. */
export interface ShareRowEligibility {
  canShare: boolean;
  refusal: string | null;
}

/**
 * The Share… row's exact shape (share-any-file-plan.md task 7), pulled out of
 * `fileGroups()` as a pure function so the decision — hidden vs. present,
 * enabled vs. disabled-with-a-reason — is testable without mounting the rest
 * of this (very large) component.
 *
 * ABSENT ENTIRELY, not merely disabled, when the flag is off or the entry is
 * a directory: a directory's Share row is the app sheet's (EntryActionsMenu
 * .tsx — a different concept, "a folder is not a file"), and the flag off
 * means the feature does not exist on this machine yet, the same as every
 * other surface `share-app-flag.ts` gates.
 *
 * ABSENT TOO ON AN APP'S ENTRY FILE (`isAppEntry`, owner 2026-09-22: "ensure
 * we don't have the file share option when having app share"). The app rows
 * this menu opens with already carry a Share… of their own (useAppActionRows,
 * behind the same `share-app-flag.ts` flag), and it is the one the reader
 * wants there: sharing an app's index.html as a lone file publishes the page
 * without the folder it runs out of. Two identically-labelled rows in one
 * menu is the visible fault; the wrong one winning is the real one.
 *
 * PRESENT BUT DISABLED, never silently missing, for an extension the catalog
 * has no viewer for — the reason rides the row's tooltip (`title`) rather
 * than requiring a click to discover it.
 */
export function shareRow(args: {
  sharingEnabled: boolean;
  isDir: boolean;
  isAppEntry: boolean;
  name: string;
  eligibility: ShareRowEligibility;
  onClick: () => void;
}): MenuEntry[] {
  if (!args.sharingEnabled || args.isDir || args.isAppEntry) return [];
  return [
    {
      label: "Share…",
      icon: MenuIcons.share,
      disabled: !args.eligibility.canShare,
      title: args.eligibility.canShare
        ? "Share " + args.name + " — public link or 30-minute link"
        : (args.eligibility.refusal ?? "This file type can't be shared yet"),
      onClick: args.onClick,
    },
  ];
}

// "Open in New Tab": a tab of the host in a workspace (§56 WS-51), else a
// browser tab (a native window in the desktop app).
function openNewTab(url: string): void {
  if (!openInNewTab(url)) window.open(url, "_blank", "noopener");
}

// THE FILE MENU FOR A REMOTE LOCATION (`remoteUrl`, RemoteView.tsx): the file
// on screen is the cache's local copy of an `s3://` object, and every verb of
// the ordinary menu — rename, delete, duplicate, cut, reveal, share, open in
// terminal, splits, the app rows — would act on (or show) that cache file, not
// on anything the reader opened. What is left speaks the s3 address.
function remoteFileMenu(remoteUrl: string): MenuEntry[] {
  return fileMenu({
    open: [
      {
        label: "Open in New Tab",
        icon: MenuIcons.newTab,
        onClick: () => openNewTab(urlForFsPath(remoteUrl)),
      },
    ],
    copy: [
      {
        label: "Copy Address",
        icon: MenuIcons.copyPath,
        onClick: () =>
          void copyToClipboard(remoteUrl).then((ok) => {
            if (ok) notify({ title: "Address copied", tone: "info" });
          }),
      },
    ],
  });
}

// One open modal for the preview file menu: a Rename prompt or a Delete confirm
// (the trash-unsupported fallback). Mirrors Listing's DialogState, kept local
// so the two views don't couple through a shared dialog type.
type PreviewDialog =
  | { kind: "prompt"; title: string; initial: string; confirmLabel: string; selectStem?: boolean; onConfirm: (value: string) => void }
  | { kind: "confirm"; title: string; message: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => void };

// The file context menu for the CURRENTLY OPEN preview file. Owns its own
// menu/dialog/toast state and, unlike Listing (which refetches + re-anchors its
// selection), reacts to mutations by NAVIGATING: a rename moves to the renamed
// path (preserving the current query, i.e. `_mode`/params), a trash/delete
// moves to the parent folder listing — so neither leaves a dead URL. Action
// bodies come from lib/fs-actions, shared with Listing. `loadOpenWith` is
// supplied by the caller since the two preview variants resolve modes
// differently (TemplatePreview already knows its templates; FallbackPreview
// re-stats).
function usePreviewFileMenu(
  fsPath: string,
  stat: StatResult,
  loadOpenWith: () => Promise<MenuItem[]>,
  // "This preview owns the window's crumb bar" — the same flag that portals its
  // mode control into it. While it holds, a right-click anywhere on that bar
  // opens THIS file's menu (topbar-menu.ts + lib/bar-menus).
  actionsInTopbar?: boolean,
  // The view's COMPOSED file menu — this hook's groups plus the app rows the
  // view holds (useAppActionRows) — read at click time so the bar's right-click
  // shows exactly what the kebab shows. A ref, not a value, for the reason
  // useFileOps takes `folderMenuRef`: the view builds it after this hook has
  // returned the groups it composes. Absent (FallbackPreview, which has no
  // kebab), the bar shows this hook's groups alone.
  fileMenuRef?: React.MutableRefObject<(() => MenuEntry[]) | null>,
  // An `s3://` location whose cached copy `fsPath` is (remoteFileMenu): both
  // menus this hook opens shrink to the address's own verbs.
  remoteUrl?: string,
) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [dialog, setDialog] = useState<PreviewDialog | null>(null);
  const canRun = useCanRunInTerminal();
  // "Open in Claude" FOLLOWS THE CLAUDE SWITCH (docs/COPILOT_BACKEND.md D17):
  // with Claude Code turned off in Preferences the terminal door to it goes
  // too. Subscribed so a flip repaints; the menus read it when they open.
  useAgentBackends();
  // Publish this header menu's overlay state to the shared registry (lib/
  // ui-overlay). A directory opened in Preview embeds a Listing whose own
  // document-level keyboard handlers would otherwise fire (Cmd+Backspace,
  // Cmd+X, …) on a row behind this preview menu/dialog — the embedded Listing
  // can't see this view's local state, so the shared count is what makes it
  // back off. Release on close and on unmount so no held count leaks.
  const overlayOpen = menu !== null || dialog !== null;
  // Layout effect: registers before paint, so a keydown on the very tick the
  // menu opens already sees isOverlayOpen() (a plain effect leaves one frame
  // where the embedded listing's shortcuts still fire).
  useLayoutEffect(() => {
    if (!overlayOpen) return;
    acquireOverlay();
    return () => releaseOverlay();
  }, [overlayOpen]);

  const parent = dirname(fsPath);

  // In-flight guard (same as Listing's): a rapid double-invoke would race both
  // calls to the same free "… copy" name and 409 the second.
  const duplicateInFlight = useRef(false);
  const doDuplicate = () => {
    if (duplicateInFlight.current) return;
    duplicateInFlight.current = true;
    (async () => {
      try {
        const dst = await freeDuplicatePath(parent, stat.name, stat.is_dir);
        await copyEntry(fsPath, dst);
        notify({ title: `Duplicated as ${basename(dst)}`, tone: "info" });
      } catch (e) {
        notify({ title: friendlyFsError(e, { verb: "duplicate", name: stat.name }), tone: "error" });
      } finally {
        duplicateInFlight.current = false;
      }
    })();
  };

  // Hard delete (irreversible) — only reached when the server can't trash.
  const startDelete = () =>
    setDialog({
      kind: "confirm",
      title: "Delete",
      message: stat.is_dir
        ? `Delete the folder "${stat.name}" and everything inside it? This can't be undone.`
        : `Delete "${stat.name}"? This can't be undone.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        deleteEntry(fsPath, stat.is_dir).then(
          () => {
            notePathDeleted(fsPath);
            navigate(parent, { isDir: true }); // the open file is gone — leave for the parent listing
          },
          (e: Error) => notify({ title: friendlyFsError(e, { verb: "delete", name: stat.name }), tone: "error" })
        );
      },
    });

  const doTrash = () => {
    trashEntry(fsPath, stat.is_dir).then((r) => {
      if (r.status === "trashed") {
        // Undoable, exactly as the rename below is and for the same reason: the
        // stack is module-level and the chord belongs to whichever Listing is
        // mounted, so a delete made HERE is nearly always undone from the parent
        // listing this navigates to. A delete that skipped this left the stack's
        // top entry describing an older op, so Cmd+Z after it would undo that
        // one instead — and the file stayed unreachable in the Trash.
        //
        // `to` is absent wherever the OS owns the location (the Recycle Bin, the
        // macOS cross-device Finder fallback), and then there is no pair to
        // record — recoverable from the OS, just not from here.
        if (r.to) recordFsOp({ kind: "delete", pairs: [{ from: fsPath, to: r.to }] });
        notePathDeleted(fsPath);
        navigate(parent, { isDir: true });
      } else if (r.status === "unsupported") {
        startDelete();
      } else {
        notify({ title: friendlyFsError(r.message, { verb: "delete", name: stat.name }), tone: "error" });
      }
    });
  };

  const startRename = () =>
    setDialog({
      kind: "prompt",
      title: "Rename",
      initial: stat.name,
      confirmLabel: "Rename",
      selectStem: true,
      onConfirm: (name) => {
        if (name === stat.name) return;
        const err = nameError(name);
        if (err) {
          notify({ title: err, tone: "error" });
          return;
        }
        const dst = join(parent, name);
        renameEntry(fsPath, dst).then(
          () => {
            // Undoable, exactly as the listing's own rename is (lib/fs-undo).
            // The stack is module-level and the chord is served by whichever
            // Listing is mounted, so a rename recorded HERE and undone from the
            // folder view afterwards is the normal case, not an edge one — and a
            // rename that skipped this left the stack's top entry describing some
            // older move, so Cmd+Z said "Undid the move" and yanked an unrelated
            // file out of a folder while this rename stayed unreachable.
            recordFsOp({ kind: "rename", pairs: [{ from: fsPath, to: dst }] });
            // The clipboard may still be pointing at the old path (or inside
            // it, if this was a renamed folder holding the cut/copied entry)
            // — repoint it so a later Paste doesn't target a gone source.
            remapClipboardPath(fsPath, dst);
            // Navigate to the renamed file, preserving the current query
            // (`_mode`/params) so the same view stays open on the new path.
            navigateUrl(urlForFsPath(dst, location.search));
          },
          (e: Error) => notify({ title: friendlyFsError(e, { verb: "rename", name: stat.name }), tone: "error" })
        );
      },
    });

  const doCopyPath = () => {
    copyToClipboard(fsPath).then((ok) => {
      if (ok) notify({ title: "Path copied", tone: "info" });
    });
  };

  const doReveal = () => {
    revealPath(fsPath).catch((e) =>
      notify({ title: friendlyFsError(e, { verb: "reveal", name: stat.name }), tone: "error" })
    );
  };

  // Menu for the open file, macOS Finder order. No Open (already viewing it),
  // no Paste/New/Refresh/Download (nothing to paste INTO from a single file).
  const buildMenu = (): MenuEntry[] => [
    { label: "Open With", icon: MenuIcons.openWith, submenu: loadOpenWith },
    "separator",
    { label: "Delete", icon: MenuIcons.trash, onClick: doTrash },
    "separator",
    { label: "Rename…", icon: MenuIcons.rename, onClick: startRename },
    { label: "Duplicate", icon: MenuIcons.duplicate, onClick: doDuplicate },
    "separator",
    { label: "Cut", icon: MenuIcons.cut, onClick: () => setClipboard({ paths: [fsPath], op: "cut" }) },
    { label: "Copy", icon: MenuIcons.copy, onClick: () => setClipboard({ paths: [fsPath], op: "copy" }) },
    "separator",
    { label: "Copy Path", icon: MenuIcons.copyPath, onClick: doCopyPath },
    { label: "Reveal in Finder", icon: MenuIcons.reveal, onClick: doReveal },
  ];

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: remoteUrl ? remoteFileMenu(remoteUrl) : buildMenu() });
  };

  // Where the status-bar drawer exists, run a new Claude Code session on this
  // file's folder there directly; everywhere else, the same clipboard
  // hand-off the listing's row menu makes.
  const doOpenInClaude = () => {
    void runOrCopyInTerminal("claude", {
      cwd: claudeTerminalCwd(fsPath, stat.is_dir, parent),
      copyCommand: claudeTerminalCommand(fsPath, stat.is_dir, parent),
    });
  };

  // THE SECONDARY DOOR, only where the primary one no longer copies: a reader
  // with their own terminal should not have to fight the drawer for the
  // string.
  const doCopyClaudeCommand = () => {
    copyToClipboard(claudeTerminalCommand(fsPath, stat.is_dir, parent)).then((ok) => {
      if (ok) notify({ title: "Command copied — paste it in your terminal", tone: "info" });
    });
  };

  // IS THIS FILE AN APP'S FACE? The one shared entry rule, asked of the server
  // (/api/apps/entry) exactly as useAppActionRows asks it — under the marker
  // rule a filename says nothing. Only an entry gets "Set Current View as
  // Preview": a preview.png beside a plain html file has no card to show it.
  // The same answer suppresses the file Share… row, which an entry gets from
  // the app rows instead (shareRow's doc comment).
  const [isAppEntry, setIsAppEntry] = useState(false);
  useEffect(() => {
    let alive = true;
    setIsAppEntry(false);
    // A remote location's cache folder is no app (and nothing reads the answer).
    if (stat.is_dir || remoteUrl) return;
    getAppEntry(parent)
      .then((r) => {
        if (alive) setIsAppEntry(r.entry != null && canonFsPath(r.entry) === fsPath);
      })
      .catch(() => {
        /* indeterminate reads as "not an entry" — no verb for nothing */
      });
    return () => {
      alive = false;
    };
  }, [fsPath, parent, stat.is_dir, remoteUrl]);

  // SHARE, FOR THE FILE ITSELF — same flag as the app sheet (share-app-flag.ts:
  // "ON, each surface shows ONE Share entry"), reused here so a reader flips
  // one switch for both. `can_share`/`refusal` come from the server
  // (share_file.py's /status, resolved against the Fused catalog — see
  // share_file_rules.py) because "does this extension have a viewer" is not a
  // fact the frontend can know without asking; a directory never asks at all
  // (its own Share row is the app sheet, EntryActionsMenu.tsx, a different
  // concept — "a folder is not a file").
  const sharingFilesEnabled = useAppSharingFeature();
  const [shareEligibility, setShareEligibility] = useState<{ canShare: boolean; refusal: string | null }>({
    canShare: false,
    refusal: null,
  });
  useEffect(() => {
    setShareEligibility({ canShare: false, refusal: null });
    if (!sharingFilesEnabled || stat.is_dir || remoteUrl) return;
    let alive = true;
    getShareFileStatus(fsPath)
      .then((s) => {
        if (alive) setShareEligibility({ canShare: s.can_share, refusal: s.refusal });
      })
      .catch(() => {
        /* indeterminate reads as "can't share yet" — the row stays disabled
           rather than claiming a wrong reason */
      });
    return () => {
      alive = false;
    };
  }, [fsPath, stat.is_dir, sharingFilesEnabled, remoteUrl]);
  const doShareFile = () => {
    if (!shareEligibility.canShare) return;
    openShareFile({ path: fsPath, name: stat.name });
  };
  const botsOffered = useBotsAvailable();

  // "Set Current View as Preview" (Akshil, 2026-08-27): photograph what the
  // frame is showing and write it as the folder's preview.png — the ONE
  // place a preview is photographed (appShot.captureAppPreview; Share no
  // longer shoots implicitly). A native screen shot, so on macOS the first
  // one raises the Screen Recording prompt and comes back empty.
  //
  // ORDER: when a still already exists the capture moves to the CONFIRM's
  // click (Akshil: confirm before overwriting). Nothing is written until a
  // frame is in hand: a refused shot leaves the old file alone.
  const shootPreview = async (replacing: boolean) => {
    const name = basename(parent);
    // THE CURRENT VIEW OR NOTHING: a frame that can't be cropped is refused
    // up front rather than saved under a "Preview saved" toast (Bugbot,
    // 2026-08-27).
    const frame = document.querySelector(".preview-frame.is-shown");
    if (!cropRect(frame)) {
      notify({
        title: "Preview not captured — the app frame has to be fully on screen",
        tone: "error",
      });
      return;
    }
    const blob = await captureAppPreview(frame);
    if (!blob) {
      notify({ title: "Preview not captured — nothing was changed", tone: "info" });
      return;
    }
    try {
      await setAppPreview(parent, blob);
      notify({
        title: (replacing ? "Preview replaced — " : "Preview saved — ") + name + "/preview.png",
        tone: "info",
      });
    } catch (e) {
      notify({ title: "Could not save preview: " + (e as Error).message, tone: "error" });
    }
  };
  const doSetPreview = () => {
    statPath(join(parent, "preview.png")).then(
      (s) => {
        if (s.is_dir) {
          notify({ title: "preview.png here is a folder — move it first", tone: "error" });
          return;
        }
        setDialog({
          kind: "confirm",
          title: "Replace preview?",
          message: `"${basename(parent)}" already has a preview.png. Replace it with what the app shows now?`,
          confirmLabel: "Replace",
          onConfirm: () => void shootPreview(true),
        });
      },
      () => void shootPreview(false),
    );
  };

  // THIS HOOK'S SHARE OF THE FILE MENU (bar-menus' fileMenu), by group. The
  // view composes them with the app rows into the one list its kebab and the
  // crumb bar's right-click both show. Two pieces come back on their own rather
  // than inside a group because the view has to slot rows around them:
  //   `setPreview` belongs in `app` AFTER the app rows (it photographs the app
  //   the file fronts — Akshil, 2026-08-27: "if I right-click ... I want an
  //   option of add a preview"), and only on the entry page: a preview.png
  //   beside a plain html file has no card to show it;
  //   `splits` close `open`, on the condition TemplatePreview uses for its
  //   own split affordances: a single file, not inside a pane that already
  //   is a split (the view's Open in embed is its own last group).
  //   `share` is its own group ahead of `copy` (share-any-file-plan.md task
  //   7): a plain file, never a directory and never an app's entry file (both
  //   of those are the app sheet's row, EntryActionsMenu.tsx — a different
  //   concept), behind the same flag the app sheet uses. Present but disabled
  //   — never silently missing — for an extension the Fused catalog has no
  //   viewer for, naming the reason.
  // Rebuilt per call: `isAppEntry`/`shareEligibility` land after first paint.
  const fileGroups = (): Record<"file" | "open" | "share" | "copy" | "setPreview" | "splits", MenuEntry[]> => ({
    file: [{ label: "Rename…", icon: MenuIcons.rename, onClick: startRename }],
    open: [
      { label: "Reveal in Finder", icon: MenuIcons.reveal, onClick: doReveal },
      {
        label: "Open in New Tab",
        icon: MenuIcons.newTab,
        onClick: () => openNewTab(urlForFsPath(fsPath)),
      },
      // Absent where no TerminalDrawer is mounted to open (an embedded pane,
      // App.tsx) or on Windows, where the drawer's shell isn't offered.
      ...(canRun
        ? [
            {
              label: "Open in Terminal",
              icon: MenuIcons.terminal,
              onClick: () => openTerminal({ cwd: stat.is_dir ? fsPath : dirname(fsPath) }),
            },
          ]
        : []),
    ],
    share: [
      ...shareRow({
        sharingEnabled: sharingFilesEnabled,
        isDir: stat.is_dir,
        isAppEntry,
        name: stat.name,
        eligibility: shareEligibility,
        onClick: doShareFile,
      }),
      ...shareBotRow({
        botsAvailable: botsOffered,
        isDir: stat.is_dir,
        onClick: () => openShareBot({ path: fsPath, name: stat.name, size: stat.size, isDir: stat.is_dir }),
      }),
    ],
    copy: [
      { label: "Copy Path", icon: MenuIcons.copyPath, onClick: doCopyPath },
      ...(isBackendEnabled("claude") ? [{
        label: canRun ? "Open in Claude" : "Copy Claude session command",
        icon: MenuIcons.openWith,
        onClick: doOpenInClaude,
      }] : []),
      ...(canRun && isBackendEnabled("claude")
        ? [
            {
              label: "Copy Claude session command",
              icon: MenuIcons.copyPath,
              onClick: doCopyClaudeCommand,
            },
          ]
        : []),
    ],
    setPreview: isAppEntry
      ? [{ label: "Set Current View as Preview", icon: MenuIcons.camera, onClick: doSetPreview }]
      : [],
    splits: !stat.is_dir && !IS_EMBED ? splitItems((dir) => enterPanel(fsPath, dir)) : [],
  });

  // The CRUMB BAR's menu for this file: the view's composed list when it
  // published one, this hook's groups alone otherwise — in the same
  // arrangement, so FallbackPreview's bar reads like TemplatePreview's.
  const barMenuItems = (): MenuEntry[] => {
    if (remoteUrl) return remoteFileMenu(remoteUrl);
    if (fileMenuRef?.current) return fileMenuRef.current();
    const own = fileGroups();
    return fileMenu({
      app: own.setPreview,
      file: own.file,
      open: [...own.open, ...own.splits],
      share: own.share,
      copy: own.copy,
    });
  };

  // Publish it for as long as this preview owns the bar. Through a ref for the
  // reason useFileOps does the same: the builder closes over `fsPath`/`stat`, so
  // a captured function goes stale on the next file, and re-publishing per change
  // would churn the registry (topbar-menu.ts). A DIRECTORY opened here renders an
  // embedded <Listing> that claims the bar and publishes its own folder menu —
  // this one stands down rather than racing it.
  //
  // A right-click on an ANCESTOR crumb names that folder (Breadcrumb's
  // onBarContextMenu) and gets the ancestor pair, not this file's menu: the
  // crumb the pointer is on is a directory two levels up, and Rename/Copy Path
  // about the open file is not what it asked.
  const openBarMenuRef = useRef<(x: number, y: number, crumb?: string) => void>(() => {});
  openBarMenuRef.current = (x, y, crumb) =>
    setMenu({
      x,
      y,
      // A remote location's crumbs are s3 prefixes, never local folders to
      // reveal (Breadcrumb draws them without the crumb-path attribute, so
      // `crumb` is undefined there anyway; checked here too).
      items: crumb && !remoteUrl
        ? crumbMenu({
            onReveal: () =>
              revealPath(crumb).catch((e) =>
                notify({
                  title: friendlyFsError(e, { verb: "reveal", name: basename(crumb) }),
                  tone: "error",
                })
              ),
            onOpenInNewTab: () => openNewTab(urlForFsPath(crumb)),
          })
        : barMenuItems(),
    });
  const ownsBar = !!actionsInTopbar && !stat.is_dir;
  useEffect(() => {
    if (!ownsBar) return;
    return publishTopbarMenu((x, y, crumb) => openBarMenuRef.current(x, y, crumb));
  }, [ownsBar]);

  const overlays = (
    <>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {dialog?.kind === "prompt" && (
        <PromptDialog
          title={dialog.title}
          initialValue={dialog.initial}
          confirmLabel={dialog.confirmLabel}
          selectStem={dialog.selectStem}
          onConfirm={(v) => {
            const { onConfirm } = dialog;
            setDialog(null);
            onConfirm(v);
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "confirm" && (
        <ConfirmDialog
          title={dialog.title}
          message={dialog.message}
          confirmLabel={dialog.confirmLabel}
          danger={dialog.danger}
          onConfirm={() => {
            const { onConfirm } = dialog;
            setDialog(null);
            onConfirm();
          }}
          onCancel={() => setDialog(null)}
        />
      )}
    </>
  );

  return { onContextMenu, overlays, fileGroups };
}

// `_mode` (shell URL) selects among stat.templates by name (SPEC PT-9): absent
// or unknown/stale value falls back to the default silently. The default is
// the first UNCONDITIONAL entry (CT-12: a gated template is never the default
// while a normal one exists), with one exception: a node file's preferred
// canvas node template (PT-8 `prefer`: the path is shaped like a canvas node
// file), which is the default at once — no verdict is waited for. An
// all-conditional list falls back to its first (by then verdict-allowed) entry.
// Both rules live in lib/mode-visibility so every mode surface resolves the
// same way; `templates` here is already the visible list, so a gate-denied
// `_mode` lands on the default exactly like an unknown one.
// A page in a workspace TAB (not the panel's frames): its `_mode` and `view`
// are the tab's (§56 WS-25, WS-46; lib/frame-mode-url).
const IN_TAB = WS_ROLE === "tab";

function defaultTemplate(templates: TemplateEntry[]): TemplateEntry {
  return defaultMode(templates) as TemplateEntry;
}

function activeTemplate(templates: TemplateEntry[]): TemplateEntry {
  const requested = new URLSearchParams(location.search).get("_mode");
  return effectiveActive(templates, requested) as TemplateEntry;
}

// Deferred condition.py verdicts (CT-12). Stat only MARKS gated templates
// (`conditional: true`) so it stays fast on remote mounts; the actual gates
// run here, in the background, while the first unconditional template is
// already rendering. Returns null while resolving, then {mode: allowed}.
// A failed request resolves to {} — no verdicts at all; lib/mode-visibility
// keeps verdict-less gated entries visible rather than emptying the menu.
function useConditions(fsPath: string, templates: TemplateEntry[]): Record<string, boolean> | null {
  const anyConditional = templates.some((t) => t.conditional);
  const [verdicts, setVerdicts] = useState<Record<string, boolean> | null>(anyConditional ? null : {});
  useEffect(() => {
    if (!anyConditional) {
      setVerdicts({});
      return;
    }
    let alive = true;
    setVerdicts(null);
    resolveConditions(fsPath)
      .then((r) => {
        if (alive) setVerdicts(r.conditions);
      })
      .catch(() => {
        if (alive) setVerdicts({});
      });
    return () => {
      alive = false;
    };
  }, [fsPath, anyConditional]);
  return verdicts;
}

// --- Held-frame mode swap (A1) ----------------------------------------------
// How long the incoming preview frame takes to fade in over the outgoing one.
// Must match `--dur-med` in shell.css (the CSS owns the actual transition; this
// only decides when the outgoing frame may be unmounted).
const FRAME_FADE_MS = 150;
// Upper bound on holding the outgoing frame. A document that never fires `load`
// (a /render 500, a wedged template daemon) must not strand the user on the
// previous mode's content forever — past this the swap completes regardless.
const FRAME_SWAP_TIMEOUT_MS = 4000;

/**
 * THE CONTENT PANE THE SIDEBAR SITS BESIDE, found by its own mark.
 *
 * The `_side` split puts the chat next to this file's preview, and that preview
 * IS the app: it is the document the sidebar's notes point at and the document
 * its app-state reads describe (`ClaudeChat`'s `annotateTarget`). The sidebar is
 * a subtree of THIS document, so the lookup is a plain `querySelector` and
 * nothing crosses a frame boundary at all.
 *
 * BY MARK, NOT BY POSITION, for the reason the attribute exists (see where it is
 * stamped below): the held-frame swap keeps two frames mounted and only the
 * SHOWN one carries the mark, so this cannot be fooled by a mode switch — and a
 * view with no content pane at all (a listing, a pending gate, the fallback
 * card) answers `null`, which the chat reads as "no pane".
 */
const annotateTargetFrame = (): HTMLIFrameElement | null =>
  document.querySelector<HTMLIFrameElement>("iframe[data-fused-annotate-target]");

// A box the shell draws into, in the held-frame swap (an uncached bucket
// object's download card): what a frame's `load` is to an iframe, its mount
// is to this, so there is nothing to wait for before showing it.
function NativePane({
  className,
  onReady,
  children,
}: {
  className: string;
  onReady: () => void;
  children: ReactNode;
}) {
  const ready = useRef(onReady);
  ready.current = onReady;
  useEffect(() => {
    ready.current();
  }, []);
  return (
    <div className={className + " preview-native"}>
      {children}
    </div>
  );
}

// THIS FILE ONCE HOSTED NO SNAPSHOT INDICATOR OF ITS OWN — the reasoning was
// that a content pane is the ordinary template rendering ordinary bytes, the
// code editor looks exactly like the code editor, with no room to say "these
// are a past commit's" without every template growing a line for it. That
// held for a plain file, but not for a rendered APP: its iframe looks
// completely, indistinguishably live, and silently serving frozen content
// behind a normal-looking pane reads as a bug rather than a feature — see
// DECISIONS-app-snapshot-preview.md's later entry. `TemplatePreview` below
// now renders that same `.listing-snapshot-banner` (reused verbatim from
// Listing.tsx's own, not a duplicate) above `.preview-frames`, gated on
// `snapshotResolved` so it only shows once the sha is genuinely resolved for
// THIS file's app folder. The git sidebar's commit list still carries the
// dot and the `previewing` pill on the previewed row, and its own banner
// still carries the way back (templates/git/template.html) — nothing here
// duplicates that. Listing.tsx's own banner (".listing-snapshot-banner")
// still exists for browsing the app's OWN subfolders under a snapshot, for
// the same reason: a listing has no per-row heading a template could wear
// instead.
/** An uncached bucket object's content per mode (RemoteView.tsx, D1492). A
 *  mode whose template streams the object is framed on its `s3://` address as
 *  usual; any other mode shows `pane` (the download card) in place of its
 *  frame, and opens on the cached copy once it lands. */
export interface RemoteContent {
  /** What `mode` shows instead of its frame, or null to frame it. */
  pane: (mode: string) => ReactNode | null;
  /** A bar above the active mode's pane, or null. */
  banner: (mode: string) => ReactNode | null;
}

function TemplatePreview({
  fsPath,
  stat,
  templates,
  conditions,
  onRenderedTitle,
  actionsInTopbar,
  remoteUrl,
  remoteContent,
}: {
  fsPath: string;
  stat: StatResult;
  templates: TemplateEntry[];
  conditions: Record<string, boolean> | null;
  onRenderedTitle?: (title: string | null) => void;
  actionsInTopbar?: boolean;
  remoteUrl?: string;
  remoteContent?: RemoteContent;
}) {
  // Caller only renders this when `templates` (already sentinel-filtered by
  // Preview's dispatch, SPEC PT-12) is non-empty. Entries whose condition.py
  // verdict is still in flight (CT-12) are present but PENDING — shown in the
  // switcher as a disabled spinner, not selectable, never the default. A
  // preferred canvas node template (PT-8) is never pending: the path check
  // opens it at once. A Git borrowed from the parent in a workspace tab
  // (`frameGit`, below) is pending on the parent's probe instead.
  const isPending = (t: TemplateEntry) =>
    t === frameGit && isBorrowedMode(t.mode) ? parentGit.pending : isModePending(t, conditions);

  // The shell's git snapshot (`_snapshot`): see "the shell's git snapshot"
  // below for the whole story.
  const urlVersion = useUrlVersion();
  const {
    sha: snapshotSha,
    snap: snapshotResolved,
    pending: snapshotPending,
    error: snapshotError,
    retry: retrySnapshot,
    backToLive,
    applySelected: applySelectedSnapshot,
  } = usePreviewSnapshot(fsPath, urlVersion);
  // A CANVAS NODE TEMPLATE IS LIVE BY NATURE (SPEC §53.2): it draws the node
  // as it stands now, never as of a commit. Under a snapshot it is not
  // offered at all, so the pane falls back to a mode that honours the commit
  // (Code) instead of drawing the live node under "Showing this file as of
  // commit …"; Back to live brings it back.
  const offered = modesUnderSnapshot(templates, snapshotSha);

  // --- the content/sidebar split (`_side`) ----------------------------------
  // ONE surface splits: a single FILE opened on the explorer route in its own
  // window. Everything else keeps `claude` as an ordinary content mode,
  // and deliberately:
  //   * a DIRECTORY's chat is the folder-scoped one and has no file preview to
  //     sit beside; its mode list is governed from the listing's pane instead
  //     (see headerActions);
  //   * `IS_EMBED` is every pane of panel/tab mode — those panes ARE a split the
  //     user built, sized by them, with their own bar (PaneModeMenu) writing
  //     `_mode`. A pane that grew a second split of its own would be answering a
  //     layout question the user already answered;
  // Never for a remote location's cache copy (RemoteView.tsx): the companions
  // (Claude chat, git, the parent's MCP) and the rail would all be about the
  // cache folder, not the `s3://` object the reader opened.
  // …and never IN A WORKSPACE FRAME (D1514): Claude lives in the window's
  // right panel (specified by later clauses), so the file draws no sidebar
  // and no rail and its content takes the whole width — its companions stay
  // content modes, as in a pane. Stage 2's "open this chat on the right"
  // hooks in here.
  const splitCapable = !!actionsInTopbar && !stat.is_dir && !IS_EMBED && !IS_WS_FRAME && !NO_SIDE_PANE && !remoteUrl;
  // …AND IN A WORKSPACE TAB the shown content frame is what the window's
  // panel chat marks (SPEC §56 WS-55): the same single-file preview
  // `splitCapable` describes, minus only the workspace-frame exclusion — there
  // is no sidebar here, the HOST's panel reads the mark down through the tab.
  // Never a Git view: that is a page of its own whose "content" is the Git
  // UI, which the panel photographs like any other page but does not mark.
  const tabAnnotatable = IN_TAB && !!actionsInTopbar && !stat.is_dir && !IS_EMBED && !NO_SIDE_PANE && !remoteUrl;
  const parts = partitionModes(offered);

  // --- the BORROWED companion `git`, and the parent's `mcp`, from this file's parent folder -
  // A working tree belongs to the FOLDER (templates/git/condition.py), and so does
  // an app's MCP manifest (templates/mcp/condition.py), so the registry keeps both
  // on the universal "/" key alone and this file's own template list will never
  // carry either. "What has changed in here" and "what tools does this app
  // publish" are worth just as much while reading one of its files, so this view
  // asks the PARENT DIRECTORY for its entries through the ordinary stat +
  // condition machinery every mode surface uses (lib/dir-mode — which is also
  // where the caching lives, so walking a folder file by file costs one probe per
  // mode rather than one per file). A parent outside a repository, or one that is
  // not an app, or one on a mount, denies the gate and there is simply no pill.
  // Only `git` is a SIDEBAR companion; the `mcp` probe feeds the crumb bar's
  // kebab and its dialog instead (`mcpSrc`, below).
  //
  // Unless the file HAS one of its own: a user registry may bind either mode to a
  // file extension, and then the entry is the file's, aimed at the file, and there
  // is nothing to borrow — offering both would draw the same mode twice.
  const parentDir = dirname(fsPath);
  const ownGit = parts.sidebar.some((e) => e.mode === "git");
  // …asked in a workspace tab too, where Git is a content mode (`frameGit`).
  const wsFileGit = IS_WS_FRAME && !stat.is_dir && !remoteUrl;
  const parentGit = useDirMode((splitCapable || wsFileGit) && !ownGit ? parentDir : null, "git");
  // The parent's MCP manifest, probed the same way — but never a sidebar entry
  // (mode-visibility's SIDEBAR_MODES is Claude and Git): it feeds the kebab's
  // "MCP config" row and the dialog behind it (`mcpSrc`, below).
  const parentMcp = useDirMode(splitCapable ? parentDir : null, "mcp");
  // One list, though `git` is the only borrowed companion (`mcp` was the second
  // and is a dialog now — McpDialog), because `sideSplit` ranks the assembled
  // set; the pending half names MODES rather than being a flag for the same
  // reason. A `?_side=mcp` deep link resolves to the default companion, as any
  // unknown `_side` does.
  const borrowedEntries = [!ownGit ? parentGit.entry : null].filter(
    (e): e is TemplateEntry => !!e
  );
  const borrowedPendingModes = [...(!ownGit && parentGit.pending ? ["git"] : [])];
  // Is THIS mode one the sidebar took from the parent? Asked in three places
  // downstream (the pending predicate, the iframe's target, the `_remote` flag),
  // and a predicate rather than three `m === "git" && !ownGit` because a file that
  // binds the mode itself must answer no at every one of them or the sidebar aims
  // a file-scoped view at the parent directory.
  const isBorrowedMode = (m: string): boolean => m === "git" && !ownGit;
  // GIT, A CONTENT MODE IN A WORKSPACE TAB (SPEC §56 WS-25): no sidebar and
  // no right-panel Git there, so the tab's mode menu offers it, LAST — this
  // target's own entry (a folder's, or a file's own binding), else the parent
  // folder's, borrowed and framed on the folder as the sidebar frames it
  // (`srcFor`). While the parent's probe is out its placeholder is listed
  // PENDING (CT-12's posture: a `?_mode=git` is not dropped before the
  // verdict); a denial takes it out. Never the default (gated, as the
  // template is — the placeholder says nothing), never for a remote cache copy.
  const frameGitEntry =
    IS_WS_FRAME && !remoteUrl
      ? (parts.sidebar.find((e) => e.mode === "git") ?? (wsFileGit ? parentGit.entry : null))
      : null;
  const frameGit: TemplateEntry | null = frameGitEntry ? { ...frameGitEntry, conditional: true } : null;
  // Registry order for the file's own companions, then SIDEBAR_MODES order over
  // the assembled list — Claude / Git, whatever the registry ranked
  // (see orderSidebarModes). `on` vs `offered` is the pending placeholder's whole
  // story and lib/preview-side is where it is written down: while the borrowed
  // probe is in flight the entry may be LISTED (so a `?_side=git` deep link is not
  // stripped before the verdict) but decides nothing — it cannot turn the split
  // on for a file that has no companion of its own, cannot become the toggle's
  // target, and cannot leave a `_side` behind if the verdict is no.
  //
  // `bound` is the icon supply for the DISABLED rows, and it is the one place
  // this component deliberately reaches past `templates` to the raw stat: a
  // companion whose gate said no was filtered out upstream (Preview's
  // `visibleModes`), and with it went the icon the switcher still has to draw —
  // an unavailable Claude is the Claude glyph dimmed, not a boxed "C". The
  // parent's `git` binding comes the same way from lib/dir-mode, which keeps it
  // through a denial for exactly this. Icons only: `path` never crosses over
  // (lib/preview-side), so none of these can become something to frame.
  const split = sideSplit({
    splitCapable,
    content: parts.content,
    own: parts.sidebar,
    borrowed: borrowedEntries,
    borrowedPending: borrowedPendingModes,
    // This file's own gates, for `defaultSide` alone: an absent `_side` must not
    // open a companion whose condition.py has not answered — `claude` HAS one, so
    // that is every file for as long as /api/fs/conditions takes, and on a
    // mount-backed file the answer is no (lib/preview-side's `defaultSide`).
    conditionsPending: conditions === null,
    bound: [
      ...partitionModes(stat.templates).sidebar,
      ...(parentGit.bound ? [parentGit.bound] : []),
    ],
  });
  const sideOn = split.on;
  // What the CONTENT pane may show, and what the SIDEBAR may show. Unsplit
  // surfaces put everything in the content list, which is what keeps their
  // behaviour byte-identical to before. Keyed on `offered` rather than on `on`:
  // the two differ only for a file with no companions of its own, where both
  // branches are the same list anyway, and the sidebar half has to keep listing
  // the pending entry for the deep link's sake.
  // A remote cache copy never gets here with a companion in `templates`
  // (Preview drops them upstream), so this needs no remote case.
  // IN A WORKSPACE FRAME (SPEC §56 WS-25) Claude is no content mode either:
  // it lives in the window's right panel. A URL that arrives on
  // `_mode=claude` was handed to the host at boot (workspace-bridge
  // `adoptWorkspaceArrival`) and opens the default mode. Git is one there,
  // the last (`frameGit`).
  const contentModes = split.offered
    ? parts.content
    : IS_WS_FRAME && parts.content.length > 0
      ? frameGit
        ? [...parts.content, frameGit]
        : parts.content
      : offered;
  const sidebarModes = split.offered ? split.all : [];
  // What the sidebar's switcher DRAWS, which is a longer list than the one above:
  // all three companions, the ones this file cannot show disabled and explaining
  // themselves (lib/preview-side). Kept apart from `sidebarModes` on purpose —
  // every decision below (`sideEntry`, `activeSide`, the toggle, the reconcile)
  // reads the short list, so a disabled row can be rendered without becoming
  // something the URL or the split can land on.
  const sidebarMenu = split.offered ? split.menu : [];
  // Pending, for a SIDEBAR entry. A borrowed entry is gated on the PARENT's
  // verdicts, resolved by lib/dir-mode — not on any of this file's, so it cannot
  // go through `isPending` (which reads `conditions`, this file's map, and would
  // call a borrowed entry settled the moment the file's own gates landed).
  // Everything else is an ordinary entry of this file's.
  const isSidePending = (t: TemplateEntry) =>
    isBorrowedMode(t.mode) ? borrowedPendingModes.includes(t.mode) : isPending(t);

  const defaultEntry = defaultTemplate(contentModes);
  // `mode` is what the user (or the URL) ASKED for; `entry` is what this paint
  // can actually render. They differ for exactly one render whenever a verdict
  // lands and DROPS the requested mode (a URL-requested conditional that
  // resolved false) — the reconciling effect below cannot run until after that
  // paint. So everything downstream keys off `entry.mode`, never off `mode`:
  // reading the stale request meant the held-frame swap spent that paint with
  // no frame at all (a blank pane), then mounted a frame for the dropped mode
  // whose `srcFor` is null, and only unwound it once the state caught up.
  const [mode, setModeState] = useState<string>(() => activeTemplate(contentModes).mode);
  const entry = contentModes.find((t) => t.mode === mode) || defaultEntry;
  const activeMode = entry.mode;
  // Reconcile the request with what actually rendered. Purely bookkeeping now
  // (the switcher's selection, and the guard in setMode) — no rendering waits
  // on it.
  useEffect(() => {
    if (mode !== activeMode) setModeState(activeMode);
  }, [mode, activeMode]);

  // What a tab's URL is kept to (`TabModeUrl`, below): in a tab frame only.
  // A failed parent probe is no answer (lib/dir-mode `failed`): a `_mode=git`
  // is never dropped on one.
  const tabModeUrl = IN_TAB ? (
    <TabModeUrl
      settled={conditions !== null && !(wsFileGit && !ownGit && (parentGit.pending || parentGit.failed)) && !isPending(entry)}
      known={Array.from(new Set([...contentModes, ...partitionModes(templates).content].map((t) => t.mode))).join(",")}
      active={entry.mode}
      defaultMode={defaultEntry.mode}
      onSwitch={(m) => askedSwitch(m)}
    />
  ) : null;

  // --- `_side`: which companion the sidebar shows, ABSENT = OPEN (D326) ------
  // Read from the URL at mount as a REQUEST — open/shut plus the companion named,
  // if any — then owned as state and written back through replaceSearch, since the
  // sidebar is a view of this same file and not a navigation. An absent `_side`
  // asks for "open at whatever this file offers first", exactly as it does on a
  // folder (lib/preview-side's header has the whole argument, and why the old
  // absent-means-closed rule had to go); `_side=off` is how a shut sidebar says so.
  //
  // The request itself is not persisted: it rides the URL. What survives a hop or
  // a refresh is held by the shared stores — the open/closed flag
  // (`lib/side-hidden-store`, persisted) and the last selected tab
  // (`lib/side-tab-store`, memory only) — and applies only where the URL is silent.
  const [sideReq, setSideReq] = useState<SideRequest>(() =>
    parseSide(location.search, getSideHidden())
  );
  // Whether the CURRENT `sideReq` is closed ONLY because the session's hidden
  // flag (`lib/side-hidden-store.ts`) closed a URL that was itself silent about
  // `_side` — as opposed to an explicit `_side=off`, which needs none of this
  // (see the reconcile effect below). Tracked separately from `sideReq` itself
  // because the reconcile effect must not write this particular closed state
  // into the URL: the flag lives in the store (persisted across reloads), and a
  // `_side=off` written on its behalf would make the URL, not just the store,
  // say shut — a link copied from the address bar for this file would carry a
  // close nobody clicked (exactly what `platform/lib/session-params.ts` strips
  // `_side` to prevent for recents), and an explicit `off` could no longer be
  // told from the stored preference.
  // `parseSide(location.search)` here (hidden defaulted false) is what the URL
  // ALONE would have resolved to; it differs from `sideReq.open` only in this
  // one case, since an explicit `_side` — off or a mode — resolves the same way
  // whether or not the flag is set (lib/preview-side's `unchosenOrHidden` is
  // only ever reached where the URL said nothing). `setSide` below always
  // clears this, since any explicit open/close from here on is real, URL-worthy
  // state, not a flag's inference.
  const [sideFromHiddenFlag, setSideFromHiddenFlag] = useState<boolean>(
    () => parseSide(location.search).open && !sideReq.open
  );
  // D495's two rules — "an explicit `_side` always wins" and "reopening on
  // either surface clears the flag" — collide exactly here: a deep link that
  // OPENS the sidebar (`?_side=claude`) wins over the flag per the first rule
  // (`parseSide`'s explicit branches never even look at `hidden`), but nothing
  // was clearing the flag for it, so the flag stayed "shut" even though the
  // panel the user is looking at right now is open. The very next hop to a
  // silent URL then closed it again — the opposite of what "wins" should mean
  // for state that outlives this one paint. Resolved as: a deep link that
  // OPENS is the same observable outcome as clicking reopen, so it clears the
  // flag too (see the corrected D495 entry in DECISIONS.md). The pure rule is
  // `sideReopenedByUrl` (lib/preview-side.ts); this is only a MOUNT-TIME
  // reconciliation of it — `setSide` is what keeps the flag current for every
  // click from here on.
  useEffect(() => {
    if (sideReopenedByUrl(getSideHidden(), sideReq)) setSideHidden(false);
    // Mount only, deliberately: this reconciles the flag against what the URL
    // asked for when this file OPENED, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Same request/paint distinction as `mode` above, and here it is RESOLVED rather
  // than reconciled: a verdict that denies the open companion cannot leave this
  // paint framing it, because `activeSide` is recomputed from the lists every
  // render and an unhonourable request falls to the default (lib/preview-side).
  const activeSide = resolveSide(sideReq, split, getSideTab());
  // THE COLUMN SLIDES (platform/lib/pane-presence): held mounted through its
  // exit, still showing the companion it had, like the app page's pane.
  const heldSide = useRef(activeSide);
  if (activeSide) heldSide.current = activeSide;
  const sidePane = usePanePresence(!!activeSide);
  const shownSide = activeSide ?? (sidePane.mounted ? heldSide.current : null);
  const sideEntry = activeSide ? sidebarModes.find((e) => e.mode === activeSide) ?? null : null;
  // Which companion a bare "open the sidebar" reopens: the last one the user had
  // open on this file, so closing and reopening is not a reset. STATE, not a ref,
  // because the toggle button RENDERS from it — it wears the icon of the mode it
  // would open, so a closed sidebar that last showed Git shows the Git
  // glyph, and a ref read during render is a value React does not promise is
  // current.
  const [lastSide, setLastSide] = useState<string | null>(null);
  useEffect(() => {
    if (activeSide) setLastSide(activeSide);
  }, [activeSide]);
  // The MCP dialog (McpDialog), opened from the kebab's row or from Open With →
  // MCP. State here rather than in the kebab because Open With (`openMode`) has
  // to reach it. Shut on every file hop: the dialog is about ONE folder's
  // manifest, and a hop may leave the folder.
  const [mcpOpen, setMcpOpen] = useState(false);
  useEffect(() => {
    setMcpOpen(false);
  }, [fsPath]);
  // What the toggle acts on, and so what it looks like (lib/preview-side). Over
  // the SETTLED companions only: a placeholder whose probe may yet say "no
  // repository here" must not put a button in the bar for the length of that
  // probe and take it away again, and must not outrank a companion this file
  // definitely has.
  const sideTargets = sideOn ? split.settled : [];
  const sideTarget = sideToggleTarget(sideTargets, activeSide, lastSide ?? getSideTab());
  const sideTargetEntry = sideTargets.find((e) => e.mode === sideTarget) ?? null;

  // --- the shell's git snapshot (`_snapshot`) --------------------------------
  // A commit clicked in the git sidebar puts the WHOLE SHELL into
  // `_snapshot=<sha>`, not merely this content pane: the sha arrives from the
  // sidebar's frame through the runtime's ancestor-window hop — a global on
  // this window, the same idiom `_fusedFsChanged` uses (static/runtime.js) —
  // and the RESPONSE to it is a URL write, deliberately, unlike the deleted
  // `_rev` design's in-memory selection: every frame under this shell (the
  // file explorer's own listing included) has to see the same commit, which
  // component state cannot reach.
  //
  // `useUrlVersion()` in the deps (code review finding B5, the reverse
  // direction): a commit selection or a "back to live" is a `replaceSearch`,
  // which does not dispatch `fused:navigate` — only `fused:urlchange`. Keyed
  // on `[fsPath]` alone, a `TemplatePreview` mounted for the same path never
  // noticed a mounted Listing.tsx's OWN `backToLive` clearing `_snapshot`
  // (or a companion pane's own selection changing it): this component kept
  // its stale `snapshotSha` state and kept building every frame's src with
  // it. `useUrlVersion` listens to `fused:urlchange`, which `replaceSearch`
  // always dispatches, so any writer of `_snapshot` — this component's own
  // handler below, or a sibling Listing.tsx — reaches this one too.
  //
  // The resolve/error/retry/back-to-live state machine itself lives in
  // `usePreviewSnapshot` (apps/explorer/lib/), extracted so it can be driven
  // through a hook-level test (this component has no render-test precedent
  // anywhere in this codebase) — see that hook's own comment for what each
  // field means; `backToLive` there is `clearShellSnapshot` (singleton, URL,
  // AND the git sidebar hop — round 3 findings 2 and 7), and `snapshotError`
  // is the round 3 finding 8 fix: a non-404 resolve failure used to leave
  // this pane pending forever with no way out.
  // (The hook itself is called at the top of this component: the canvas node
  // templates' snapshot rule, below `isPending`, needs `snapshotSha` before the mode
  // lists are built.)
  useEffect(() => {
    // Only the splitting surface installs the hook: it is the one surface with a
    // git sidebar to select in, and two instances racing for one window global
    // (a panel of panes) would have the last mount win the callback for all of
    // them. Re-installed per file so a resolve in flight from a PREVIOUS file
    // can never land after this effect's own cleanup has already fired.
    if (!splitCapable) return;
    let alive = true;
    window._fusedSnapshotSelected = (sha: unknown) => {
      if (!isSha(sha)) {
        // Back to live: drop both the resolution the carry rule and the
        // listing's own rewrite check, and the shell's own `_snapshot` param.
        backToLive();
        return;
      }
      getGitSnapshot(fsPath, sha)
        .then((r) => {
          if (!alive) return; // a later selection, or this file closed, already won
          const snap = { sha, dir: r.dir, app_dir: r.app_dir };
          setResolvedSnapshot(snap);
          applySelectedSnapshot(snap);
          // Finding B8: `location.search` is snapshotted BEFORE this `await`
          // (the `getGitSnapshot` round trip) if read at the top of the
          // handler — any OTHER `replaceSearch` landing in that window (e.g.
          // `setSide` writing `_side`) would then be silently discarded when
          // this write goes out, since it would overwrite the query string
          // with a stale copy taken before that other write happened. Reading
          // it fresh HERE, inside the `.then()`, is what makes this write
          // additive to whatever the query string actually is by the time
          // this call is ready to land, rather than a snapshot of what it
          // was when the click happened.
          const search = writeQueryParam(
            location.search.replace(/^\?/, ""),
            "_snapshot",
            sha
          );
          replaceSearch(location.pathname + (search ? "?" + search : ""));
        })
        .catch(() => {
          if (!alive) return; // a later selection, or this file closed, already won
          // No app folder encloses this path, a mount-backed path, git
          // trouble: the same posture the deleted `_rev` design took toward
          // a junk value — the pane stays live rather than surfacing a
          // broken param. But `preview()` in template.html arms the
          // sidebar's "previewing" banner and Checkout button
          // SYNCHRONOUSLY, before this resolve ever confirms anything — a
          // swallowed failure here used to leave the sidebar armed against
          // a sha this pane never actually adopted, DESTRUCTIVE Checkout
          // included, while the pane quietly stayed live (round 4, item 3;
          // the review filed this as a bare `.catch(() => {})`, but the
          // sidebar's own optimism is the root cause). See
          // `disarmSidebarOnFailedSelect`'s own comment for exactly what it
          // does and does not fix.
          disarmSidebarOnFailedSelect();
        });
    };
    return () => {
      alive = false;
      delete window._fusedSnapshotSelected;
    };
  }, [splitCapable, fsPath, backToLive, applySelectedSnapshot]);

  // The box the sidebar goes in — StatView's, one level up from #content, so the
  // column stands beside the crumb bar rather than under it.
  const sideSlot = usePreviewSideSlot();
  // Where the rail stands while the column is shut (below): this file, in
  // its folder — the folder's other chats ride under the file's own, faded
  // (claude-rail-lib `railRows`; owner, 2026-11-16).
  const railPlace = useMemo(
    () => ({ kind: "file" as const, file: fsPath, dir: parentDir }),
    [fsPath, parentDir],
  );
  // THE RAIL IS CLAUDE'S: it stands only where the Claude companion is ready
  // to open (`sideTargets`, the settled list), and its door opens CLAUDE —
  // not the last companion the toggle would (a git column reopened from a
  // rail of chat rings would be a lie). A file whose only companion is git
  // keeps the crumb bar's Show button and the bare reopen edge.
  // …and never beside a FULL-BODY chat (`_mode=claude`, the content pane
  // itself the chat): a rail of this file's chats next to this file's chat
  // would be the same thing twice. The bar's Show button and the bare edge
  // stand there, as they did.
  const railHere = !!sideSlot && activeMode !== CHAT_MODE && sideTargets.some((e) => e.mode === "claude");
  const openClaudeSide = () => setSide("claude");
  // The rail's Git section opens the git companion where this file has one.
  const railGitDoor = sideTargets.some((e) => e.mode === "git") ? () => setSide("git", "git") : undefined;
  // IN A WORKSPACE TAB the window's one rail stands instead (§56 WS-20): this
  // page says what its rail would show, as data.
  useWorkspacePlace(
    IS_WS_FRAME && !stat.is_dir && !remoteUrl
      ? {
          place: railPlace,
          newTask: { target: fsPath, waiting: null, on: null },
          fileModes: {
            path: fsPath,
            mode: entry.mode,
            rev: snapshotSha ?? "",
            // Git is a mode of the tab's menu only — no rail door (WS-21).
            doors: contentModes
              .filter((t) => t.mode !== entry.mode && !isPending(t) && t.mode !== "git")
              .map((t) => ({ mode: t.mode, title: modeTitle(t.mode), icon: t.icon })),
            srcs: Object.fromEntries(
              contentModes.map((t) => [
                t.mode,
                embedSrc(fsPath, "?" + new URLSearchParams({ _mode: t.mode, ...(snapshotSha ? { _snapshot: snapshotSha } : {}) }).toString()),
              ]),
            ),
          },
        }
      : null,
  );

  // The one writer. `null` CLOSES, and closing is a value (`_side=off`) rather
  // than a deleted param now that absence means open — while choosing the
  // companion a bare URL would have opened deletes the param instead, so the
  // ordinary state keeps the clean URL (`sideParam`, lib/preview-side).
  //
  // Also the one place that records a close/reopen into the session's shared
  // hidden flag (`lib/side-hidden-store.ts`) — a close here must be visible to
  // the folder pane's later mounts too, same store either surface writes.
  //
  // `tab` is the companion the user EXPLICITLY picked (the switcher, App Doctor's
  // Open Git) and is the ONLY thing that writes the remembered tab
  // (`lib/side-tab-store.ts`), mirroring Listing. A toggle reopen, a close and the
  // reconcile pass none: reopening on a file that lacks the remembered companion
  // lands on a fallback, and recording that would overwrite the real pick.
  const applySide = (next: string | null, tab?: string) => {
    setSideHidden(next === null);
    if (tab) setSideTab(tab);
    // A user click is always real, URL-worthy state now, whichever way it
    // went — the flag-only closed state `sideFromHiddenFlag` guards against
    // does not survive a click either way.
    setSideFromHiddenFlag(false);
    // Written textually (`writeQueryParam`) so a click on the sidebar cannot
    // re-encode a template's own params on its way past them — LSN-2's verbatim
    // rule, and this runs on the first close of every auto-opened sidebar.
    const search = writeQueryParam(
      location.search.replace(/^\?/, ""),
      "_side",
      sideParam(next, split.defaultSide)
    );
    replaceSearch(location.pathname + (search ? "?" + search : ""));
    setSideReq({ open: next !== null, mode: next });
  };
  /**
   * …AND TAKING THE CLAUDE PANEL OFF SCREEN ASKS FIRST (Bugbot review of
   * caef75eb1, MED-3).
   *
   * The panel's ✕ and a switch to another companion both REPLACE what is on
   * screen without a navigation — `replaceSearch` is deliberately unguarded, it
   * is the in-place param sync — so the composer inside simply unmounted, and an
   * unsent message was saved without anybody being told. That is the one door
   * this design hands the reader: the same `confirmLeave()` the chat's own Back
   * and session-switch ask (platform/lib/router.ts), and a "stay" leaves the
   * panel exactly where it was.
   *
   * Only when CLAUDE is what is going away: every other companion has nothing to
   * lose, and a question in front of a git panel's ✕ is a dialog nobody earned.
   */
  const setSide = (next: string | null, tab?: string) => {
    if (activeSide !== "claude" || next === "claude") {
      applySide(next, tab);
      return;
    }
    void confirmLeave().then((ok) => {
      if (ok) applySide(next, tab);
    });
  };
  const toggleSide = () => {
    if (activeSide) setSide(null);
    else if (sideTarget) setSide(sideTarget);
  };

  // --- the CLAUDE sidebar's seeded prompt (`window._fusedAskClaude`) ---------
  // The git sidebar's "Fix with AI" button has no chat of its own — it hands the
  // prompt it built to whichever ancestor owns a Claude sidebar, through the
  // runtime's ancestor-window hop (static/runtime.js `noteAskClaude`), the same
  // idiom `_fusedSnapshotSelected` above uses for `_snapshot`.
  //
  // THIS IS A PULL, NOT A PARAM (review #804 round 2). It used to be a
  // `_fused_ask` query baked into the chat's URL, kept one-shot by a cache
  // keyed on "has the src's own base changed" — and that shape had a hole no
  // amount of caching closed: ANY remount for a reason that has NOTHING to do
  // with a new ask (toggling the sidebar to `git` and back, closing and
  // reopening the folder pane, a panel/tab reattaching) rebuilt the exact same
  // cached address and replayed the ask into a brand-new conversation.
  //
  // So the prompt lives here as plain in-memory state instead, and the host
  // pulls it once per ask (the ledger below). Consumption is then a property
  // of WHEN a pull happens rather than something a cache has to reconstruct.
  const claudeSeedRef = useRef<string | null>(null);
  // A new ask can arrive while claude is ALREADY showing — a second "Fix with
  // AI" click without leaving it first — and that is the one case a plain ref
  // cannot handle: the chat (sidebar OR content pane) is `key`ed on the mode
  // and the delivery, so nothing remounts it to boot with the new text until
  // the ledger below has pulled it. This state is what triggers that pull:
  // bumped on every incoming ask (see the ref below).
  const [claudeAskInstance, setClaudeAskInstance] = useState(0);
  // WHO PULLS THE ASK: the host reads-and-clears once per ask
  // (`claudeAskInstance` is bumped on every incoming one) and hands the text
  // down as `initialAsk`, which lands on the chat's own ask branch (T:19194).
  // A LEDGER, not a memo: the pull IS the clear (lib/claude-ask.ts), so it must
  // happen exactly once per ask — and in a COMMITTED EFFECT, because a render
  // React discards (StrictMode, a concurrent interruption, a Suspense retry)
  // would consume the ask irrecoverably.
  //
  // The delivery is what the mount is keyed on, not the arrival: keying on
  // `claudeAskInstance` remounted on the render BEFORE the effect had pulled
  // anything, so the fresh chat booted with no ask and the text then arrived as
  // a prop change its boot had already read past (`booted.current`).
  const [askDelivery, setAskDelivery] = useState<{ text: string; seq: number } | null>(null);
  const pulledFor = useRef(-1);
  useEffect(() => {
    if (pulledFor.current === claudeAskInstance) return;
    pulledFor.current = claudeAskInstance;
    const text = takeClaudeAsk(claudeSeedRef);
    if (text) setAskDelivery({ text, seq: claudeAskInstance });
  }, [claudeAskInstance]);
  // AND CLEARED ONCE IT HAS BEEN HANDED OVER. The mount keyed on this seq read
  // the text at its own boot; a LATER remount at the same key — toggling the
  // sidebar companion to git and back is one, see the held-frame note below —
  // must not replay the same ask into a brand-new conversation, which is the
  // round-1 bug the read-is-the-clear pull exists to prevent.
  const deliveredAsk = useRef(-1);
  useEffect(() => {
    if (askDelivery) deliveredAsk.current = askDelivery.seq;
  }, [askDelivery]);
  const nativeAsk =
    askDelivery && deliveredAsk.current !== askDelivery.seq ? askDelivery.text : null;
  // --- review #804 round 3: is claude actually going to be SHOWN? ----------
  // `window._fusedAskClaude`'s return value has to mean that, not merely "a
  // callback exists" (finding 4) — and answering it honestly is also what
  // closes finding 1 (a target with no sidebar at all, a directory opened at
  // `?_mode=git` as Preview's MAIN BODY, still has a real route to claude:
  // its own content-mode switch) and finding 3 (a seed is only ever STORED
  // once we already know it is about to be delivered, so there is nothing
  // left to leak into an unrelated later boot).
  //
  // `claudeSideEntry`/`claudeContentEntry` ask the exact question `resolveSide`/
  // `setMode`'s own gate would ask of a click doing this by hand — `split.all`
  // is what `_side` may NAME (preview-side.ts), `contentModes` is what
  // `setMode` may switch to — with `claudeEntryReady` additionally requiring
  // the gate to have SETTLED (not merely exist): a pending verdict is not a
  // "no", but promising delivery for it would be exactly finding 3's hole
  // again, so it reads as "not ready yet" and the click can be retried once
  // the gate lands.
  const claudeSideEntry = split.all.find((e) => e.mode === "claude") ?? null;
  const claudeSideReady = claudeEntryReady(
    claudeSideEntry,
    !!claudeSideEntry && isSidePending(claudeSideEntry)
  );
  const claudeContentEntry = contentModes.find((t) => t.mode === "claude") ?? null;
  const claudeContentReady = claudeEntryReady(
    claudeContentEntry,
    !!claudeContentEntry && isPending(claudeContentEntry)
  );
  const claudeAskRoute = resolveClaudeAskRoute({
    splitCapable,
    sideReady: claudeSideReady,
    contentReady: claudeContentReady,
  });
  // The action this render would take, kept in a ref updated on EVERY render
  // (no dependency array) rather than folded straight into the installed
  // export below — review #804 round 3 finding 6. The export itself is
  // installed ONCE (empty deps) and stays a stable function forever; without
  // this indirection it would have to be reinstalled whenever anything it
  // closes over changes (`claudeAskRoute`, `setSide`, `setMode`) to stay
  // current, and the ORIGINAL version of this hook — reinstalled only on
  // `splitCapable` changing — proved that "this closure doesn't need to
  // react" is exactly the kind of claim that goes stale quietly: `setSide`
  // reads `split.defaultSide`, which resolves asynchronously from the
  // companion gates and can legitimately change without `splitCapable` doing
  // so, and an ask handled through the stale closure would write the wrong
  // `_side` spelling (explicit when it should be the clean/default form, or
  // the reverse) — invisible in the moment (`sideReq` still paints correctly)
  // and wrong only on a later reload or bookmark. Delegating through a ref
  // updated every render is what makes "always current" true without paying
  // for a reinstall on every one of those renders too.
  const claudeAskActionRef = useRef<(text: string) => boolean>(() => false);
  useEffect(() => {
    claudeAskActionRef.current = (text: string) => {
      // In a tab no pane or Claude mode is drawn: the window's panel takes it.
      if (IS_WS_FRAME) return askInWorkspace(fsPath, text);
      if (claudeAskRoute === null) return false;
      claudeSeedRef.current = text;
      setClaudeAskInstance((n) => n + 1);
      if (claudeAskRoute === "side") {
        // Switches the sidebar to Claude — REPLACING whatever companion (most
        // often `git`, the one that just failed) was showing. Two sidebars is
        // not a layout this column has, and it is not a loss here: the error
        // and the repo state the git pane knew are already folded into `text`.
        setSide("claude");
      } else {
        // No sidebar exists for this target (review #804 round 3 finding 1) —
        // most commonly a DIRECTORY opened at `?_mode=git` as Preview's own
        // main body, where `splitCapable` is false because `stat.is_dir` is
        // true. Claude is still one of this target's ordinary content modes,
        // so switch the whole pane to it the same way clicking its own
        // switcher entry would.
        void setMode("claude");
      }
      return true;
    };
  });
  // Bare "/" with no chat on screen (lib/chat-focus): open the Claude sidebar
  // and let its composer take the caret once it mounts. Same every-render ref
  // as the ask above, so the once-installed listener never reads stale gates.
  const openChatRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    openChatRef.current = () => {
      if (!splitCapable || !claudeSideReady) return false;
      // Already on Claude but its composer did not take the key (still
      // booting): arm the focus for when it registers, and keep the key.
      armFocusOnRegister();
      // No `tab`: a keystroke is not an explicit companion pick, so the
      // remembered tab (lib/side-tab-store) stays what the reader chose.
      if (activeSide !== CHAT_MODE) applySide(CHAT_MODE);
      return true;
    };
  });
  useEffect(() => {
    const onOpenChat = (e: Event) => {
      if (!e.defaultPrevented && openChatRef.current()) e.preventDefault();
    };
    document.addEventListener(OPEN_CHAT_EVENT, onOpenChat);
    return () => document.removeEventListener(OPEN_CHAT_EVENT, onOpenChat);
  }, []);
  // A directory's `_listing` mode embeds its OWN `<Listing>` (the folder
  // peek, below) — the same window, a CHILD component — and that component
  // installs its own copy of this pair for its OWN companion pane
  // (Listing.tsx, gated on `paneEnabled`). Two installers in one window would
  // just be a last-mount-wins race for the property assignment, so this one
  // stands down entirely while `_listing` owns the screen, and reclaims the
  // export the moment the mode moves to anything else (including back to a
  // route this component itself can serve, like `claude` or `git` directly).
  const suppressForListing = entry.mode === "_listing";
  useEffect(() => {
    if (suppressForListing) return;
    window._fusedClaudeAsk = (text: unknown) => {
      if (typeof text !== "string" || !text) return false;
      return claudeAskActionRef.current(text);
    };
    return () => {
      delete window._fusedClaudeAsk;
    };
    // The only thing this effect needs to re-run for is `suppressForListing`
    // itself — everything the wrapper function DOES is read fresh out of
    // `claudeAskActionRef.current` at call time (see that ref's own comment),
    // so the wrapper never goes stale just by staying installed.
  }, [suppressForListing]);
  // A still-pending ask abandoned by a file navigation that lands BETWEEN
  // storing the seed (once `claudeAskRoute` confirmed it was about to be
  // delivered) and the switch actually completing — the target changes out
  // from under a `setSide`/`setMode` call already in flight — must not
  // survive into an unrelated later boot on a DIFFERENT file: `fsPath` carries
  // no key of its own into `PreviewSidebar`'s iframe (unlike the folder pane's
  // `paneKey`, which already includes it), so without this the ref would sit
  // there until the next file's claude sidebar opened and pulled someone
  // else's error.
  useEffect(() => {
    claudeSeedRef.current = null;
  }, [fsPath]);

  // The other side of a "Fix with Claude" staged from OUTSIDE this surface
  // entirely — a repo-updates row in the activity card (shell/
  // RepoUpdatesDock.tsx), which stages `{path, prompt}`
  // (lib/pending-claude-ask.ts) and navigates here rather than calling
  // `window._fusedClaudeAsk` the way the git companion's OWN button does,
  // because that export only exists once a surface for this exact path is
  // already mounted — the whole reason this file's copy of the pull exists.
  // Gated on `claudeAskRoute` (not merely mounted) for the same reason the
  // installer above is: nothing may be handed to a surface whose Claude
  // entry cannot actually show it yet. ALSO gated on `suppressForListing`,
  // for the same reason the installer above stands down there: a directory
  // is exactly the target "Fix with Claude" navigates to (the repo root),
  // which mounts `_listing` mode — `claudeAskRoute` resolves to `"content"`
  // there (no split), so without this gate this file's own pull would win
  // the race against the child `<Listing>`'s independent pull and consume
  // the staged ask itself, `void setMode("claude")`-ing over the folder
  // listing wholesale instead of leaving it to whichever installer the
  // Lockstep contract actually intends for a directory target.
  // `askVersion` (finding 17b, code review 2026-08-27): the case
  // `[fsPath, claudeAskRoute, suppressForListing]` alone misses is a SECOND
  // stage for the SAME path while this surface never left it — the common
  // one, since the user is usually already looking at the very repo whose
  // card just failed. None of those three deps change, so without this the
  // effect would never re-run and the prompt would sit unseen until it
  // expires. `pending-claude-ask.ts`'s own header has the full reasoning;
  // Listing.tsx's copy of this hook does the identical thing, independently
  // (the "Lockstep" its own comment names) — this file's own subscription
  // must not be merged into that one.
  const askVersion = useSyncExternalStore(
    subscribePendingClaudeAsk,
    pendingClaudeAskVersion,
    pendingClaudeAskVersion,
  );
  useEffect(() => {
    if (suppressForListing) return;
    if (!claudeAskRoute) return;
    const prompt = takePendingClaudeAsk(fsPath);
    if (prompt) claudeAskActionRef.current(prompt);
  }, [fsPath, claudeAskRoute, suppressForListing, askVersion]);

  // Keep the URL honest about what is actually open, for the cases the user's
  // own clicks don't cover: the legacy `_mode=claude` migration above, and a
  // `_side` that named a mode this file doesn't offer (a carried-over param, or
  // a gate that has just denied it). Both are REPLACED, never pushed — neither
  // is a place the Back button should have to visit. The rules, including which
  // of them a still-pending borrowed entry suspends, are in lib/preview-side.
  //
  // Guarded on `splitCapable` and not on the split being ON, which is the whole
  // point: a borrowed `git` that resolves to DENIED takes the split off with it,
  // and a `_side=git` left in the URL there is a param naming a state nothing on
  // this file can honour. (It used to be worse than that — the session sidecar
  // recorded the query and replayed it on the next bare open, which the `_side`
  // strip was written to prevent. That sidecar is gone outright now, D329; the
  // strip lives on for the recents store, lib/session-params.)
  // The tab on screen came only from the remembered store: the reconcile must not
  // write it (see `sideFromMemory`). Recomputed each render, so it is a dep.
  const activeFromMemory = sideFromMemory(sideReq, activeSide, getSideTab());
  const sideKeys = sidebarModes.map((e) => e.mode).join(",");
  useEffect(() => {
    const search = reconcileSideSearch(location.search, {
      splitCapable,
      offered: split.offered,
      // NOT `sideReq.open` when the hidden flag alone is what closed it —
      // `sideFromHiddenFlag`'s own comment has the full argument. Passing
      // `true` here with `activeSide` genuinely null (the panel IS shut for
      // rendering) lands in `reconcileSideSearch`'s own "no verdict yet, leave
      // `_side` alone" branch, which is exactly the outcome wanted: the URL
      // stays exactly as silent as it already was.
      open: sideFromHiddenFlag ? true : sideReq.open,
      activeSide,
      defaultSide: split.defaultSide,
      fromMemory: activeFromMemory,
    });
    if (search === null) return; // already agrees
    replaceSearch(location.pathname + (search ? "?" + search : ""));
    // `sideKeys` is in the deps because a landing verdict is what makes a
    // previously-fine `_side` stale.
  }, [
    splitCapable,
    split.offered,
    split.defaultSide,
    sideReq.open,
    sideFromHiddenFlag,
    activeSide,
    activeFromMemory,
    sideKeys,
  ]);
  // `_listing` sentinel (D81): the shell's built-in directory listing, mounted
  // in place of the preview iframe — no iframe, no `_file`. Every directory
  // renders through this same header + body chrome (even a plain folder's
  // single `_listing` mode), so the preview header is uniform across files and
  // dirs.
  const isListing = entry.mode === "_listing";
  // Whether the listing's right preview pane is showing — and it is now the same
  // question as "is this a listing at all". The pane has no on/off state to read
  // (no toggle, no `preview` param, no saved key) and, since D282, no width gate
  // either: a Listing that can have a pane has one. This used to measure THIS body
  // with the same ResizeObserver the listing used, so the two could not disagree
  // about whether 700px had been reached; with the threshold deleted there is
  // nothing to measure and nothing to agree on.
  //
  // Used for the one thing the pane displaces: .preview-browse-chip, whose
  // corner is INSIDE the pane when there is one (see its comment below) — an
  // embed-only control now, but an embedded listing can have a pane too. **So the
  // chip no longer appears over a listing at any width**, where a narrow embed
  // used to get one; a `.zarr` folder's embed reaches its map through the chip
  // only while showing the MAP (the `isListing` half), not while showing the
  // listing. The top-bar mode control is not displaced but removed — for an
  // explorer folder it is gone whether the pane is open or not; see headerActions.
  const listingPaneOpen = isListing;
  // Tab title (App's StatView owns the actual document.title write, and it
  // also feeds the default bookmark name and the Recents row — see
  // Breadcrumb.tsx / recents.ts): only a "_render" entry is the file's OWN
  // html, so only it can carry an authored <title> worth showing over the
  // filename — a template's title is a fixed generic string ("CSV preview")
  // that's strictly worse than the filename StatView falls back to. So a
  // known title must OUTLIVE a mode switch away from "_render": switching
  // modes is local state on this same TemplatePreview instance (`mode`),
  // not a remount, and the filename is often undescriptive ("index.html") —
  // clearing a real title back to that on every switch would be a strict
  // downgrade. Only reset on true unmount (TemplatePreview swapped out
  // entirely — the resolving spinner, FallbackPreview, a re-stat that
  // errors), so a title never outlives the file whose page set it; the
  // "_render" branch overwrites it (to a fresh value, or null if genuinely
  // absent) once its iframe loads. Same-origin iframe (D3/D4 — /render
  // always serves same-origin), so a direct contentDocument read is safe and
  // needs no postMessage round trip.
  const titleObserverRef = useRef<MutationObserver | null>(null);
  useEffect(() => {
    return () => {
      titleObserverRef.current?.disconnect();
      titleObserverRef.current = null;
      onRenderedTitle?.(null);
    };
  }, [onRenderedTitle]);
  const onRenderFrameLoad = (e: React.SyntheticEvent<HTMLIFrameElement>, frameMode: string) => {
    if (frameMode !== "_render" || entry.mode !== frameMode) return;
    // Guards a slow "_render" iframe's load firing AFTER a switch away from
    // it. Two independent guards, both needed: the frame may still be
    // CONNECTED (the held-frame swap keeps the outgoing frame mounted while the
    // incoming one fades in), so the mode comparison above is what rejects a
    // late load from a frame that is no longer the active one; isConnected
    // still covers a frame React has already detached, checked at call time
    // rather than closure-capture time.
    const frame = e.currentTarget;
    if (!frame.isConnected) return;
    const doc = frame.contentDocument;
    const report = () => {
      if (!frame.isConnected) return;
      onRenderedTitle?.(doc?.title.trim() || null);
    };
    report();
    // The authored title can change after load (e.g. a page updates
    // document.title once async data arrives) — watch <head> (not just the
    // <title> node) so both a text edit on an existing <title> and a
    // <title> element added after load are caught; the isConnected guard in
    // `report` covers the same stale-after-unmount race as above.
    titleObserverRef.current?.disconnect();
    if (doc?.head) {
      const observer = new MutationObserver(report);
      observer.observe(doc.head, { childList: true, subtree: true, characterData: true });
      titleObserverRef.current = observer;
    }
  };

  // One switch at a time: the flush below is async, and a second click landing
  // mid-flight could resolve in either order, desyncing iframe key / local
  // state / shell `_mode`. Clicks during a pending switch are dropped.
  const switching = useRef(false);
  // The mode a click is currently switching TO, or null. The flush in
  // doSetMode can block for up to 10s on __fusedFlushEdits, and clicks landing
  // in the meantime are dropped — with nothing on screen that read as a dead
  // button, so the switcher shows a spinner on this entry until the iframe swap
  // begins (A4).
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const setMode = async (next: string) => {
    if (next === activeMode || switching.current) return;
    // Unresolved gate: not selectable (the switcher disables it too).
    const target = contentModes.find((t) => t.mode === next);
    if (target && isPending(target)) return;
    // IN A TAB, A SWITCH ONTO A PAGE ANOTHER TAB SHOWS (Listing or a file's
    // mode ⇄ Git beside a tab on the other, §56 WS-46) is the host's: it shows
    // that tab, and this one stays exactly as it is — asked before anything
    // here moves (no spinner, no flash of the other mode).
    if (IN_TAB) {
      const search = modeSwitchQuery(location.search, next, defaultEntry.mode, true, isAppPath(location.pathname));
      if (takeWorkspaceModeSwitch(location.pathname + (search ? "?" + search : ""), defaultEntry.mode)) return;
    }
    switching.current = true;
    setSwitchingTo(next);
    try {
      await doSetMode(next);
    } finally {
      switching.current = false;
      setSwitchingTo(null);
    }
  };

  // THE HOST'S ASK (TabModeUrl, in a tab): another tab picked `m` onto this
  // page. Run by the ordinary switch — flush first — once nothing else is.
  const askedSwitch = (m: string): ModeAskAnswer => {
    const t = contentModes.find((x) => x.mode === m);
    if (!t) return "drop";
    if (switching.current || isPending(t)) return "wait";
    if (m === activeMode) return "drop";
    void setMode(m);
    return "now";
  };

  const doSetMode = async (next: string) => {
    // The flush below is async: if the user navigates to ANOTHER file while
    // it's in flight, writing `_mode` against the then-current location would
    // stamp the switch onto the wrong file's URL. Capture where the switch
    // started and abort if the location moved.
    const startedAt = location.pathname;
    // Switching modes REMOUNTS the preview iframe (React key change) — an
    // editor buffer with edits newer than the last autosave would be silently
    // discarded. Same-origin, so ask the iframe to flush first (the code
    // template exposes __fusedFlushEdits); refuse the switch when the buffer
    // can't be made safe (save failure / unresolved conflict — the template's
    // own banner explains). The 10s bound only catches a truly hung write so
    // the switcher can't wedge forever; timing out aborts the switch, never
    // the save.
    // `.is-shown` picks the ACTIVE frame: the held-frame swap can leave an
    // outgoing frame mounted alongside it, and flushing that one's (already
    // detached) editor buffer would be a no-op that silently loses edits.
    const frame = document.querySelector<HTMLIFrameElement>(".preview-body iframe.is-shown");
    const flush = frame?.contentWindow && (frame.contentWindow as any).__fusedFlushEdits;
    // Awaited only when there is something to flush, as before: a page with no
    // editor switches in the same tick.
    if (typeof flush === "function" && !(await flushedBeforeSwitch(flush))) return;
    if (location.pathname !== startedAt) return; // navigated away mid-flush
    // …and, in a tab, asked again: another tab may have come onto that page
    // while the flush ran (WS-46).
    if (IN_TAB) {
      const after = modeSwitchQuery(location.search, next, defaultEntry.mode, true, isAppPath(location.pathname));
      if (takeWorkspaceModeSwitch(location.pathname + (after ? "?" + after : ""), defaultEntry.mode)) return;
    }
    // Selecting the default mode DELETES _mode (clean URLs); any other mode
    // sets it. In a tab frame the mode left's `view` goes too (Reader's,
    // lib/frame-mode-url).
    const search = modeSwitchQuery(location.search, next, defaultEntry.mode, IN_TAB, isAppPath(location.pathname));
    replaceSearch(location.pathname + (search ? "?" + search : ""));
    setModeState(next);
  };

  // "_render" sentinel (PT-12): render the target file itself, no _file param.
  // Ordinary entries: target file rides on the iframe's own URL as _file —
  // the shell URL's pathname already names the file, so no duplication there.
  // `_listing` builds no src — it renders a shell component, not an iframe.
  //
  // `_snapshot` rides here and on the shell's OWN url, unlike the deleted
  // `_rev` design (lib/preview-rev.ts, deleted): a snapshot is a
  // property of the whole page, not just what this one frame is showing, but
  // this frame still needs it on ITS OWN src — the runtime reads params off
  // its own frame's query (`ownQuery`, static/runtime.js), so a param that
  // rides only on the shell's address bar is invisible inside the iframe. The
  // runtime rewrites readFile/rawUrl/stat/runPython paths under the app
  // folder to the extracted tree instead of fetching through a special
  // endpoint — which is why no template changes a line for this.
  //
  // `_snapshot_dir`/`_snapshot_app` ride ALONGSIDE `_snapshot`, carrying the
  // exact `dir`/`app_dir` THIS component already resolved (`getGitSnapshot`,
  // the effects above) — so the frame's own runtime.js never has to
  // re-resolve `/api/git/snapshot` itself before it can rewrite a read. That
  // used to be a real, structural race (code review finding B1): a
  // template's boot-time `fused.readFile(fused.params.get("_file"))` runs
  // synchronously, essentially always before a fresh network round trip
  // could complete, so a pane opened at commit X rendered TODAY's file for
  // that whole window. Handing the already-resolved answer down instead
  // means the frame's own runtime.js needs no fetch at all in the ordinary
  // case — see static/runtime.js's own comment on `resolvedSnapshot`.
  //
  // The "_render" sentinel ADDITIONALLY rewrites `path` ITSELF to the
  // extracted file (`snapshotFrameSrc` does this internally, against THIS
  // component's own `snapshotResolved` — see that const's own comment on why
  // not the singleton) rather than only carrying `_snapshot` for the runtime to
  // resolve against — GET /render
  // (server/routers/render.py) has no `_snapshot` awareness of its own, so
  // an app previewed as ITSELF used to show its LIVE document body and
  // script under an active snapshot, with only the `fused.*` calls that
  // document's own script made resolving against the commit — two eras
  // mixed in one frame (finding A1, the feature's headline claim). Once the
  // src already addresses the extracted entry, there is nothing left for the
  // runtime to re-resolve for this frame's OWN document, and no race to lose
  // — which is what collapses A1 into the same fix as B1 rather than a
  // second, separate one. Ordinary template entries need no equivalent
  // rewrite of `path`/`_file`: that param always names the reader's own
  // install-tree asset or the previewed FILE, both already resolved by the
  // runtime's rewrite rule once it has `_snapshot_dir`/`_snapshot_app` in
  // hand.
  // `snapshotResolved`/`snapshotPending` are `usePreviewSnapshot`'s own
  // `snap`/`pending` (destructured above) — that hook already applies the
  // same "sha matches AND app_dir actually encloses THIS file" check this
  // used to re-derive here by hand (code review finding [3], round 2: two
  // apps in one repo share shas, so matching the sha alone is not enough).
  // A shell loaded as a card thumbnail (IS_PREVIEW) forwards the flag onto
  // every render it triggers, so peeking at an app's entry page is not
  // recorded as opening the app (D301 records on GET /render by default).
  //
  // `_nofocus=1` rides along on the same condition, not on a second flag of its
  // own: a thumbnail is display-only, so nothing in it may take the keyboard —
  // and focus inside a frame scrolls that frame into view, which propagated out
  // to the card grid's scroller and jumped the grid to that card (D348,
  // platform/lib/frame-focus.ts). Pairing it with IS_PREVIEW is also what makes
  // it INHERIT: IS_PREVIEW is true for any descendant of a thumbnail shell
  // (router.ancestorIsPreview), so a peeked page that itself embeds an app
  // stamps the nested render too.
  const thumbFlags = IS_PREVIEW ? "&_preview=1&_nofocus=1" : "";
  const srcFor = (m: string): string | null => {
    if (m === "_listing") return null;
    // Both branches below route through the shared `snapshotFrameSrc`
    // (platform/lib/snapshot-param.ts) rather than composing the src by
    // hand — the app page's own copy of this logic (AppPage.tsx, AppFiles.tsx)
    // is what code review's root-cause finding traced every one of findings
    // 1/2/4 back to: each lesson this function had already learned (rewrite
    // `path` AND append all three snapshot params AND refuse a frame during
    // the resolve window) was lost when re-implemented from scratch. The
    // helper's own pending check (`sha` claimed, `snap` not yet resolved)
    // is exactly `snapshotPending` below, restated once for every caller.
    if (m === "_render") {
      // A1: the extracted file itself when snapshotted — a no-op (`fsPath`
      // unchanged) whenever `snapshotResolved` is null, which is every
      // non-snapshotted render. `snapshotResolved` is passed EXPLICITLY
      // (code review finding [1], round 2), not the module singleton
      // `getResolvedSnapshot()` a sibling Listing.tsx/useSnapshotForFolder
      // may have last written: a split view with a Listing on one app and
      // this Preview on another, both under the SAME sha (two apps in one
      // repo share shas), could leave the singleton holding the OTHER
      // pane's resolution by the time this runs — the rewrite would then
      // find no prefix match for THIS file and return the live path while
      // the snapshot params (built from `snapshotResolved` inside the
      // helper) still described THIS pane's own app — live content
      // rendered under a snapshot pill, exactly the mixed-era bug finding
      // A1 exists to close.
      return snapshotFrameSrc({
        snap: snapshotResolved,
        sha: snapshotSha,
        path: fsPath,
        extra: thumbFlags,
      });
    }
    // The parent's Git in a workspace tab (`frameGit`): its template aimed at
    // the folder, the sidebar's own framing (`sideSrcFor`).
    if (frameGit && m === "git" && isBorrowedMode(m)) {
      return frameGit.path === null
        ? null
        : `/render?path=${encodeURIComponent(frameGit.path)}&_file=${encodeURIComponent(parentDir)}${thumbFlags}`;
    }
    const t = templates.find((x) => x.mode === m);
    return t
      ? snapshotFrameSrc({
          snap: snapshotResolved,
          sha: snapshotSha,
          path: t.path as string,
          // `t.path` is the TEMPLATE's own file, never the subject
          // (`fsPath`, carried instead via `_file` in `extra` below) — code
          // review finding 4, second round: a template's path must never be
          // rewritten onto the snapshot even in the case (not true today,
          // but not enforced either) that it happens to sit under this
          // app's `app_dir`.
          rewritePath: false,
          extra: `&_file=${encodeURIComponent(fsPath)}${thumbFlags}${SAVE_ON_FLAG}`,
        })
      : null;
  };

  // The SIDEBAR's iframe URL. Built here rather than through `srcFor` above,
  // because the two differ on both of the things that URL says:
  //
  //   WHICH ENTRY. The borrowed `git` entry is not in `templates` (it is the
  //   parent folder's — see above), so a lookup there would miss it. The lookup
  //   is `sidebarModes`, which is the list the column is actually showing.
  //
  //   WHAT `_file` NAMES. For the companions of this file, this file. For a
  //   borrowed `git`, the PARENT DIRECTORY — the template is unchanged and asks
  //   git about whatever `_file` names, so aiming it at the folder is the whole
  //   of the borrowing.
  //
  // Null while the mode's gate is unresolved — a pending borrowed entry has no
  // template path yet — and the column holds a spinner. The CHAT is a mount,
  // not a document, so it has no address: its answer is "" once its gate has
  // resolved, which is all `PreviewSidebar` reads it for. The "Fix with AI"
  // prompt is never part of any of this (review #804 round 2) — see the seed
  // ref's own comment above.
  const sideSrcFor = (m: string): string | null => {
    const t = sidebarModes.find((e) => e.mode === m);
    if (!t || t.path === null) return null;
    if (m === CHAT_MODE) return "";
    const borrowed = isBorrowedMode(m);
    const target = borrowed ? parentDir : fsPath;
    return (
      `/render?path=${encodeURIComponent(t.path)}` +
      `&_file=${encodeURIComponent(target)}${thumbFlags}`
    );
  };
  // The MCP dialog's document: the same URL shape `sideSrcFor` builds for a
  // borrowed companion, aimed at the PARENT folder (the manifest is the app's).
  // `null` while the parent's probe is out or when the folder is not an app,
  // which is what the kebab's row reads to disable itself.
  const mcpEntry = parentMcp.pending ? null : parentMcp.entry;
  const mcpSrc =
    mcpEntry && mcpEntry.path !== null
      ? `/render?path=${encodeURIComponent(mcpEntry.path)}` +
        `&_file=${encodeURIComponent(parentDir)}${thumbFlags}`
      : null;
  // The chat's REMOUNT key, for both the sidebar and the content pane. The
  // mode alone is the ordinary key — switching to a DIFFERENT companion and
  // back is exactly when a fresh chat is wanted. The one gap is a second "Fix
  // with AI" ask that arrives while claude is ALREADY active: the mode never
  // changes, so nothing would remount the chat to boot with the new text. The
  // host pulls in a committed effect, so the render that first sees a bumped
  // `claudeAskInstance` has nothing to hand down yet and a remount there would
  // boot an askless chat; `askDelivery.seq` changes exactly when there IS text
  // to boot with.
  const claudeMountKey = (m: string) =>
    m === CHAT_MODE ? `claude:${askDelivery ? askDelivery.seq : 0}` : m;

  // Held-frame swap. Switching mode used to destroy the iframe and mount the
  // next one bare (`key={mode}`), so the user watched a blank pane for as long
  // as the new document took to load. Now the OUTGOING frame stays mounted and
  // visible while the incoming one mounts at opacity 0 and fades in on its own
  // load event; the outgoing one is unmounted once the fade is over.
  //
  // `frames` is append-only in insertion order and is NEVER reordered: React
  // re-parents a moved child, and re-parenting an iframe reloads its document
  // (the same discipline Tabs.tsx keeps for its keep-alive frames). A→B→A
  // therefore keeps [A, B] rather than swapping to [B, A]. Stacking is done
  // with z-index (shell.css), not DOM order.
  const [frames, setFrames] = useState<string[]>(() => (isListing ? [] : [activeMode]));
  // Which frame is visible. Lags `mode` for the length of a swap; the initial
  // frame is shown immediately (it fades from --bg, not from white, so there is
  // nothing to hold back for).
  const [shown, setShown] = useState<string>(activeMode);
  // Modes whose frame has fired `load` at least once and is STILL mounted. A
  // frame the append-only list kept alive will never fire `load` again, so
  // switching back to it (A→B→A inside the swap window) has no event to complete
  // the swap with — without this the 4s fallback below was the only thing that
  // ever made it visible again, i.e. the user sat on mode B for four seconds
  // after asking for A. Entries are dropped when their frame is retired: a later
  // mount of the same mode is a NEW document that has to load again.
  const loadedFrames = useRef<Set<string>>(new Set());

  // THE AGENT'S `canvas_screenshot`, ANSWERED FROM THIS PANE (SPEC §53.8).
  // While the pane shows a canvas node through its node template, a chat
  // working on that node can be shown its output from here: this page says
  // it shows the node (the responder's heartbeat), and pictures its own
  // content frame when asked. Only the surface with the frame the sidebar
  // points at (`splitCapable`, the mark `annotateTargetFrame` reads), and
  // never under a snapshot (no node template is offered there).
  const shownIsNode =
    splitCapable && !isListing && contentModes.some((t) => t.mode === shown && isNodeEntry(t));
  const [nodeShown, setNodeShown] = useState<NodeOfFile | null>(null);
  useEffect(() => {
    if (!shownIsNode) {
      setNodeShown(null);
      return;
    }
    let cancelled = false;
    void nodeOfFile(fsPath).then((n) => {
      if (!cancelled) setNodeShown(n);
    });
    return () => {
      cancelled = true;
    };
  }, [shownIsNode, fsPath]);
  const nodeShot = useMemo(
    () => nodePageShot(annotateTargetFrame, nodeShown?.node ?? ""),
    [nodeShown?.node],
  );
  useCanvasPageShotResponder({
    env: nodeShown?.env ?? null,
    name: nodeShown?.name ?? "",
    node: nodeShown?.node,
    shot: nodeShot,
    frameUp: () => !!annotateTargetFrame() && loadedFrames.current.has(shown),
    error: null,
  });
  // `snapshotPending` in the mix too (code review finding [6], round 2):
  // without it, `srcFor` returns `null` for a pending resolve but this stayed
  // `false` — the frame still mounted with `src={null}`, React omits the
  // attribute, the iframe loads `about:blank`, fires `onLoad` as if it were
  // real content (recording itself in `loadedFrames`, completing the swap,
  // even calling `onRenderedTitle(null)` for a `_render` frame) — a blank
  // white pane on a reload of a `_snapshot` url instead of the loading
  // skeleton this same condition already shows for every other kind of
  // pending gate.
  const framePending = isListing || isPending(entry) || snapshotPending;
  useLayoutEffect(() => {
    // Layout effect: the incoming frame must be in the DOM before the paint
    // that starts its fade, or the transition has no `from` value to run from.
    if (framePending) {
      setFrames([]);
      setShown(activeMode);
      loadedFrames.current.clear(); // every frame unmounts with them
      return;
    }
    setFrames((f) => (f.includes(activeMode) ? f : [...f, activeMode]));
    // Already mounted AND already loaded: complete the swap now rather than
    // waiting for a load event that cannot come. The `.is-shown` flip still
    // cross-fades through the CSS transition, so this is the same swap, just
    // without the wait. Frames that are mounted but not yet loaded keep the
    // load/timeout path below.
    //
    // Nothing mounted at all (the gate-pending branch above just cleared the
    // list, or a verdict dropped the requested mode) is the same situation as
    // the initial mount: there is no outgoing content to hold, so the incoming
    // frame is shown straight away and fades up from --bg instead of waiting
    // out its load behind an empty pane.
    if (loadedFrames.current.has(activeMode) || frames.length === 0) setShown(activeMode);
    // `frames` is read only to spot the empty case; adding it to the deps would
    // re-run this on every append and re-show a frame mid-swap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeMode, framePending]);
  // A frame whose document never fires `load` must not strand the user on the
  // previous mode's content: past FRAME_SWAP_TIMEOUT_MS the swap completes
  // regardless of what the incoming frame did.
  useEffect(() => {
    if (shown === activeMode || framePending) return;
    const id = window.setTimeout(() => setShown(activeMode), FRAME_SWAP_TIMEOUT_MS);
    return () => window.clearTimeout(id);
  }, [shown, activeMode, framePending]);
  // Retire the frames the swap left behind, once the incoming one has faded in.
  useEffect(() => {
    if (frames.length <= 1 || shown !== activeMode) return;
    const id = window.setTimeout(() => {
      setFrames([activeMode]);
      // Their documents are gone with them, so they are no longer "loaded".
      for (const m of [...loadedFrames.current]) if (m !== activeMode) loadedFrames.current.delete(m);
    }, FRAME_FADE_MS);
    return () => window.clearTimeout(id);
  }, [frames, shown, activeMode]);

  // Embed hides the whole preview-header, hence the switcher (shell.css). A
  // directory whose mode list carries `_listing` alongside another mode (a
  // .zarr store, or a custom view + listing) surfaces a corner chip to toggle
  // between the listing and that other view (D81 — replaces the old
  // `?listing=1` "Browse contents"). The listing's counterpart is the default
  // mode, UNLESS the default IS the listing (`["_listing", "gallery"]`) — then
  // the first non-listing mode, so an embed whose default is the listing still
  // has a path to the secondary view. Shown only when a non-listing mode exists.
  //
  // There is no opt-out param. `?modechip=false` used to be one, for a single
  // caller: the chat template's left pane framed this embed for a folder with no
  // app entry, and a directory's counterpart mode is that chat (D237), so the
  // chip read "Chat" and sat in the top-right corner of the chat's own preview
  // column — one click from a second agent nested inside the first one's pane.
  // D239 removed that pane, so the param lost its only producer, and a branch no
  // caller can take is a branch nothing can test. If another template ever frames
  // an embed of its counterpart's own target, the opt-out comes back with that
  // caller.
  // (A workspace tab's Git is no counterpart: the bar's menu leaves it.)
  const otherEntry = contentModes.find((t) => t.mode !== "_listing" && t !== frameGit);
  const counterpart = defaultEntry.mode !== "_listing" ? defaultEntry.mode : otherEntry?.mode;
  const toggleListing =
    otherEntry && contentModes.some((t) => t.mode === "_listing")
      ? () => setMode(isListing ? (counterpart as string) : "_listing")
      : null;

  // Preview already knows its resolved templates, so Open With switches mode
  // IN PLACE (setMode does the editor-flush + `_mode` replaceState) rather than
  // re-navigating to the same path — no re-stat, no iframe teardown/rebuild
  // beyond the mode change the switcher would make anyway.
  //
  // It lists EVERY mode, sidebar companions included — "Open With → Claude" is a
  // request for the chat, and where the chat lives is this view's business, not
  // the menu's. On a splitting surface that request opens the sidebar instead of
  // replacing the content pane, which is the same answer the mode partition
  // gives everywhere else.
  //
  // MCP is the one companion with a third home: "Open With → MCP" opens the
  // dialog (McpDialog) the kebab's row opens, since the sidebar no longer lists
  // it. Only when there is a manifest to show; otherwise the request falls
  // through to the content pane as any unsplit surface would take it.
  //
  // IN A WORKSPACE FRAME (§56 WS-25) Claude lives in the window's right
  // panel: its row opens it there (a `_mode` here would do nothing). Git is
  // a content mode there (`frameGit`).
  const openMode = (m: string) => {
    if (IS_WS_FRAME && m === "claude") void openInWorkspace(viewUrlForFsPath(fsPath, "?_side=" + m));
    else if (m === "mcp" && mcpSrc) setMcpOpen(true);
    else if (sideOn && isSidebarMode(m)) setSide(m, m);
    else void setMode(m);
  };
  const loadOpenWith = () => Promise.resolve(buildOpenWithItems(offered, openMode));
  const fileMenuRef = useRef<(() => MenuEntry[]) | null>(null);
  const fileOps = usePreviewFileMenu(fsPath, stat, loadOpenWith, actionsInTopbar, fileMenuRef, remoteUrl);

  // THE APP ROWS (EntryActionsMenu's hook): App Doctor, Share, Open as project,
  // MCP config, gated on this file being its folder's entry page (the hook asks
  // /api/apps/entry), and Open in embed. Over a DIRECTORY previewed by this
  // view in one of its NON-LISTING modes `isEntry` is answered `false` up
  // front — the folder is not a page — so none of the app rows are asked for,
  // and nothing probes the parent for MCP.
  //
  // Open in embed opens this same page under the chrome-free embed prefix — no
  // sidebar, no crumb, no header — with the current query carried over and
  // `_mode` stamped explicitly even when the view is on its default (the URL
  // omits it then). In a NEW TAB: the view/embed prefix is read once at module
  // init (router.ts), so it is a new document either way, and the old
  // fullscreen button's `location.assign` left this tab with no way back but
  // EmbedStrip's "Open in explorer". The explorer stays put now; the embed's
  // strip still carries the query back for anyone who wants it.
  const appRows = useAppActionRows({
    fsPath,
    // A remote cache copy is nobody's entry page: no app rows, no probe.
    isEntry: stat.is_dir || remoteUrl ? false : undefined,
    snapshotSha,
    snapshotResolved,
    snapshotPending,
    snapshotError,
    onOpenEmbed: () => {
      // The existing query goes across BYTE FOR BYTE — no URLSearchParams
      // round trip, which would re-encode every value on the way. Only the
      // `_mode` stamp is appended, and only when the URL omits it (the
      // default mode; setMode deletes the param for clean URLs).
      const search = location.search;
      const stamped = new URLSearchParams(search).has("_mode")
        ? search
        : (search ? search + "&" : "?") + "_mode=" + encodeURIComponent(entry.mode);
      window.open(embedUrlForFsPath(fsPath, stamped), "_blank", "noopener");
    },
    // No MCP row on a surface that never probed the parent (a panel/tab
    // pane): the prop's own comment says why silence beats a wrong reason
    // there.
    mcp: splitCapable
      ? {
          available: mcpSrc !== null,
          pending: parentMcp.pending,
          reason: unavailableReason("mcp"),
        }
      : undefined,
    onOpenMcp: () => setMcpOpen(true),
    // G1 (FIXES-round-3.md): App Doctor's "Open in git" opens THIS file's own
    // sidebar on its Git tab, through the same writer the sidebar's own
    // switcher calls (`applySide`) — never a navigation to a separate page.
    // Only where this view actually splits (`splitCapable`): a panel/tab pane
    // has no sidebar of its own (see `applySide`'s definition above), so
    // there `onOpenGit` is left `undefined` and the row falls back to
    // navigating instead.
    // …and in a workspace tab, this view's own Git mode (§56 WS-25) — only
    // once the tab's Git entry is there and settled (a click while the probe
    // is out would do nothing, and one after a denial would leave a dead
    // `_mode=git`); until then the row navigates, as anywhere without one.
    onOpenGit: splitCapable
      ? () => applySide("git", "git")
      : IS_WS_FRAME && frameGit && !isPending(frameGit)
        ? () => void setMode("git")
        : undefined,
  });

  // THE FILE MENU — one list, two surfaces (the kebab, the crumb bar's
  // right-click through `fileMenuRef`). Built per open, never memoised: the
  // app rows track their probes. The groups and their order are bar-menus'
  // fileMenu; this only fills them. The file's own rows (Rename, Reveal, the
  // copies, the splits, Set Current View as Preview) join ONLY where this
  // preview owns the crumb bar over a FILE — the same `ownsBar` the bar menu
  // is published on. Elsewhere the kebab stays the app rows alone, as it was:
  // over a directory in a non-listing mode (Rename here would rename the
  // folder through the file's dialog) and over a file in a pane, whose header
  // right-click carries the full Finder menu (usePreviewFileMenu's buildMenu)
  // instead.
  const ownsFileBar = !!actionsInTopbar && !stat.is_dir;
  const buildFileMenu = (): MenuEntry[] => {
    if (remoteUrl) return remoteFileMenu(remoteUrl);
    if (!ownsFileBar) return fileMenu({ app: [...appRows.app, ...appRows.doctor], embed: appRows.embed });
    const own = fileOps.fileGroups();
    return fileMenu({
      app: [...appRows.app, ...own.setPreview, ...appRows.doctor],
      file: own.file,
      // Not `...appRows.terminal` too: `own.open` (fileGroups' own "open"
      // group, above) already carries an "Open in Terminal" row for this
      // file, so appending the app-rows one here would show it twice.
      open: [...own.open, ...own.splits],
      share: own.share,
      copy: own.copy,
      embed: appRows.embed,
    });
  };
  fileMenuRef.current = buildFileMenu;

  // A FOLDER IN A WORKSPACE TAB enters and leaves its Git view from the bar
  // (§56 WS-25): Listing and Git, the bar's one mode control there (no pane
  // with a menu of its own). Only once Git is there — a folder outside a
  // repository gets no menu, not one that comes and goes — or while it shows.
  const folderGitModes =
    IS_WS_FRAME && stat.is_dir && frameGit && (!isPending(frameGit) || activeMode === "git")
      ? contentModes.filter((t) => t.mode === "_listing" || t === frameGit)
      : [];
  // A FILE'S menu in a workspace tab holds a still-pending Git out the same
  // way when it is the only other entry: a file with one mode outside a
  // repository gets no control, not one that comes and goes with the probe.
  // With two or more modes the menu stands anyway and Git waits in it,
  // pending (CT-12); a deep link on `_mode=git` keeps its pending entry.
  const fileMenuModes =
    frameGit && isPending(frameGit) && activeMode !== "git" && contentModes.length === 2
      ? contentModes.filter((t) => t !== frameGit)
      : contentModes;

  const headerActions = (
    <>
      {/* No snapshot indicator sits here, deliberately: which commit the pane
          shows (and the way back to live) is stated in the git sidebar's own
          commit list — the dot, the `previewing` pill, and its banner's
          "Back to live". One surface owns the state it controls; the file
          explorer's OWN indicator, for browsing the app's subfolders, is
          Listing.tsx's banner instead. */}
      {/* The app-level actions — App Doctor, Share (public link or .fused file,
          SPEC §43 AF-4), Open as project, Open in embed, MCP config — are rows
          of the kebab AFTER the mode control (useAppActionRows → buildFileMenu,
          above). They stood here as bordered buttons of their own for a while;
          the argument for the menu is on EntryActionsMenu.tsx. */}
      {/* One mode control per view, and for an explorer FOLDER it is the
          preview pane's, not this one. The pane header carries a ModeMenu of
          its own beside the previewed row (ListingPreviewPane), so a folder
          browsed in the explorer had two switchers in view at once — one
          top-right, one a few hundred pixels below it — and telling which
          governed which half is not something a user should have to work out.
          The pane's is the one that stays: it sits with the thing it changes.
          Files keep this control (they have no pane). The app view had a third
          answer here — it kept this control, because under its own route the
          folder was the whole subject rather than a listing beside a preview —
          and that route is gone, so a folder is a folder wherever you reached
          it from.
          Getting back out of one of the non-listing modes is the BROWSER'S
          BACK button, and deliberately nothing else (owner call). A folder
          only ever enters those modes by navigating — a typed `?_mode=`, a
          bookmark, Open With — so the navigation that got the user there is
          the thing that undoes it, and it is already at the top of the window.
          This view carried a floating "Browse contents" chip for that state
          for one release; over a template that draws its own header row it sat
          on the content and read as a stray tooltip rather than as a way out.
          A control that has to be explained is worse than the standard one
          every user already has.
          ACCEPTED TRADEOFF, and this part IS the product decision: nothing
          switches a folder's own `_mode` from the explorer any more. The pane's
          menu writes `_side` — which of the PANE's three the pane is showing
          (Preview / Claude / Git, listing/pane-side.ts) — and the chip only ever
          offers the listing⇄counterpart pair. So a folder's other `_mode`
          views (`graph`, say) are entered by URL (a bookmark, the file menu's Open
          With) and left by the chip. The user chose that over two switchers in one
          view: for a folder, the pane IS the explorer, and its peers are opt-in
          tools rather than ways of looking at the listing.
          Two of those peers came BACK as pane modes rather than as `_mode` views,
          and that is the same call rather than a reversal: the pane's Claude and
          Git sit beside the listing instead of replacing it, so they are
          companions to browsing the folder — which is exactly the argument the
          file sidebar makes one level down.
          THE ONE EXCEPTION, IN A WORKSPACE TAB (§56 WS-25): there the listing
          has no pane at all (Listing.tsx `paneEnabled`) and Git is the tab's
          own mode, so a folder in a repository gets a bar control after all —
          `Listing | Git` (`folderGitModes`, below) — and it does switch the
          folder's `_mode` between those two. Still one mode control in view.
          Outside a workspace tab all of the above holds unchanged. */}
      {!stat.is_dir && (
        <ModeMenu
          /* Content modes only where the split is on: the companions
             (`claude`, `git`) are the SIDEBAR's list, and offering them
             here as well would be one control writing two different halves of
             the screen. See the partition above. */
          entries={fileMenuModes.map((t) => ({
            mode: t.mode,
            icon: templateModeIcon(t),
            pending: isPending(t),
          }))}
          active={entry.mode}
          /* Spinner from the click until the incoming frame has actually taken
             over — the flush wait AND the new document's load are both time the
             user is waiting on that button. */
          busy={switchingTo ?? (shown !== activeMode ? activeMode : null)}
          onSelect={setMode}
          /* Tabs mode: segments while the path leaves room (BarMenu.tsx),
             arranged per page. */
          tabs={IS_WS_FRAME}
          page={fsPath}
        />
      )}
      {/* Before the `⋮` in both of the folder's views — its listing's own
          `⋮` is portaled in after this one (Listing.tsx), the Git view's is
          the one below — so the bar reads box, control, `⋮` as a file's
          does, and a switch between the two moves nothing. */}
      {folderGitModes.length > 0 && (
        <ModeMenu
          entries={folderGitModes.map((t) => ({ mode: t.mode, icon: templateModeIcon(t), pending: isPending(t) }))}
          active={entry.mode}
          busy={switchingTo ?? (shown !== activeMode ? activeMode : null)}
          onSelect={setMode}
          tabs={IS_WS_FRAME}
          page={fsPath}
        />
      )}
      {/* THE KEBAB: the file menu (`buildFileMenu`, above) in a `⋮` — the
          SAME list a right-click on the crumb bar opens. One menu, two ways
          in. A file that qualifies for no row gets no `⋮` at all (OverflowMenu
          renders nothing on an empty list). The App Doctor's dot rides the
          trigger so it is seen without a click.

          In LISTING mode over a directory the listing owns the bar's kebab
          (Listing.tsx's buildFolderMenu, with its own Open in embed row), so
          this one stands down — two `⋮` in one bar was the bug. */}
      {!(stat.is_dir && isListing) && (
        <OverflowMenu items={buildFileMenu()} title="File actions" badge={remoteUrl ? undefined : appRows.badge} />
      )}
      {/* The sidebar's OPENER, LAST in the bar — the shared control (SideChrome),
          which is where the "one affordance, two places, chosen by state" split
          between this button and the column's own close button is written down,
          and why the two wear one panel glyph. It renders only while the column
          is SHUT; the tooltip names the companion it would reopen (the last one
          open on this file).

          Rightmost on purpose: it is the control for the right-hand column, so it
          sits on the window's right edge, where that column appears.

          Absent entirely when this file has no companion at all (no `claude`, no
          `git` in the parent, or a gate denied them): a control for
          nothing is worse than no control. */}
      {sideTargetEntry && !activeSide && !railHere && (
        <SideToggleButton what={modeTitle(sideTargetEntry.mode)} onClick={toggleSide} />
      )}
    </>
  );

  // A FOLDER'S GIT VIEW IN A TAB wears the path box its listing wears
  // (search-frame.ts `folderViewWearsBox`): the box claims the bar as a
  // file's does, aimed at the folder, so Listing and Git share one bar. The
  // listing brings its own box (Listing.tsx), so this stands down there.
  const folderBox = folderViewWearsBox({
    inFrame: IS_WS_FRAME,
    isDir: stat.is_dir,
    mode: entry.mode,
    ownsBar: !!actionsInTopbar,
    remote: !!remoteUrl,
  });

  return (
    <>
      {tabModeUrl}
      {folderBox && <FileSearchField active folder fsPath={fsPath} />}
      {actionsInTopbar ? (
        <TopbarActions>{headerActions}</TopbarActions>
      ) : (
        <Header
          fsPath={fsPath}
          stat={stat}
          onContextMenu={fileOps.onContextMenu}
        >
          {headerActions}
        </Header>
      )}
      <div className="preview-body">
        {isPending(entry) ? (
          /* URL-requested a gated mode whose verdict is still in flight: hold
             the body until it lands (the iframe must not render a template on
             a file its gate may deny). */
          <div className="preview-resolving">
            <span className="mode-icon-spinner" />
            Checking if this view applies…
          </div>
        ) : isListing ? (
          <Listing
            fsPath={fsPath}
            /* Same condition as the header's: `actionsInTopbar` IS "this view
               is the explorer's, and the crumb bar is its bar" — so this
               listing is the one that claims the bar's layout zone. */
            barChrome={actionsInTopbar}
          />
        ) : (
          <>
            {/* The content-pane counterpart to Listing.tsx's own
                ".listing-snapshot-banner": a previewed commit changes what
                every frame below renders, but nothing about a rendered app
                says so on its own — it looks completely live. Gated on
                `snapshotResolved`, not the raw `_snapshot` URL param, so the
                banner only appears once the sha is actually resolved AND
                that resolution's app folder actually encloses THIS file (the
                same guard `srcFor` below trusts) — never a flash of "as of
                commit" for a sha that turns out to belong to a different app,
                or for a still-pending resolve. See
                DECISIONS-app-snapshot-preview.md for why this reverses that
                doc's "invisible outside the listing" rule. */}
            {/* `.preview-body` is a flex ROW (it also hosts the mode iframe,
                see preview.css's own note above `.metadata-stack`), so the
                banner needs its own flex-COLUMN wrapper here too — without
                it the banner rendered as a squeezed vertical strip beside
                the frames instead of a bar above them. */}
            <div className="preview-content-stack">
            {/* Round 3, finding 8: a NON-404 resolve failure (a dropped
                connection, a 500) used to leave this pane on the pending
                skeleton forever — the sha stays on the URL, nothing
                re-tries on its own, and reload does not help since the
                same param fails the same way again. Gated on
                `snapshotError`, ahead of the ordinary "resolved" banner
                below (mutually exclusive: `usePreviewSnapshot` never sets
                both at once) — the same escape shape the app page's own
                `SnapshotError` gives Overview/Files/API, reused here as
                plain `ErrorBanner`/`Button` rather than that component
                itself: `shell/` sits ABOVE `apps/explorer` in this
                codebase's own import direction (shell imports apps/, never
                the reverse — see platform/lib/snapshot-param.ts's own
                comment on the platform/apps half of the same rule), and
                `SnapshotError`'s built-in "back to live" clears the URL
                directly with no sidebar hop — reusing it as-is would
                silently reintroduce finding 2. */}
            {snapshotError ? (
              <ErrorBanner
                onExplain={() =>
                  void explainWithAi(
                    explainErrorPrompt(
                      "Could not load this commit. This may be a temporary problem.",
                      `Viewing ${fsPath} as of a previewed commit.`,
                    ),
                    parentDir,
                  )
                }
              >
                <p className="m-0">
                  Could not load this commit. This may be a temporary problem.
                </p>
                <div className="flex gap-2 pt-2">
                  <Button size="xs" variant="outline" onClick={retrySnapshot}>
                    Retry
                  </Button>
                  <Button size="xs" variant="ghost" onClick={backToLive}>
                    Back to Live
                  </Button>
                </div>
              </ErrorBanner>
            ) : (
              snapshotResolved && (
                <div className="listing-snapshot-banner">
                  Showing this file as of commit{" "}
                  <span className="listing-snapshot-sha">
                    {shortSha(snapshotResolved.sha)}
                  </span>.
                  <button
                    type="button"
                    className="listing-snapshot-back"
                    onClick={backToLive}
                  >
                    Back to live
                  </button>
                </div>
              )
            )}
            {remoteContent?.banner(activeMode)}
            {/* One frame per mounted mode (see the held-frame swap above). Each
             key is its own mode, so a frame is created once and never
             re-created by a switch away and back within the swap window. */}
            <div className="preview-frames">
            {frames.map((m) => {
              // THE CONTENT PANE'S CHAT (`_mode=claude` as the main body): the
              // FULL split variant, `chatOnly` false, because the chat's own
              // left pane IS this target's preview and that is the whole point
              // of this route (00 §1b, site 6). No `data-fused-annotate-target`
              // on it either: the chat is not something notes point AT, and its
              // own pane marks itself (pane/AppPane.tsx).
              //
              // Kept inside the held-frame swap so a switch into and out of
              // claude crossfades like every other mode; `is-shown` is the one
              // thing that decides which of the mounted panes is on screen.
              if (m === CHAT_MODE) return (
                <ChatMount
                  onBreakout={breakoutOpener()}
                  // The content pane's chat remounts for a fresh ask on the same
                  // rule the sidebar's does: `initialAsk` is read once, at boot
                  // (ClaudeChat's `booted`), so a second ask arriving while this
                  // pane already shows claude needs a fresh mount to boot it.
                  key={claudeMountKey(m)}
                  mountClassName={"preview-frame" + (m === shown ? " is-shown" : "")}
                  file={fsPath}
                  paramsSource="url"
                  prChip
                  /* THE RECAP OPT-IN, and one of only two sites that take it:
                     this pane and the `?_side=claude` sidebar are the full chat
                     the reader opened. A thumbnail is neither — `IS_PREVIEW`
                     already says "display-only", and that is as true of a ~12s
                     model call for a fold nobody reads as it is of the keyboard
                     (ChatMount's `recap`). */
                  {...(IS_PREVIEW ? { preview: true, noFocus: true } : { recap: true })}
                  {...(NO_ANN_TOOLS
                    ? // `_noann=1`: a host framing this route where the chat's
                      // pane must stay out of reach (the canvas node pane) asks
                      // for no annotate seats and no view toggle. Read off this
                      // document's URL, the embed's own.
                      { noAnnTools: true }
                    : {})}
                  {...(CANVAS_SHOT ? { canvasShot: CANVAS_SHOT_FROM_PARENT } : {})}
                  {...(HIDE_PANE ? { onHidePane: hidePaneInParent } : {})}
                  {...(HIDE_PANE && FRAME_CANVAS ? { onSelectNode: selectNodeInParent } : {})}
                  // The head's place tags: this file's own page — or, in the
                  // canvas pane, the canvas the pane stands in, so the node's
                  // tag selects its node in the editor and the Canvas tag
                  // fits the canvas.
                  pageRoot={FRAME_CANVAS ? `canvas:${FRAME_CANVAS.env}:${FRAME_CANVAS.name}` : placeRoot({ kind: "file", file: fsPath })}
                  {...(nativeAsk && claudeAskRoute === "content"
                    ? { initialAsk: nativeAsk }
                    : {})}
                  onReady={() => {
                    // The swap's own completion signal, which for a frame was
                    // its `load`: the chat has painted, so it can take over from
                    // whatever is being held.
                    loadedFrames.current.add(m);
                    if (m === activeMode) setShown(m);
                  }}
                />
              );
              // An uncached bucket object in a mode that does not stream it
              // (D1492): the download card in this mode's pane, not a frame.
              const remotePane = remoteContent?.pane(m);
              if (remotePane) return (
                <NativePane
                  key={m}
                  className={"preview-frame" + (m === shown ? " is-shown" : "")}
                  onReady={() => {
                    loadedFrames.current.add(m);
                    if (m === activeMode) setShown(m);
                  }}
                >
                  {remotePane}
                </NativePane>
              );
              // THE ONE FRAME ELEMENT, for every mode but the chat. Written once
              // because of the capability marks on it — each is a contract
              // with EXACTLY ONE holder ("this frame is what notes point at" / "a
              // revision can be driven into this frame"), and
              // `tests/test_git_scope.py` counts the literal to keep it that way.
              // Sharing only the CONDITION in a const and writing the attribute in
              // both branches would still be two marks in the source; sharing the
              // element is what keeps it at one.
              const frame = (
                <iframe
                  key={m}
                  className={"preview-frame" + (m === shown ? " is-shown" : "")}
                  src={srcFor(m) as string}
                  /* The shell's ONE contribution to annotation, and deliberately
                     the whole of it: the claude sidebar finds the frame this
                     attribute marks (`annotateTargetFrame`) and treats it as the
                     document its notes point at. Nothing here knows what
                     annotation is: no mark, no annotate switch.

                     The contract is "exactly one, and it is the content the reader
                     is looking at". So it rides `shown` and not `activeMode`: the
                     swap above keeps BOTH frames mounted while the incoming
                     document loads, and only the shown one is on screen (the other
                     is transparent and un-clickable), so marking the active mode
                     mid-swap would aim the pins at a frame nobody can see. `shown`
                     catches up the moment that frame paints.

                     `splitCapable` is what keeps it to the single-file explorer
                     preview: a folder renders <Listing> and never reaches this
                     branch, and a panel/tab embed has no sidebar to answer the
                     mark. When no content pane shows at all — a listing, a pending
                     gate, the fallback card — no frame renders and the mark is
                     simply absent, which is exactly how the template is told
                     there is nothing to annotate. */
                  /* In a workspace TAB (`tabAnnotatable`) the same mark, for the
                     same contract, answers the window's panel chat instead
                     (SPEC §56 WS-55) — nothing inside a tab reads it: no chat
                     mounts in a tab (WS-25), `annotateTargetFrame` is read only
                     by the sidebar and the node-shot responder, both gated on
                     `splitCapable`, and the revision mark below keeps its own
                     condition. In a tab the mark also waits out a view
                     switch (`m === activeMode`): the chat names the page by
                     the tab's url, whose `_mode` is the NEW view from the
                     click on, while the held swap still shows the OLD view's
                     frame — a note made in that window took the new view's
                     identity with the old view's anchor (review, PR #2616).
                     The panel's tools stay drawn, disabled, until the new
                     frame is shown. */
                  data-fused-annotate-target={
                    (splitCapable || (tabAnnotatable && m !== "git" && m === activeMode)) && m === shown ? "" : undefined
                  }
                  /* The REVISION capability, and a second mark rather than a
                     second reading of the one above: they are stamped under the
                     same condition today and they do not mean the same thing —
                     one says "this frame is what notes point at", the other says
                     "a revision can be driven into this frame". A sidebar reading
                     the annotate mark to decide whether to offer a commit preview
                     would be inferring one capability from another, and the day
                     either condition moves it would silently be wrong.

                     Same contract shape as the annotate mark, for the same reason
                     and read the same way (the git template polls
                     `parent.document` for it): PRESENT ONLY WHERE THE CAPABILITY
                     REALLY EXISTS. `splitCapable` is what makes this the single-
                     file explorer preview — the one surface with both a content
                     pane and a git sidebar to select in — and `m === shown` keeps
                     it on the frame the reader is actually looking at, since the
                     held-frame swap can leave two mounted. A folder's listing
                     preview pane renders no frame at all and so stamps nothing,
                     which is exactly how the git template running in THAT pane
                     learns it has nothing to drive. */
                  data-fused-rev-target={
                    splitCapable && m === shown ? "" : undefined
                  }
                  onLoad={(e) => {
                    // Completes the swap: the incoming document has painted, so
                    // it can take over from the frame being held. Recorded so a
                    // switch BACK to this still-mounted frame can complete
                    // without a second load event (see loadedFrames).
                    loadedFrames.current.add(m);
                    if (m === activeMode) setShown(m);
                    onRenderFrameLoad(e, m);
                  }}
                />
              );
              return frame;
            })}
          </div>
            </div>
          </>
        )}
        {/* EMBED ONLY, by the CSS (see .preview-browse-chip): it is the embed's
            whole mode affordance, because the embed hides .preview-header and
            with it the switcher (PT-13/D65).

            It briefly had a second, explorer-side reveal — `is-exit`, for a
            folder showing a non-listing mode — on the grounds that PT-13b's
            missing top-bar switcher left that state with no way back to the
            listing. Removed by owner call: floating over the template's own
            content it read as a stray tooltip rather than as chrome (a
            full-width timeline view once wore it on its own header), and
            the way back out of a mode you navigated into is the browser's Back
            button, which costs the view nothing to provide.

            Not while the listing's preview pane is open: the chip pins to this
            element's top-right corner, and with the pane on, that corner is
            INSIDE the pane — the chip lands in the pane's header row, where it
            reads as pane chrome. It is not (it switches the FOLDER's mode, not
            the previewed file's), so a bare mode name like "Claude" sitting
            there is a mystery button.

            **That guard now bites in `_listing` mode ALWAYS**, because since D282
            a listing always has a pane — `listingPaneOpen` is exactly `isListing`.
            So the chip only ever renders over a NON-listing mode, and its label is
            unconditionally "Browse contents"; the `isListing` label branches
            ("Back", the counterpart's own name) were unreachable and are deleted
            rather than left as a suggestion that they can happen.

            **The direction that is now unreachable is listing → the other mode.**
            In an embed the whole `.preview-header` and its switcher are hidden, so
            this chip was the only control there: a `.zarr` folder embedded at any
            width can go map → listing and then has nothing to click back with. It
            is a dead end, not a degradation, and it is left standing on purpose —
            the fix is either a chip that does not sit under the pane's corner or a
            pane the embed does not get, and re-gating either on a WIDTH is what
            D282 removed. Recorded in D282 for the owner to rule on.

            **Under a FOREIGN host the chip navigates the TOP WINDOW instead**
            (D331). An embed framed by a non-explorer page (the canvases
            workspace's chat pane) is a component in someone else's layout: an
            in-place `_mode` swap there turns the host's chat column into a
            chrome-free listing — half a browsing surface where the host put a
            conversation — and walks straight into the dead end above. "Browse
            contents" under that host means "take me to the real explorer for
            this folder", so the whole page goes to the view-prefixed URL (a
            plain location.assign: the host is a different document, and Back
            returns to it). Inside the explorer's own surfaces (panel panes,
            tabs — IS_FOREIGN_EMBED is false there) the in-place switch stays:
            those panes own their layout and a top nav would blow it away. */}
        {toggleListing && !listingPaneOpen && (
          <button
            type="button"
            className="preview-browse-chip"
            onClick={
              IS_FOREIGN_EMBED
                ? () =>
                    window.top?.location.assign(
                      // `?_mode=_listing` pins the folder's contents listing —
                      // without it the directory opens on its default mode
                      // (the registry's first entry), not the listing the chip
                      // promises.
                      viewUrlForFsPath(fsPath, "?_mode=_listing"),
                    )
                : toggleListing
            }
          >
            Browse contents
          </button>
        )}
      </div>
      {/* The `_side` split's right-hand column, portaled UP to StatView's split
          container (usePreviewSideSlot). It is a sibling of the whole left column
          — crumb bar included — which is what makes the bar stop at the divider
          and the sidebar's header line up with it at the top of the window.
          The portal is also what keeps the CONTENT iframe alive across an
          open/close: nothing above `.preview-body` is restructured, so React never
          re-parents the frame, and re-parenting an iframe reloads its document
          (the same rule the held-frame swap keeps for reordering). */}
      {/* ONE PORTAL FOR THE SLOT'S THREE TENANTS, in this order — the column,
          the rail, the bare reopen edge: two portals into one container
          append in mount order, so a column opened while the rail stood
          (favourites on, the rail beside the open column) would land to the
          rail's RIGHT. One portal keeps the column first and the rail at the
          window's edge, and the rail in one slot either way (no remount). */}
      {sideSlot &&
        createPortal(
          <>
          {shownSide && (
          <PreviewSidebar
            phase={sidePane.phase}
            entries={sidebarMenu.map((t) => ({
              mode: t.mode,
              icon: templateModeIcon(t),
              pending: isSidePending(t),
              disabledReason: t.disabledReason,
            }))}
            active={shownSide}
            src={sideEntry && isSidePending(sideEntry) ? null : sideSrcFor(shownSide)}
            chat={
              /* THE SIDEBAR'S CHAT, `chat_only` because the chat's own left
                 pane would be this same file previewed twice in one window. The
                 key (`claudeMountKey`) is what makes a second "Fix with AI" ask
                 remount with it. A thumbnail must not take the keyboard (D348),
                 and the ask itself is PULLED here, in the host. */
              <ChatMount
                onBreakout={breakoutOpener()}
                key={claudeMountKey(CHAT_MODE)}
                file={fsPath}
                pageRoot={placeRoot({ kind: "file", file: fsPath })}
                chatOnly
                /* `chat_only` takes the chat's OWN pane away, not the pane:
                   the app is still on screen in the middle column, and that
                   frame is what the sidebar reads app state from and points its
                   notes at. Handing it over is the whole of the shell's side of
                   that contract (see `annotateTargetFrame`). Without it the
                   chat reported `has_pane:"0"`, pushed no `<live-app-state>`
                   block, and its sessions were recorded as FOLDER chats that
                   never appeared in this file's Recent list. */
                annotateTarget={annotateTargetFrame}
                paramsSource="url"
                prChip
                /* THE RECAP OPT-IN, and one of only two sites that take it:
                   this pane and the `?_side=claude` sidebar are the full chat
                   the reader opened. A thumbnail is neither — `IS_PREVIEW`
                   already says "display-only", and that is as true of a ~12s
                   model call for a fold nobody reads as it is of the keyboard
                   (ChatMount's `recap`). */
                {...(IS_PREVIEW ? { preview: true, noFocus: true } : { recap: true })}
                {...(nativeAsk && claudeAskRoute !== "content" ? { initialAsk: nativeAsk } : {})}
              />
            }
            onSelect={(m) => setSide(m, m ?? undefined)}
            onClose={() => setSide(null)}
          />
          )}
      {/* And when it is SHUT, THE CLAUDE RAIL takes the edge, into the same
          slot (shell/claude-rail — the canvas page's rail, the same on every
          page since 2026-11-01): the way back in (its panel button, which is
          the crumb bar's Show button moved to the column's own edge — exactly
          one opener on screen, SideChrome's rule), a + that opens the New
          task card on this file, and one ring per chat ON THIS FILE in the
          List's order — what the shut column's Claude tab was showing — then
          a hairline and the folder's other chats, faded (owner, 2026-11-16:
          the canvas rail's node sort, for an open file). Its
          inner seam is the reopen drag the invisible SideReopenEdge used to
          carry (startSideReopenPull). Only where Claude is a ready companion
          (`railHere`): a file whose column holds git alone keeps the button
          and the bare edge below, because there would be no chats on the
          other side of a rail.
          It stands past the OPEN column too, at the
          split's right edge (ClaudeRail `paneOpen`; owner, 2026-11-05) —
          open on CLAUDE only: a column showing git keeps the rail's glyph and
          seam, its way into the chat. */}
      {sideTargetEntry && railHere && (
          <ClaudeRail
            paneOpen={activeSide === "claude"}
            place={railPlace}
            newTask={{ target: fsPath, waiting: null, on: null }}
            git={{ path: fsPath, ...(railGitDoor ? { onOpenGit: railGitDoor } : {}) }}
            // The file's other modes as doors above Git (owner, 2026-11-20):
            // the mode menu's own list and order, the active entry and any
            // whose gate has not answered left out; a door's card draws the
            // file in that mode (an embed frame), its Open is the menu's
            // switch.
            {...(stat.is_dir
              ? {}
              : {
                  fileModes: {
                    path: fsPath,
                    rev: snapshotSha ?? "",
                    doors: contentModes
                      .filter((t) => t.mode !== entry.mode && !isPending(t))
                      .map((t) => ({ mode: t.mode, title: modeTitle(t.mode), icon: templateModeIcon(t) })),
                    src: (m: string) =>
                      embedSrc(
                        fsPath,
                        "?" +
                          new URLSearchParams({ _mode: m, ...(snapshotSha ? { _snapshot: snapshotSha } : {}) }).toString(),
                      ),
                    onOpen: (m: string) => void setMode(m),
                  },
                })}
            activeSessionId={new URLSearchParams(location.search).get("session_id")}
            onOpen={openClaudeSide}
            // A ring's door is its chat's own page with the session
            // (`taskHref`): for this file's chats that is this file's URL —
            // the sidebar opens on it like any `_side=claude` link; a faded
            // ring's (the folder's, another file's) navigates there.
            onOpenChat={(href) => navigateUrl(href)}
            // The + beside the open column: this file's chat with no
            // session, its Recent chats page (already there: nothing to load).
            onNewChat={() => {
              const home = paneHomeHref(location.href);
              if (home) navigateUrl(home);
            }}
            onPullStart={(e) =>
              startSideReopenPull(e, e.currentTarget.closest<HTMLElement>(".stat-split"), openClaudeSide, RAIL_W)
            }
          />
      )}
      {/* …and with no Claude companion, the seam the shut column left behind
          (SideReopenEdge): drag the split's right edge to pull the column
          back, the way it always was. */}
      {sideTargetEntry && !activeSide && !railHere && <SideReopenEdge onOpen={toggleSide} />}
          </>,
          sideSlot,
        )}
      {/* The MCP companion's dialog — the kebab's row and Open With → MCP both
          open it (McpDialog). `mcpSrc` is re-checked here rather than trusted
          from the click: the parent's verdict can change under an open dialog. */}
      {mcpOpen && mcpSrc && (
        <McpDialog src={mcpSrc} folderName={basename(parentDir)} onClose={() => setMcpOpen(false)} />
      )}
      {fileOps.overlays}
      {/* The App Doctor's dialog, off the file menu's row (useAppActionRows). */}
      {appRows.modal}
    </>
  );
}

// The "get me out of this" panel FallbackPreview shows when the reason
// nothing renders is a fixable Template Registry state — a disabling user
// override, or a corrupt user registry.json — rather than a genuinely
// unbound file type (nothing to fix from here, so nothing is shown). Both
// fixes are one click and stay entirely inside the app: no file to find, no
// JSON to hand-edit.
function RegistryFixNotice({ fsPath, isDir, onReload }: { fsPath: string; isDir: boolean; onReload?: () => void }) {
  const [entry, setEntry] = useState<RegistryEntryForPath | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setEntry(null);
    setActionError(null);
    getRegistryEntryForPath(fsPath, isDir).then(
      (r) => alive && setEntry(r),
      () => alive && setEntry({ key: null })
    );
    return () => {
      alive = false;
    };
  }, [fsPath, isDir]);

  if (entry === null) return null; // first paint is instant; this enriches in the background

  // The ONE registry state that truly empties a file's rendered template
  // list is an explicit null/[] override on the key that would otherwise
  // govern it — an unresolvable NAME alone self-heals, because
  // _templates_for falls back to the core list when a user value resolves to
  // nothing at all, so it never reaches this fallback card in the first
  // place. Narrowed into its own variable (rather than a boolean flag) so
  // every field below reads off the checked value, not back off `entry`.
  const resetTarget = entry.key !== null && entry.overridesCore && entry.disabled ? entry : null;
  const registryError = entry.registryError;
  const coreRegistryError = entry.coreRegistryError;
  if (!resetTarget && !registryError && !coreRegistryError) return null;

  // `isFixed` lets a no-op success (repair's `{repaired: false}` — the file
  // already parsed fine, nothing to do) skip the "Fixed" claim instead of
  // reloading and toasting over a state that never changed. Reset has no
  // such no-op shape given how resetTarget is gated above, so it takes the
  // default (every resolution counts as fixed).
  const run = <T,>(action: () => Promise<T>, isFixed: (result: T) => boolean = () => true) => {
    setBusy(true);
    setActionError(null);
    action().then(
      (result) => {
        setBusy(false);
        if (isFixed(result)) {
          notify({ title: "Fixed — reloading this file's preview…", tone: "info" });
          onReload?.();
        } else {
          // The action no-opped (repair found the file already parses fine —
          // maybe another tab beat this one to it, or fixed the binding this
          // exact file needs while doing so). The stale `entry` fetched
          // before this click still shows the "unreadable" banner and button,
          // so it must be refetched rather than left standing while only
          // actionError changes (Cursor Bugbot #585). A toast carries the
          // message rather than inline text: refetching may make the whole
          // notice disappear (nothing left to fix), which would otherwise
          // take the message down with it before anyone reads it.
          notify({ title: "Nothing to repair — the registry file already reads fine.", tone: "info" });
          getRegistryEntryForPath(fsPath, isDir).then(
            (r) => setEntry(r),
            () => setEntry({ key: null })
          );
          // Also re-stat: "already reads fine" can mean whoever got there
          // first restored the WORKING binding this file needs, not just an
          // empty {} — in which case the file itself renders again now, and
          // only a re-stat (not just refetching this notice's own entry)
          // surfaces that (Cursor Bugbot #585 follow-up). A harmless extra
          // re-stat otherwise.
          onReload?.();
        }
      },
      (err: Error) => {
        setBusy(false);
        setActionError(err.message || String(err));
      }
    );
  };

  return (
    <div className="metadata-card registry-fix-notice">
      {registryError && (
        <>
          <p>
            Your Template Registry file couldn't be read: <code>{registryError}</code>
          </p>
          <p className="registry-fix-hint">
            Any custom preview bindings in it are being ignored until this is fixed.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => run(repairTemplateRegistry, (r) => r.repaired)}
          >
            Repair Template Registry
          </button>
        </>
      )}
      {coreRegistryError && (
        // No button: this is fused-render's own PACKAGED registry, not
        // anything a request handler may rewrite — it's immutable data healed
        // only by ensure_core_templates' startup check, so the honest fix
        // really is "restart the app", not a click here.
        <p>
          Fused Render's built-in Template Registry couldn't be read: <code>{coreRegistryError}</code>. Restarting
          the app usually fixes this.
        </p>
      )}
      {resetTarget && (
        <>
          <p>
            Previews for <code>{resetTarget.key}</code> files are turned off in your Template Registry.
          </p>
          {resetTarget.coreTemplates && resetTarget.coreTemplates.length > 0 && (
            <p className="registry-fix-hint">
              Restoring the default will bring back: {resetTarget.coreTemplates.join(", ")}.
            </p>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => run(() => resetRegistryBinding(resetTarget.key))}
          >
            Restore default previews for {resetTarget.key}
          </button>
        </>
      )}
      {actionError && <p className="registry-fix-error">{actionError}</p>}
    </div>
  );
}

function FallbackPreview({
  fsPath,
  stat,
  actionsInTopbar,
  onReload,
  remoteUrl,
}: {
  fsPath: string;
  stat: StatResult;
  actionsInTopbar?: boolean;
  onReload?: () => void;
  remoteUrl?: string;
}) {
  // No renderable views back this file (that's why it's the fallback), so Open
  // With resolves to the empty "No views available" list without a re-stat.
  const loadOpenWith = () => Promise.resolve(buildOpenWithItems([], () => {}));
  const fileOps = usePreviewFileMenu(fsPath, stat, loadOpenWith, actionsInTopbar, undefined, remoteUrl);
  return (
    <>
      {!actionsInTopbar && <Header fsPath={fsPath} stat={stat} onContextMenu={fileOps.onContextMenu} />}
      <div className="preview-body">
        <div className="metadata-stack">
          <RegistryFixNotice fsPath={fsPath} isDir={stat.is_dir} onReload={onReload} />
          <div className="metadata-card">
            <dl>
              <dt>Name</dt>
              <dd>{stat.name}</dd>
              {/* A remote location names its address, not the cache copy. */}
              <dt>{remoteUrl ? "Address" : "Path"}</dt>
              <dd>{remoteUrl ?? fsPath}</dd>
              <dt>Size</dt>
              <dd>{formatSize(stat.size)}</dd>
              <dt>Modified</dt>
              <dd>{formatMtimeFull(stat.mtime)}</dd>
            </dl>
            <a href={rawUrl(fsPath)} download={stat.name}>
              Download
            </a>
          </div>
        </div>
      </div>
      {fileOps.overlays}
    </>
  );
}

interface PreviewProps {
  fsPath: string;
  stat: StatResult;
  // Reports the "_render" iframe's own authored <title>, so callers wanting a
  // better tab title than the filename can use it (App's StatView). Undefined
  // for every dispatch branch that isn't the "_render"-carrying TemplatePreview.
  onRenderedTitle?: (title: string | null) => void;
  // Explorer variant: no preview header bar; the mode switcher actions
  // portal into the breadcrumb bar's #topbar-mode-slot instead.
  actionsInTopbar?: boolean;
  // Bumps StatView's reloadKey to re-fetch /api/fs/stat in place (App.tsx).
  // FallbackPreview's RegistryFixNotice calls this after a fix succeeds, so a
  // file that starts rendering again (e.g. "_render" is back) does so without
  // a manual refresh. Undefined for callers that don't wire up StatView's
  // reload, where FallbackPreview simply omits the "reloading…" step.
  onReload?: () => void;
  // Set when `fsPath` is the local CACHE COPY of a remote (`s3://`) location
  // (apps/explorer/RemoteView.tsx). The viewer renders the cache file as usual
  // — templates only ever see local paths — while the location the reader is
  // at stays this address: the bar's merged search field stands down (it would
  // show the cache folder as the path), the sidebar/rail/companion modes are
  // off, and the file menus shrink to the address's own verbs
  // (remoteFileMenu). Undefined for every local view.
  remoteUrl?: string;
  // An UNCACHED remote object (RemoteView.tsx, D1492): `fsPath` and
  // `remoteUrl` are both its `s3://` address, `stat.templates` its modes, and
  // this says which of them show the download card instead of a frame.
  remoteContent?: RemoteContent;
}

export default function Preview({
  fsPath,
  stat,
  onRenderedTitle,
  actionsInTopbar,
  onReload,
  remoteUrl,
  remoteContent,
}: PreviewProps) {
  // Flush relay for a host framing THIS document (the canvas node pane, two
  // frames up from the editor): the host asks this window, and the ask goes
  // down to the shown content frame's own `__fusedFlushEdits` (the code
  // template's), the way the mode switch above flushes before a remount. No
  // editor up, or no buffer to flush: `{ok: true}`.
  useEffect(() => {
    const w = window as Window & { __fusedFlushEdits?: () => Promise<{ ok: boolean }> };
    w.__fusedFlushEdits = async () => {
      const frame = document.querySelector<HTMLIFrameElement>(".preview-body iframe.is-shown");
      const flush = frame?.contentWindow && (frame.contentWindow as any).__fusedFlushEdits;
      if (typeof flush !== "function") return { ok: true };
      return flush();
    };
    return () => {
      delete w.__fusedFlushEdits;
    };
  }, []);
  // The merged field, for a plain FILE — same condition as `usePreviewFileMenu`'s
  // own `ownsBar`, and as `Header`'s own `actionsInTopbar` check just below:
  // this IS the explorer's own file view, so its bar is the one the field
  // takes over. Hoisted above every branch below (the resolving spinner, the
  // dispatch to TemplatePreview, the FallbackPreview card) so it renders the
  // same way regardless of which of those a file lands in — the field is a
  // property of the FILE, not of how its body happens to render.
  const ownsBar = !!actionsInTopbar && !stat.is_dir;
  const fileSearchField = <FileSearchField active={ownsBar && !remoteUrl} fsPath={fsPath} />;
  // Defensive filter (SPEC PT-12): an entry with path===null whose mode isn't
  // a recognized sentinel (`_render`, `_listing`) is dropped. Filtering here
  // keeps the non-empty dispatch check honest (an all-unknown list falls back
  // instead of crashing TemplatePreview).
  // A remote location's cache copy (`remoteUrl`) is untrusted bucket content:
  // never offered as a running page (`_render`, which /render also refuses for
  // the cache) — an html/svg/js object opens in its source/code view instead.
  // Nor any companion (Claude, git): with no split they would come back as
  // content modes aimed at the cache folder, not the `s3://` object. A file
  // whose only views are companions falls back to FallbackPreview.
  const templates = stat.templates.filter(
    (t) =>
      (t.path !== null || KNOWN_SENTINEL_MODES.has(t.mode)) &&
      !(remoteUrl && (t.mode === "_render" || isSidebarMode(t.mode)))
  );
  // Deferred gates (CT-12): resolve condition.py verdicts in the background.
  // The first unconditional template renders immediately — only an
  // ALL-conditional list has nothing safe to show and waits here.
  const conditions = useConditions(fsPath, templates);
  const resolving = conditions === null;
  // Shared visibility policy (lib/mode-visibility): gated entries are pending
  // while resolving, stay when no verdict ever arrived, and drop on an
  // explicit denial — including when the URL asked for one, which then falls
  // back to the default (activeTemplate) or, if nothing survives, to
  // FallbackPreview below.
  const visible = visibleModes(templates, conditions);

  // A REGISTRY THAT WILL NOT PARSE, announced once — and only for the failure
  // that has nowhere else to appear (SPEC §42, TR-9).
  //
  // GATED ON THIS FILE ACTUALLY HAVING A VIEW, which is the whole scope. A file
  // with NO view falls through to FallbackPreview, where RegistryFixNotice
  // states the same error and offers a button that repairs it; announcing there
  // too would put two descriptions of one fault on one screen, this one saying
  // "your own bindings are not applying" about a file whose preview was gone
  // entirely. What is left is the PARTIAL failure — built-in registry still
  // matching, file previewing, only the user's own bindings quietly dropped —
  // which is the reported symptom and renders no card anywhere for an answer
  // to sit on.
  //
  // The lifecycle itself is `syncRegistryToast` rather than three branches
  // written out here: dismiss on recovery, supersede on a different error, stay
  // quiet otherwise. It is a state machine, and it belongs somewhere a test can
  // reach it.
  //
  // The action COPIES rather than navigates, because the error is longer than a
  // toast line and what a user does with it is paste it — into their own AI, or
  // into an issue. `troubleReport` is the same block every other trouble
  // surface hands over, so what is pasted from here reads identically to what
  // is pasted from the boot failure.
  const previews = !resolving && visible.length > 0;
  useEffect(() => {
    const error = stat.template_error || "";
    syncRegistryToast(error, previews, {
      // Fully retracted (popup + retained row), not just left to expire:
      // the registry claim is now FALSE, so nothing should remain saying it —
      // this is a correction, not a record (contrast the trail-tier
      // messages elsewhere in this file, which ARE meant to leave a trace).
      dismiss: (id: number) => {
        dismissPopup(id);
        dismissNotification(id);
      },
      push: () =>
        notify({
          title: `Your template registry could not be read, so your own view bindings are not applying: ${error}`,
          tone: "error",
          action: {
            label: "Copy details",
            onClick: () => {
              void copyToClipboard(
                troubleReport({
                  what: "reading the template registry that decides which view opens a file",
                  error,
                  page: location.pathname + location.search,
                })
              );
            },
          },
        }),
    });
  }, [stat.template_error, previews]);
  if (resolving && templates.length > 0 && templates.every((t) => t.conditional)) {
    return (
      <>
        {fileSearchField}
        {!actionsInTopbar && <Header fsPath={fsPath} stat={stat} />}
        <div className="preview-body">
          <div className="preview-resolving">
            <span className="mode-icon-spinner" />
            Checking which views apply…
          </div>
        </div>
      </>
    );
  }
  if (visible.length > 0)
    return (
      <>
        {fileSearchField}
        <TemplatePreview
          fsPath={fsPath}
          stat={stat}
          templates={visible}
          conditions={conditions}
          onRenderedTitle={onRenderedTitle}
          actionsInTopbar={actionsInTopbar}
          remoteUrl={remoteUrl}
          remoteContent={remoteContent}
        />
      </>
    );
  return (
    <>
      {fileSearchField}
      {remoteContent ? remoteContent.pane("") : (
        <FallbackPreview
          fsPath={fsPath}
          stat={stat}
          actionsInTopbar={actionsInTopbar}
          onReload={onReload}
          remoteUrl={remoteUrl}
        />
      )}
    </>
  );
}
