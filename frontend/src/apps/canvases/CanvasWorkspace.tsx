// Canvas workspace (/canvases/<env>/<name>): the embedded live workbench
// beside a sync status strip for the local clone.
//
// A canvas is (env, name): its clone is ~/Fused/canvas/<env>/<name>, and
// every call below, the workbench origin and the whoami handle are that
// env's — never the `workbench_env` default — so a prod canvas and an
// unstable canvas can be open and syncing side by side.
//
// The iframe loads the AUTHENTICATED workbench editor
// (<base>/workbench/<handle>/<name>?fused_embed_auth=1). The Auth0 cookie
// never reaches a cross-site iframe, so the workbench's embed-auth mode asks
// its parent (this page) for a Bearer token over postMessage:
//   iframe → { type: "fused-embed-auth-ready" }   (also -refresh on a 401)
//   parent → { type: "fused-embed-auth-token", accessToken, publicOrigin }
//            publicOrigin is the workbench's real origin, for the links it
//            builds (share URLs): under the custom env's loopback proxy its
//            own origin is 127.0.0.1:<port>.
// The token is the CLI's own `fused login` JWT (GET /api/canvases/token) and
// is posted with an EXACT targetOrigin — never "*" — so it cannot leak to a
// frame that navigated elsewhere.
//
// Node selection (the explorer's embed route framed in the right pane): the same
// listener carries three more messages once the workbench is told this host
// speaks v2 or later (`fused_embed_v=3` on the frame URL — the flag also hides the
// workbench's own code editor, so an OLD host keeps that editor and an old
// WORKBENCH simply never sends a selection):
//   iframe → { type: "fused-embed-selection", udfName, backendId, kind }
//            on every change and once after ready; a null name (pane click,
//            folder node, multi-select) returns this pane to the canvas chat
//            (owner call: the right pane follows the canvas)
//   parent → { type: "fused-embed-select", udfName }  (restore ?node= on
//            load; null from the sidebar's close button, so both sides agree)
//   parent → { type: "fused-embed-pushed", push_seq, changed }  after a push, for the
//            workbench's save chip ("Published"); it triggers no reload.
//   iframe → { type: "fused-embed-open-code", udfName, backendId? }  LEGACY:
//            a workbench on the body channel (`caps: ["body"]`) toggles its
//            OWN code pane from the node toolbar's code button and never
//            posts this. The right pane here is Claude's alone and has no
//            Code tab, so from an older workbench the message is a TOGGLE of
//            the pane on that node's chat — the nearest thing the host has,
//            rather than a dead button: with the pane up on that node it
//            shuts; otherwise the node is selected (fused-embed-select when
//            it is not the one shown; the pane opens once the selection
//            echoes, so another node's chat never shows in between) and the
//            pane opens. Accepted only from the workbench frame's own window.
//   iframe → { type: "fused-embed-delete", id, name }  the canvas menu's
//            "Delete canvas", after the frame's own two confirmations: the
//            host deletes (POST /api/canvases/delete — sync stopped, server
//            delete, clone removed) and leaves for the canvas list. The frame
//            writes nothing itself (embed-canvas-gates).
//   parent → { type: "fused-embed-delete-rejected", reason }  the host did
//            not delete (a name that is not this canvas's, or the delete
//            failed): the frame is still on the canvas and toasts it.
//   iframe → { type: "fused-embed-open-canvas", id, name }  a canvas the
//            frame just created on the server (a zip upload) for the host to
//            open: cloned, its sync started, and this window moved to it —
//            the frame never moves itself to a canvas this host did not
//            frame (its snapshots would land in THIS canvas's clone, and a
//            delete of it be refused as "not this window's"). Only sent to a
//            host whose token message said `caps: [..., "open"]`.
//   parent → { type: "fused-embed-open-rejected", reason }  the host could
//            not open it (clone or sync failed): the frame stays and toasts.
//   iframe → { type: "fused-embed-canvas-rename", id, name }  the canvas
//            title clicked in the workbench's top bar: the host opens its own
//            "Rename canvas" dialog (RenameCanvasDialog; POST
//            /api/canvases/rename renames the server canvas AND the clone)
//            and on success moves this window to the new name's route — the
//            frame reloads on the new src. The frame renames nothing itself:
//            a direct server rename would leave the host pushing the old name,
//            and the CLI's push CREATES a canvas it cannot find by name. Only
//            sent to a host whose token message said `caps: [..., "rename"]`;
//            accepted from the frame's own window, for the name it was framed
//            under only.
//   iframe → { type: "fused-embed-open-side" } | { type: "fused-embed-close-side" }
//            the workbench's right-edge chips (its own right pane never shows
//            embedded): open or shut the right pane here. Accepted only from
//            the workbench frame's own window.
//   parent → { type: "fused-embed-side-panel", open, code, width }  whether the
//            right pane is up, `code` (whether it is up on a Code tab — there
//            is none, so always false) and its width in px over the frame —
//            always 0: the pane shares the row with the frame, it never covers
//            it — on every change and on every frame load. A workbench on the
//            body channel draws its own pane and chips and ignores this; an
//            older one shows its expand chip while the pane is shut and its
//            collapse chip while it is up.
//   The workbench still accepts a `fused-embed-pan` { dx, dy } (made for
//   the overlay pane of #1867), but this page never sends it: the pane shares
//   the row, so every change of the pane's width (seam drag, rail pull, open,
//   shut) resizes the frame, and the workbench's own ResizeObserver keeps the
//   canvas's visible centre put. A pan on top of that moved the canvas twice.
// Keyed by UDF NAME, never a React Flow node id (those are regenerated every
// load): the node's source is `<clone>/<udfName>.py` (widgets: `.json`).
//
// Sync (embed v3, canvas_snapshot.py): the embedded workbench never saves to
// the server. On its autosave cadence it posts the body it would have saved,
// minus code, as
//   iframe → { type: "fused-embed-snapshot", gen, seq, body }
// (`body.rev`: the last delta rev the frame had applied when it serialized
// the body; a body older than a delta the server already cut is BOUNCED —
// answered `stale: true, rebuild: true, rev` with nothing written, and the
// frame re-sends once it has applied that delta — so a Claude edit still on
// its way to the frame is never undone by a stale picture of the canvas)
// which this page relays to POST /api/canvases/snapshot; the answer goes back
// as fused-embed-snapshot-applied / -rejected. A relay the page ABANDONS
// because a newer snapshot superseded it while the clone was busy (the newer
// one carries the full state) is answered
//   parent → { type: "fused-embed-snapshot-applied", gen, seq, push_seq, stale: true }
// so the embed's bridge settles that seq instead of holding it forever. One
// whose busy window ran out with nothing newer is -rejected: it is not on disk.
// So is a snapshot the server finds is not this canvas's (D1517,
// canvas_snapshot.foreign_snapshot: another canvas's name or node list):
// nothing is written, the frame re-hydrates and its hello gets disk's state.
// The two sync loops' state (sync-state.ts: the four legs, the host's own
// embed_to_disk leg merged in, the worst leg precomputed) goes to the frame
// on every change, ≤ 10/s, for the embed's save chip:
//   parent → { type: "fused-embed-sync-state", state }
// The clone watcher is then the ONE writer to the server, publishing the
// folder exactly as it publishes a Claude edit.
//
// Source texts (the body channel, SyncManager.apply_body): a workbench whose
// editors are live in the frame posts each file's text on its own, by
// compare-and-swap on content — never inside a snapshot:
//   iframe → { type: "fused-embed-body", seq, name, file, base_hash, text }
//   parent → { type: "fused-embed-body-applied", seq, name, hash }
//   parent → { type: "fused-embed-body-rejected", seq, name, code, reason,
//              disk_text?, disk_hash? }   code "stale": disk moved under the
//              frame's base (Claude wrote the file) — the frame rebases its
//              edits onto `disk_text` and posts again; "busy": the clone stayed
//              locked, post again later; "fenced": a hard pull just replaced
//              the clone, post again once its full state has landed; "gone":
//              the file was deleted or renamed on disk under the frame's base,
//              never recreated from its text — the delta that drops or renames
//              the node settles it; anything else: dropped, logged.
// Relayed on the SAME ordered chain as snapshots and rename hints: a body for
// a UDF's old file name must not overtake the rename that moves the file.
// The token message tells the frame this host speaks the channel
// (`caps: ["body"]`); without it the frame keeps its editors hidden and code
// disk-owned, as before.
//
// AI gateway (D1433, host-ai.ts): the frame's inline AI edit runs on THIS
// Mac's agents instead of the hosted workbench's cloud providers. The token
// message also says `caps: [..., "ai"]`, and the host then posts
//   parent → { type: "fused-embed-ai-models", models, default }
// — every ENABLED agent in the catalog (`useAgentBackends`) times its
// models, as rows `{id: "<backend>:<model>", backend, model, label,
// backendLabel, efforts}` — after every token message, on every hello and
// whenever the catalog changes (a Preferences switch). The frame shows only
// that list; an empty list disables its picker. A request is
//   iframe → { type: "fused-embed-ai", req, model, systemPrompt, prompt, effort? }
// which the host runs as POST /api/ai {provider, model, systemPrompt, prompt,
// effort, stream: true} (api.ts streamAiText) and answers with
//   parent → { type: "fused-embed-ai-chunk", req, text }   (0..n times)
//   parent → { type: "fused-embed-ai-done", req, ok, error?, usage?, warnings? }
// correlated by the frame's opaque `req`, as capture's is — never on the
// snapshot chain (no order to keep). Stop in the widget is
//   iframe → { type: "fused-embed-ai-abort", req }
//   Native tools (D1460): the request may carry `tools` (AI SDK
//   definitions); the relay then streams `turn` and `tool_call` frames,
//   which this host posts as
//   host → iframe { type: "fused-embed-ai-tool-call", req, id, name, input }
//   and the frame answers with
//   iframe → host { type: "fused-embed-ai-tool-result", req, id, content, isError }
//   which this host POSTs to /api/ai/turns/<turn>/results (api.ts
//   postAiToolResult), unblocking the CLI's bridge. One call at a time.
// → the host aborts the fetch → the relay cancels the turn (Claude) or
// kills the one-shot CLI (Copilot, Codex, Gemini, OpenCode). Every run is aborted
// when the frame reloads or this page unmounts. The frame never reaches
// /api/ai itself: the X-Fused header is a same-origin guard with no CORS.
// Accepted only from the workbench frame's own window, like the body.
//
// The other direction (canvas_snapshot.py, "the disk → embed leg"): this page
// never reloads the workbench iframe and never asks it to re-fetch. When the
// clone moves on disk (`disk_rev` on the sync events socket's `state`
// message — or the 2 s sync/state poll while the socket is down) it fetches
// GET /api/canvases/delta — diff(disk, what the server believes the frame
// holds) — and posts it as
//   parent → { type: "fused-embed-delta", rev, base_rev, full, ops, gen, seq }
//   iframe → { type: "fused-embed-delta-applied", rev, skipped? } | "-rejected"
// relaying the ack to POST /api/canvases/delta/ack. `gen`/`seq` say which of
// the frame's snapshots the server had applied when it cut the delta; the
// frame skips ops on nodes its own later, unacked snapshots touched (the
// user's change wins) and names them in `skipped`. The frame patches its
// nodes in place: camera, selection, results and the right pane's session
// all survive. A frame that just hydrated says
//   iframe → { type: "fused-embed-hello" }
// and gets a full state (`full=1`). The frame's own edits never come back
// this way: after a snapshot lands the server re-reads disk as what the
// frame holds, so the diff is empty.
//
// The node under a point (D1574): a note made on the annotation overlay over
// this frame asks which node its spot fell on, x/y in the frame's CSS px —
//   parent → { type: "fused-embed-node-at", req, x, y }
//   iframe → { type: "fused-embed-node-at-done", req, node }   node is
//            { name, kind, folder? } (kind "udf" for a UDF node) or null
// — only of a workbench whose hello said `nodeAt: true`, re-read on every
// hello. The annotating chat asks this page, same origin
// (`fused-canvas-node-at` → `-done`, apps/claude ann/node-at.ts).
//
// Focus. The canvas gates pan/zoom on its window being focused (a background
// browser window must not half-react), and a framed document's own
// `hasFocus()` is false until something INSIDE the frame takes focus — so the
// canvas was dead until clicked, and dead again after every click into the
// chat. Two layers fix that:
//   host → { type: "fused-embed-host-focus", focused }  on this window's
//     focus/blur/visibility changes and in reply to -auth-ready and -hello;
//     the canvas counts the host window's focus as its own.
//   The host also hands the frame real focus when the pointer ENTERS the
//     canvas pane (keyboard follows the hover: Space-pan, Delete, Cmd+Z),
//     unless the user is typing somewhere — a wandering mouse must not pull
//     keystrokes out of the chat onto canvas hotkeys. The chat never takes
//     focus on hover: a text surface is clicked into. Nor while the Claude
//     rail's pinned card is up (ClaudeRail `onCardPinned`): a press into the
//     frame is what closes that card, and the page can only hear it as the
//     frame TAKING the focus — so a hover must not hand it over first.
//   IN A WORKSPACE TAB (SPEC §56 WS-47, canvas-tab-focus.ts) the chat, the
//     rail and the rest of the window's chrome are the HOST window's, one
//     level up, so both layers ask there: "focused" is the host window
//     focused AND this tab the shown one (re-sent when the host shows or
//     hides the tab, `fused:tab-visibility` — a hidden tab says `false` at
//     once), and "typing" / "a pinned card is up" are the host document's
//     active element and the host rail's word (`railCardPinned`).
//
// The node pane's chat (owner, 2026-10-19: "when I switch from one node to
// another, each time I get the new claude session screen"). Selecting a node
// frames the explorer's embed route on its file, and that chat files its
// `session_id` on the FRAME's URL; the frame goes with the node, so the next
// node, and this node again, booted on a fresh chat. `nodeSessions` below
// remembers, per canvas and node, the session the frame was last on —
// mirrored off the frame's own URL (same origin) as it changes — and the next
// frame on that node boots on it. In memory only: a reload starts over.
import { isBackendOff, useAgentBackends } from "@platform/lib/agent-backends";
import { getSideHidden, setSideHidden } from "@platform/lib/side-hidden";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import { addCurrentApp } from "@platform/lib/api";
import { CURRENT_APPS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { ChatMount, ShotViewer, type CanvasShot, type CanvasShotAnswer, type CanvasShotBy, type CanvasShotWhat, type Viewable } from "@apps/claude";
import { statPath } from "@platform/lib/api";
import { WS_SELECT_NODE_EVENT, holdTabClose, openInWorkspace, useWorkspacePlace, workspaceHost } from "@platform/lib/workspace-bridge";
import { TAB_VISIBILITY_EVENT, isTabHidden, pauseWhileHidden, type HiddenGated } from "@platform/lib/pause-while-hidden";
import { chatUrl } from "@platform/lib/queue";
import { IS_WS_FRAME, WS_ROLE, NAV_EVENT, confirmLeave, embedUrlForFsPath, navigateUrl, spaLinkProps, viewUrlForFsPath } from "@platform/lib/router";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { fixOf, type FixId } from "@platform/lib/fixes";
import { FixButton } from "@platform/ui/FixButton";
import { CanvasGhost } from "./CanvasGhost";
import { ghostFile, ghostSrc } from "./canvas-ghost";
import {
  CanvasOwnedError,
  ackDelta,
  applyRename,
  applySnapshot,
  catalogPath,
  canvasWorkspacePath,
  cloneCanvas,
  fixWithClaude,
  deleteCanvas,
  getDelta,
  getAccessToken,
  getCanvasesStatus,
  getSyncState,
  getWhoami,
  applyBody,
  postAiToolResult,
  streamAiText,
  type AiToolDefinition,
  type AiStreamError,
  checkRemote,
  publishCanvas,
  pullCanvas,
  startSync,
  takeoverSync,
  unreachableOwnerFromError,
  forceQuitOwner,
  newFrameId,
  syncEventsUrl,
  type WorkbenchEnv,
  canvasNameFromPath,
  CANVAS_FOCUS_PARAM,
  type CanvasFocus,
  canvasPagePath,
} from "./api";
import { findHostAiModel, hostAiModels } from "./host-ai";
import { SyncDrawer } from "./SyncDrawer";
import { notify } from "@platform/lib/notifications";
import { fileDeletedRemovals, keptEditNotice, namedNotice, noticeOpensIn, removalNotice, type Removal } from "./sync-notices";
import { activeElementIsEditable, canvasHostFocused } from "./canvas-tab-focus";
import { RenameCanvasDialog } from "./RenameCanvasDialog";
import { SyncFramePoster, SyncStrip } from "./SyncStrip";
import { ClaudeRail, paneHomeHref, railInset } from "@shell/claude-rail/ClaudeRail";
import { CHAT_PARAMS, placeRoot } from "@shell/claude-rail/claude-rail-lib";
import { cloneEntryOfUrl, paneLandingHop } from "./canvas-pane-door";
import { railPullAt } from "./rail-pull";
import {
  healWanted,
  mergeLogEvents,
  noWatcher,
  type EmbedFailure,
  type HealMark,
  type MergedSyncState,
  type RelayEntry,
  type SyncLogEvent,
  type SyncOwner,
  type SyncState,
} from "./sync-state";
import { CANVAS_SHOT_SCRIM_HINT, canvasShotScrimLabel, type CanvasShotPhase } from "./canvas-shot-scrim";
import { SHOT_UDF_CROP_MIN_WIDTH, fitShotBlob, nativeCanvasShot, type ShotRect } from "./canvas-shot-native";
import { BACKGROUND_TAB_SENTENCE, useCanvasPageShotResponder } from "./canvas-page-shot-responder";
import { agentNativeAllowedHere, nativeShotRefusal, screenRecordingNeeded, slowRoadAllowedHere } from "./canvas-shot-permission";
import type { ScreenshotSource } from "@platform/lib/screen-permission";
import { watchTopOrigin } from "@apps/claude/shots";
import { answerNodeAtAsks, type CanvasNodeAt } from "@apps/claude/ann/node-at";
import { createEmbedNodeAt, type EmbedNodeAt } from "./canvas-node-at";
import { captureSources } from "@platform/lib/capture-audio";
import { bundleName } from "@platform/lib/flavor";
import { breakoutOpener } from "@platform/lib/breakouts";

// How long a canvas screenshot waits for the frame's answer. html-to-image
// over a big graph takes seconds; a frame without the handler never answers,
// and the chat's camera must come back.
const THUMBNAIL_TIMEOUT_MS = 45_000;
/** Rides a stale still (D1472) to the agent, beside the picture. */
const STALE_SHOT_NOTE =
  "the canvas window was hidden or minimized when this was taken, so it shows what the window last drew and may be older than the files; say so if it matters";
// How long a screenshot request waits for the workbench frame's first hello
// before giving up: a page still framing the workbench (a fresh open, a
// slow `fused whoami`) answers within this on an ordinary day.
const FRAME_UP_WAIT_MS = 40_000;
// How long the fast road waits for the workbench to say WHERE the graph and
// the node are (`fused-embed-capture` `what: "rects"`, canvas-shot-native.ts):
// a measurement, answered in a frame or two (1–300 ms measured). Only asked
// of a workbench whose hello SAYS it knows the question (`capture` includes
// "rects", `rectsSilentRef`): an older build takes any `what` it does not
// know for a node capture and starts drawing. A late answer is simply
// dropped — the whole frame is the picture meanwhile.
const RECTS_WAIT_MS = 800;

/** Resolves after the next frame has been painted: two animation frames —
 *  the first runs before the pending commit's paint, the second after. A
 *  document that gets no frames (a background tab, a driven browser) would
 *  hold the capture for ever, so a short timer settles it instead; the
 *  native road's own gate then decides what a hidden page deserves. */
const NEXT_PAINT_MAX_MS = 150;
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, NEXT_PAINT_MAX_MS);
    if (typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      }),
    );
  });
}

// Fallback cadence for GET sync/state while the events socket is down.
const SYNC_POLL_MS = 2000;

// Events socket reconnect backoff: doubles from MIN to MAX.
const WS_RETRY_MIN_MS = 1000;
const WS_RETRY_MAX_MS = 15_000;

// While another process owns the clone (sync/start 409 `owned`), sync/start
// is retried this often so the page recovers when that process quits.
const OWNED_RETRY_MS = 5000;

// Re-arming a dropped watcher (a state that says none runs here) at most
// this often.
const HEAL_MIN_INTERVAL_MS = 5000;

// A snapshot that met a busy clone (409 `busy`: a force pull or a pause holds
// the clone; `no_watcher`: the watcher is being re-armed) is retried this far
// apart, for up to this long. Past the window, with nothing newer queued, it
// is rejected to the embed (see `abandon` in relaySnapshot): not on disk.
const SNAPSHOT_BUSY_WINDOW_MS = 120_000;
const SNAPSHOT_BUSY_RETRY_MS = 750;
// A body post that meets a locked clone retries this long before the frame
// is told `busy` and keeps the text pending on its side (it retries too).
const BODY_BUSY_WINDOW_MS = 10_000;

// A delta the server HELD (the clone mid-write: a row whose file is not there
// yet) or could not cut (409 busy) is asked for again this far apart, for up
// to this long; past that the next disk move or hello asks afresh.
const DELTA_RETRY_MS = 1_000;
const DELTA_RETRY_WINDOW_MS = 30_000;

// A just-added node's file reaches disk with the next autosave snapshot
// (debounce + relay, normally ~1–2 s). The node pane waits for it this often,
// for at most this long.
const NODE_FILE_PROBE_MS = 400;
const NODE_FILE_WAIT_MS = 20_000;
/** After the wait: the probe goes on at this pace until the file lands. */
const NODE_FILE_PROBE_SLOW_MS = 5_000;

// A fallback state poll that keeps failing is treated, after this many
// consecutive misses, as a dropped watcher: sync/start is asked again.
const FAILED_POLLS_BEFORE_RELEASE = 3;

// A focus-triggered server check at most this often: a window that is
// clicked in and out of repeatedly must not become a probe per click.
const FOCUS_CHECK_MIN_MS = 3000;

// THE RIGHT PANE'S FLOOR, and the canvas's: the explorer sidebar's own
// (apps/explorer/lib/side-width MIN_W / CONTENT_MIN_W — restated, not
// imported: apps do not import each other, check-boundaries). The same chat
// sits in both columns, and under 380px its header and composer clip.
const PANE_MIN_W = 380;
const CANVAS_MIN_W = 320;
/** The Claude rail's width (claude-rail.css `.claude-rail`): what the pane leaves
 *  at the edge while shut, and where a pull to reopen it is measured from. */
const RAIL_W = 48;

/** The workspace host's window when this page is one of its frames (D1514:
 *  same origin, one level up); null on a page of its own. */
function hostWindow(): Window | null {
  if (!IS_WS_FRAME) return null;
  try {
    return window.parent !== window ? window.parent : null;
  } catch {
    return null;
  }
}

/** This window's focus as the canvas should count it (canvas-tab-focus.ts):
 *  in a workspace tab, the host window's — and only while this tab is shown. */
function hostFocused(): boolean {
  const own = { visible: document.visibilityState === "visible", focused: document.hasFocus() };
  const host = hostWindow();
  if (!host) return canvasHostFocused(own, null);
  try {
    return canvasHostFocused(own, {
      hidden: isTabHidden(),
      host: { visible: host.document.visibilityState === "visible", focused: host.document.hasFocus() },
    });
  } catch {
    return canvasHostFocused(own, null);
  }
}

/** Where "is the user typing?" is asked (`activeElementIsEditable`): the
 *  host's document in a workspace tab — the chat's composer is there. */
function typingDocument(): Document {
  try {
    return hostWindow()?.document ?? document;
  } catch {
    return document;
  }
}

/** The canvas a notice raised now should name: this one while the page is a
 *  background tab (sync-notices `namedNotice`), none while it is on screen. */
function noticeCanvas(name: string): { name: string; page: string } | null {
  return isTabHidden() ? { name, page: window.location.pathname } : null;
}

/** A notice's "Open", pressed whenever the reader gets to it: this page's
 *  own hop — unless the page is by then a background tab, which never moves
 *  unseen (sync-notices `noticeOpensIn`): the host opens it in its own tab. */
function openFromNotice(url: string): void {
  const host = workspaceHost();
  if (noticeOpensIn(isTabHidden(), !!host) === "host") host?.openPage(url, { newTab: true });
  else void navigateUrl(url);
}

/** Is a rail card up that a press into the frame closes? The page's own rail
 *  says so through `onCardPinned`; in a workspace tab the rail is the host's. */
function hostRailCardPinned(): boolean {
  try {
    return workspaceHost()?.railCardPinned?.() ?? false;
  } catch {
    return false;
  }
}


/** The selected node, as the workbench names it. `file` is the node's
 *  source file IN THE CLONE, basename only (`<name>.py`, or a widget's
 *  `.json` / `.md` / `.html`), as the workbench's selection message states
 *  it — the authority on which file a node is. */
interface NodeSel {
  udfName: string;
  kind: "udf" | "widget";
  file: string;
}

/** The node's source under the clone. */
function nodeFile(dir: string, node: NodeSel): string {
  return `${dir.replace(/\/+$/, "")}/${node.file}`;
}

/** Whether the right pane (canvas chat or node pane) is up. Shut rides this
 *  page's URL as `side=off` — the explorer's own word for a shut companion
 *  column (`_side=off`, apps/explorer/lib/preview-side.ts) — so a reload keeps
 *  it. A SILENT URL asks the one flag every Claude column shares
 *  (platform/lib/side-hidden: the explorer's sidebar, the app page's pane;
 *  owner, 2026-11-03: "the collapsed and opened state of it should persist
 *  across views") — shut there, shut here; else open, the default. */
const SIDE_OFF = "off";

/** How long after a place tag's ask the workbench's selection echo leaves
 *  the pane's chat alone (`keepPaneUntilRef`): the echo lands within a
 *  frame or two; a second is room for a loaded Mac. */
const KEEP_PANE_MS = 1000;
/** How long after a hello an echo naming a node the page did not ask for
 *  reads as an older workbench's boot pick (header `helloAtRef`). */
const HELLO_SETTLE_MS = 1500;

/** THE VIEW ASK ON THE URL (`focus=`, api `CanvasFocus`; the place tags),
 *  taken off the address as it is read: it is spent once, on arrival —
 *  `node` selects the URL's node in the workbench (which zooms to it),
 *  `canvas` deselects everything and fits the canvas. Without it a URL
 *  naming a node (a task's door, a ring's press, a reload) only shows the
 *  node's CHAT in the pane: the workbench is not told to select, nothing
 *  zooms (owner, 2026-11-06: "decouple the node selection and zoom-in from
 *  task opening — for that we have the tag"). */
function takeFocusFromUrl(): CanvasFocus | null {
  const url = new URL(window.location.href);
  const focus = url.searchParams.get(CANVAS_FOCUS_PARAM);
  if (focus !== "node" && focus !== "canvas" && focus !== "view") return null;
  url.searchParams.delete(CANVAS_FOCUS_PARAM);
  window.history.replaceState(window.history.state, "", url);
  return focus;
}

function sideOpenFromUrl(): boolean {
  const q = new URLSearchParams(window.location.search);
  if (q.get("side") === SIDE_OFF) return false;
  // A URL NAMING A CONVERSATION ASKS TO SEE IT (owner, 2026-11-06: a card's
  // Open "should expand the sidebar and show me the chat; if the sidebar is
  // expanded it should open the chat, whatever chat it is in"): the rail's
  // doors — a card's Open, a ring's press with no room for a card — and the
  // Tasks page's rows all hop to this page with the chat's `session_id` (or
  // a queued entry's `queued`) on the URL and no `side`, and the pane must
  // open on it whatever the shared flag remembers. The flag is for a URL
  // that says nothing at all. (A node's URL opened the pane already — the
  // nav reader below; the canvas chat's never did.)
  // …but a place TAG's hop (`focus=`, the place tags) is a view move: the
  // pane stays as it was — open if open, shut if shut (owner, 2026-11-06:
  // "clicking on the tag should navigate to that view; it should not open
  // the sidebar. The Open button opens the view and the sidebar").
  if (q.has(CANVAS_FOCUS_PARAM)) return !getSideHidden();
  if (q.has("session_id") || q.has("queued")) return true;
  return !getSideHidden();
}

/**
 * THE EXPLORER, HEADLESS, on the node's file (owner, 2026-10-17: "use embed —
 * that's the true headless thing"): the explorer's own embed route framed in
 * the right pane, chrome-free (no crumb bar, no sidebar column), with its
 * content mode set to the chat or the code. Same origin, so the chat inside
 * keeps its own file pane and files its sessions per FILE exactly as the
 * explorer does (the app-state block names the file); its `session_id` lives
 * on the frame's URL, not this page's.
 */
// The last `fused whoami` handle per env (localStorage): see the whoami
// step in the boot effect. A bare string, no JSON — nothing to parse wrong.
const HANDLE_KEY = "canvases:handle:";
function rememberedHandle(env: string): string | null {
  try {
    const v = localStorage.getItem(HANDLE_KEY + env);
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}
function forgetHandle(env: string): void {
  try {
    localStorage.removeItem(HANDLE_KEY + env);
  } catch {
    // nothing to forget
  }
}
function rememberHandle(env: string, handle: string): void {
  try {
    localStorage.setItem(HANDLE_KEY + env, handle);
  } catch {
    // private mode / quota: the next open just asks whoami again.
  }
}

function nodeEmbedSrc(file: string, sessionId: string | null, canvas: { env: WorkbenchEnv; name: string }): string {
  // `_noann=1` on the chat: its Screenshot / Annotate seats and view toggle
  // would open the chat's own preview of the file, which the workbench's own
  // code pane does here (owner, 2026-10-17). It also pins the chat to its narrow CHAT
  // view at every width (useNarrowView `chatViewOnly`): the chat's own file
  // pane stays mounted — it is what files the session under the file — but
  // never on screen, so a wide node pane is the chat alone, not code + chat. `session_id` when a Recent row on the
  // canvas chat hopped here: the frame's chat resumes that conversation.
  return embedUrlForFsPath(
    file,
    // `_canvasshot=1`: the chat's Screenshot seat asks THIS page (its
    // parent) for a picture of the canvas — see the `fused-canvas-shot`
    // handler below.
    // `_hidepane=1`: the chat draws this pane's close at its top row's left
    // end and asks for it with `fused-canvas-hide-pane` (handler below).
    // `_canvas=<env>:<name>`: which canvas frames this node — the chat
    // head's place tag selects in place only on its own canvas (apps/claude
    // ui/PlaceTag; Preview `selectNodeInParent` names it back).
    "?_mode=claude&_side=off&_noann=1&_canvasshot=1&_hidepane=1&_canvas=" +
      encodeURIComponent(canvas.env + ":" + canvas.name) +
      (sessionId ? "&session_id=" + encodeURIComponent(sessionId) : ""),
  );
}

/**
 * THE SESSION EACH NODE'S CHAT WAS LAST ON, per canvas: `<env>\0<canvas>\0
 * <file>` → `session_id` (env included: a prod and an unstable canvas may
 * share a name, and their nodes are different files). Module-level so it
 * outlives this component, which App.tsx keys on (env, name) (a hop to
 * another canvas and back must not forget).
 * The chat inside the node pane runs on the frame's URL (`paramsSource` "url"
 * in the explorer's embed), so the frame's `location.search` IS the chat's
 * state: `session_id` present = that conversation, absent = the chat's home
 * (New chat was pressed, or nothing has been sent). The entry mirrors that —
 * set or deleted — rather than accumulating, so coming back after New chat
 * lands on the fresh chat the user asked for, not the old session.
 */
const nodeSessions = new Map<string, string>();

function nodeSessionKey(env: WorkbenchEnv, canvas: string, file: string): string {
  return env + "\0" + canvas + "\0" + file;
}

/** Mirror the node frame's current `session_id` into `nodeSessions`. The
 *  chat's URL store coalesces history writes (≤1 per 400 ms) but announces
 *  every write as `fused:urlchange`, and the flush itself goes through the
 *  shell's wrapped `replaceState`, which announces again — so listening on
 *  the frame window and reading its location converges on what landed,
 *  including the `pagehide` flush as the frame navigates away. */
function recordNodeSession(win: Window, key: string, pathname: string): void {
  let search: string;
  try {
    // Only while the frame is still on the node's own document: the embed
    // shell routes client-side, and a chat that had navigated the frame
    // elsewhere would file that page's session under this node.
    if (win.location.pathname !== pathname) return;
    search = win.location.search;
  } catch {
    return;
  }
  const sid = new URLSearchParams(search).get("session_id");
  if (sid) nodeSessions.set(key, sid);
  else nodeSessions.delete(key);
}

/** The clone file a chat hop names, when it is one of this canvas's nodes.
 *  A Recent row on the canvas chat that is a FILE chat navigates to the
 *  explorer's view of that file (`paneChatUrl`: `/explorer/view/<path>?_side=
 *  claude&session_id=…`); here that file is a node, so the hop becomes
 *  "select the node, open that chat". Null for anything else — a folder chat,
 *  a file outside the clone, a nested path — which navigates as it always did. */
function nodeHopFromUrl(url: string, dir: string): { node: NodeSel; sessionId: string | null } | null {
  const entry = cloneEntryOfUrl(url, dir);
  if (!entry || entry.file === null) return null;
  return { node: nodeSelOf(entry.file), sessionId: entry.params.get("session_id") };
}

/** The node a clone file stands for: its stem is the UDF name. */
function nodeSelOf(file: string): NodeSel {
  const dot = file.lastIndexOf(".");
  return { udfName: dot > 0 ? file.slice(0, dot) : file, kind: file.endsWith(".py") ? "udf" : "widget", file };
}

/** The node restored from this page's own URL (`?node=` + `node_file=`), or
 *  null. An older URL with `node=` alone is read as a UDF (`<name>.py`). */
function nodeFromUrl(): NodeSel | null {
  const q = new URLSearchParams(window.location.search);
  const name = q.get("node");
  if (!name) return null;
  const file = q.get("node_file") || `${name}.py`;
  return { udfName: name, kind: file.endsWith(".py") ? "udf" : "widget", file };
}

/** The chat this page's URL names for its node — `?node=…&session_id=…`, a
 *  reload or the Tasks page's door on a canvas task (`canvasPagePath`) —
 *  remembered under the node so the pane boots on it. The node frame's src
 *  reads `nodeSessions` alone (`nodeBootSrc`), and that map is empty on a
 *  fresh mount: without this the URL would select the node and land its
 *  pane on the chat's home, not the conversation the link named. Must run
 *  BEFORE the first render that computes the src, hence the state
 *  initializer below rather than an effect. Answers whether a session was
 *  named, for the nav listener that reboots the pane on one. */
function seedNodeSessionFromUrl(env: WorkbenchEnv, canvas: string, node: NodeSel): string | null {
  const sid = new URLSearchParams(window.location.search).get("session_id");
  if (!sid) return null;
  nodeSessions.set(nodeSessionKey(env, canvas, node.file), sid);
  return sid;
}

export default function CanvasWorkspace({
  env,
  name,
}: {
  env: WorkbenchEnv;
  name: string;
}) {
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  // The workbench's own origin, for links a person opens: `baseUrl` is the
  // embed proxy's loopback origin while that runs, which changes port on
  // every restart and is gone once it stops.
  const [workbenchBase, setWorkbenchBase] = useState<string | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [dir, setDir] = useState<string | null>(null);
  // The canvas ghost (canvas-ghost.ts): the canvas.toml view over the
  // workbench frame while that loads. `ghostView` is the view's page and
  // `ghostDir` the clone folder, both from status (the first answer the page
  // gets, well before the frame's address is known); `frameUp` mirrors
  // `frameUpRef` as state, since it decides what is drawn; `ghostLoad` counts
  // the frame's loads, so a reload gets a ghost of the file as it is then.
  const [ghostView, setGhostView] = useState<string | null>(null);
  const [ghostDir, setGhostDir] = useState<string | null>(null);
  const [frameUp, setFrameUp] = useState(false);
  const [ghostLoad, setGhostLoad] = useState(0);
  // The claude template's path, from the clone dir's own stat — the same
  // resolution the explorer's sidebar uses, so a user override (§16) wins here
  // too. Needed because the chat is framed DIRECTLY via /render (below), not
  // through /explorer/embed.
  const [chatTpl, setChatTpl] = useState<string | null>(null);
  // The selected node (null = the canvas chat). Seeded from `?node=` so a
  // reload keeps the node; written back below.
  const [node, setNode] = useState<NodeSel | null>(() => {
    const seeded = nodeFromUrl();
    if (seeded) seedNodeSessionFromUrl(env, name, seeded);
    return seeded;
  });
  // The right pane shown or hidden: the close at the chat's top row's left
  // end (`onHidePane`, both chats), the rail's doors (ClaudeRail), a legacy
  // workbench's edge chips, or `side=off` on the URL. Hiding it leaves the selection alone: the canvas goes on
  // selecting, and the pane opens on whatever node is selected by then.
  const [sideOpen, setSideOpen] = useState<boolean>(() => sideOpenFromUrl());
  // IN A WORKSPACE FRAME (D1514) this page draws no pane and no rail: Claude
  // lives in the window's right panel (specified by later clauses), and the
  // canvas takes the whole width. `sideOpen` itself is left as it is; only
  // what is drawn reads this — and a tab writes neither the URL's `side` nor
  // the shared flag from it (the effect below; WS-47).
  const paneShown = sideOpen && !IS_WS_FRAME;
  // Bumped when the node pane must REBOOT on a session for the node already
  // shown (a Recent row's hop onto the selected node, below): the frame's src
  // is otherwise frozen per node and tab (`nodeBootSrc`).
  const [nodeBootSeq, setNodeBootSeq] = useState(0);
  // Bumped to REMOUNT the node frame on its landing (the New task card's
  // Open, `openChatFromRail`): a frame already home has picked its draft, and
  // its src is the same string, so only a fresh mount reads the card's.
  const [nodeHomeSeq, setNodeHomeSeq] = useState(0);
  // Bumped when the node frame's chat moves (`onNodeFrameLoad`'s mirror), so
  // what reads `nodeSessions` at render (the rail's `activeSessionId`) sees it.
  const [, setNodeSessionSeq] = useState(0);
  // The server's sync state (sync/state, or the events socket's `state`):
  // disk_to_embed / disk_to_server / server_to_disk, disk_rev, watcher_epoch.
  const [sync, setSync] = useState<SyncState | null>(null);
  // Another process is this clone's one writer (sync/start 409 `owned`):
  // the page shows who and loads nothing that would write.
  const [owned, setOwned] = useState<SyncOwner | null>(null);
  // The "Take over here" button under the owned notice: in flight, and the
  // owner's refusal (its message) until the next attempt or a release.
  const [takingOver, setTakingOver] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  // The takeover came back `owner_unreachable` with a pid the server vouches
  // for as a Fused process of ours (a restart's leftover): the "Force quit"
  // button's target. Null until then, and after any release or success.
  const [forceQuitPid, setForceQuitPid] = useState<number | null>(null);
  const [forceQuitting, setForceQuitting] = useState(false);
  // sync/start failed for another reason (the server still coming up, a
  // transient 5xx): shown, and retried like an owned clone.
  const [startError, setStartError] = useState<string | null>(null);
  // The embed_to_disk leg, the page's own: every snapshot / rename the frame
  // posted that has not yet been acked, rejected or abandoned.
  const [relayQueue, setRelayQueue] = useState<RelayEntry[]>([]);
  const relayIdRef = useRef(0);
  // Why the last relay did not land — refused, or busy-window expiry with
  // nothing newer behind it (cleared by the next one applied). See
  // EmbedFailure: a relay superseded by a newer one is NOT a failure.
  const [relayFailure, setRelayFailure] = useState<EmbedFailure | null>(null);
  // Mirrors sync/state's `fix_active`; set at once by a Fix click.
  const [fixActive, setFixActive] = useState(false);
  // Events socket up (else the page is polling sync/state).
  const [live, setLive] = useState(false);
  // The sync log drawer and its buffer (newest first).
  const [drawerOpen, setDrawerOpen] = useState(false);
  // The drawer is gated on (sync || owned). A drawer opened under `owned`
  // whose ownership then clears before the first sync state would otherwise
  // stay armed and pop open by itself when that state lands.
  useEffect(() => {
    if (!sync && !owned) setDrawerOpen(false);
  }, [sync, owned]);
  const [logEvents, setLogEvents] = useState<SyncLogEvent[]>([]);
  const wsLogAtRef = useRef(0);
  // Bumped to make SyncFramePoster re-post the state (frame (re)loaded).
  const [repostSeq, setRepostSeq] = useState(0);
  // Splitter position: workbench pane width as a fraction of the row.
  const [leftFrac, setLeftFrac] = useState(0.55);
  const leftFracRef = useRef(leftFrac);
  useLayoutEffect(() => {
    leftFracRef.current = leftFrac;
  }, [leftFrac]);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The fix the banner's error named (platform/lib/fixes), keyed by its text:
  // only the token read sets one (409 "not signed in" → `fused-login`), and
  // any other setError replaces the text, so the button cannot outlive it.
  const [errorFix, setErrorFix] = useState<{ text: string; fix: FixId | null } | null>(null);
  // The frame's canvas title asked for a rename (`fused-embed-canvas-rename`).
  const [renameOpen, setRenameOpen] = useState(false);
  // A "Fix with Claude" run in flight: the editor iframe attaches to it via
  // its ?run= param, so the user watches the fix happen in the chat they
  // already have. Kept after the push recovers — the session may still be
  // finishing its final message.
  const [fixRunId, setFixRunId] = useState<string | null>(null);
  // `canvasChatSeq` as it stood when that fix was started — the chat mount the
  // run was handed to. -1 before any fix.
  const [fixChatSeq, setFixChatSeq] = useState(-1);
  // Bumped when a hop lands on the CANVAS chat with a `session_id` other
  // than the one it mounted on — another root task of the same canvas from
  // the Tasks page, or Back to the bare canvas from one (none) — the chat
  // reads `session_id` at boot only, so it is remounted. `canvasChatSidRef`
  // is what the mounted chat was keyed on; the chat moving on by itself
  // (replaceState, no event here) can leave it behind, which costs at most
  // one needless remount onto the session the URL names.
  const [canvasChatSeq, setCanvasChatSeq] = useState(0);
  // Read by `onFix` after its await, where the render's own copy may be stale.
  const canvasChatSeqRef = useRef(canvasChatSeq);
  canvasChatSeqRef.current = canvasChatSeq;
  const canvasChatSidRef = useRef<string | null>(
    new URLSearchParams(window.location.search).get("session_id"),
  );
  const [fixBusy, setFixBusy] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);
  // The fix the spawn refusal named (Claude missing / signed out) — set with
  // `fixError`, so it never outlives its message.
  const [fixErrorFix, setFixErrorFix] = useState<FixId | null>(null);
  // The failed-push detail panel under the strip: shut by default (the strip
  // already says why in one line and wears an "N errors" pill; the pill folds
  // it open and shut).
  const [pushDetailOpen, setPushDetailOpen] = useState(false);
  // "Server changes · Pull": the hosted workbench's chip, for this tab. The
  // watcher holds its push while the server_to_disk leg is stale; this button
  // is the user's pull. The result reaches the embed as a delta like any other
  // disk change.
  const [pullBusy, setPullBusy] = useState(false);
  // A PICTURE FROM THE WORKBENCH, on request from a chat's Screenshot seat
  // (the in-page canvas chat, or the node pane's framed one, `_canvasshot=1`).
  // The frame is cross-origin, so nothing here can photograph it; the frame
  // captures with its own tools — the graph as the viewport shows it, or one
  // node's output — uploads nothing, and answers `fused-embed-capture-done`
  // with the Blob, which goes on to the chat as a pane attachment. One request
  // at a time, matched to its answer by `req`; a frame that never answers (an
  // older workbench build without the handler) is released by the timer.
  type ShotAnswer = CanvasShotAnswer;
  const shotPendingRef = useRef<{ req: number; resolve: (a: ShotAnswer) => void } | null>(null);
  const shotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleShot = useCallback((answer: ShotAnswer) => {
    if (shotTimerRef.current) clearTimeout(shotTimerRef.current);
    shotTimerRef.current = null;
    const pending = shotPendingRef.current;
    shotPendingRef.current = null;
    pending?.resolve(answer);
  }, []);
  // Whether the workbench frame has hydrated (its first hello). A request that
  // arrives before that — the agent's tool fires the moment its turn starts,
  // often before the page has framed the workbench — waits for it rather than
  // failing with "not loaded yet" at a moment that fixes itself in seconds.
  const frameUpRef = useRef(false);
  // The URL's view ask (`takeFocusFromUrl`), read at mount and spent on the
  // frame's hello; a hop's ask while the frame is up is spent at once
  // (the nav listener).
  // Read ONCE (a state initializer runs at mount alone; a ref's argument
  // would run every render and drop a hop's ask off the URL — reviewer).
  const [bootFocus] = useState<CanvasFocus | null>(() => takeFocusFromUrl());
  const bootFocusRef = useRef<CanvasFocus | null>(bootFocus);
  // WHAT THE WORKBENCH HOLDS SELECTED, as its echoes last said (the
  // `fused-embed-selection` listener): the pane's node is NOT the same
  // thing any more (2026-11-06) — a task's door shows a node's chat while
  // the canvas stands as it was. The echo moves the pane only on a CHANGE
  // of selection (the embed re-posts its selection after every delta it
  // applies, and a repeat must not put a door-opened chat away); a hello
  // puts this back, not the pane's node.
  const wbSelRef = useRef<{ udfName: string; file: string } | null>(null);
  // A place tag's ask is a VIEW move: the chat on screen stays (owner,
  // 2026-11-06: the tags "navigate to that view"). The selection echo it
  // provokes leaves the pane alone while this stands (a short window: the
  // echo may come once, more than once, or — the same node — not at all).
  const keepPaneRef = useRef<{ udfName: string | null; until: number } | null>(null);
  // A Canvas tag's fit pressed before the frame is up: spent on its hello.
  const pendingFitRef = useRef(false);
  // The chat a node tag was pressed from (`selectFromTag`): seeded under the
  // node when its selection echo lands, so its pane shows that chat.
  const tagSessionRef = useRef<{ udfName: string; sessionId: string } | null>(null);
  // When the frame last said hello: for HELLO_SETTLE_MS after it, an echo
  // naming a node the page did not ask for is an older workbench's own
  // boot pick (udf_1 on hydration), not the reader's — it is noted and not
  // followed, so a chat opened from a task is not lost to it (reviewer).
  const helloAtRef = useRef(0);
  const helloAskedRef = useRef<string | null>(null);
  // …and the workbench's selection as STATE too, for the favourites-off
  // where-chip: "already selected" is the canvas's selection, not the
  // pane's node (reviewer; claude-rail-lib `chipDoor` `current`).
  const [wbSelFile, setWbSelFile] = useState<string | null>(null);
  const frameUpWaitersRef = useRef<Array<() => void>>([]);
  const awaitFrameUp = useCallback((timeoutMs: number): Promise<boolean> => {
    if (frameUpRef.current && frameRef.current?.contentWindow && baseOriginRef.current) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        frameUpWaitersRef.current = frameUpWaitersRef.current.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      frameUpWaitersRef.current.push(wake);
    });
  }, []);
  // One request at a time, claimed BEFORE the frame wait: two asks landing
  // during that wait would otherwise both pass the check, and the second's
  // `shotPendingRef` would bury the first, whose promise then never settled.
  const shotBusyRef = useRef(false);
  // THE FAST ROAD'S QUESTION (canvas-shot-native.ts): where, in the frame's
  // CSS px, the flow graph is and — when a node is named — that node's
  // output. Answered by a workbench that knows the question; null after
  // RECTS_WAIT_MS otherwise. Its own pending slot, with a req the shot's
  // `Date.now()` can never equal.
  type EmbedRects = { canvas: ShotRect | null; udf: ShotRect | null; udfReason?: string };
  const rectsPendingRef = useRef<{ req: number; resolve: (r: EmbedRects | null) => void } | null>(null);
  // Whether this frame's workbench knows the question. True until a hello
  // lists "rects" among its `capture` abilities: the deployed build before
  // that treats an unknown `what` as a node capture (html-to-image of the
  // selected node), so asking it would start the slow draw the fast road
  // exists to avoid. Re-read on every hello (a reload, a newer build).
  const rectsSilentRef = useRef(true);
  const requestEmbedRects = useCallback((udfName: string | null): Promise<EmbedRects | null> => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return Promise.resolve(null);
    if (rectsSilentRef.current) return Promise.resolve(null);
    const win = frame.contentWindow;
    return new Promise<EmbedRects | null>((resolve) => {
      const req = -Date.now();
      const timer = setTimeout(() => {
        if (rectsPendingRef.current?.req === req) {
          rectsPendingRef.current = null;
          resolve(null);
        }
      }, RECTS_WAIT_MS);
      rectsPendingRef.current = {
        req,
        resolve: (r) => {
          clearTimeout(timer);
          rectsPendingRef.current = null;
          resolve(r);
        },
      };
      win.postMessage({ type: "fused-embed-capture", req, what: "rects", udfName }, origin);
    });
  }, []);
  // THE NODE UNDER A POINT (SPEC §56 WS-55, D1574), for a note made on the
  // annotation overlay over this frame: x, y in the frame's own CSS px. Only
  // asked of a workbench whose hello says `nodeAt: true` (an older build never
  // answers), never from a hidden tab, null after NODE_AT_WAIT_MS
  // (canvas-node-at.ts). Several may be out at once, each matched by `req`.
  const nodeAtRef = useRef<EmbedNodeAt | null>(null);
  if (!nodeAtRef.current) nodeAtRef.current = createEmbedNodeAt();
  const requestNodeAt = useCallback((x: number, y: number): Promise<CanvasNodeAt | null> => {
    const frame = frameRef.current;
    const win = frameUpRef.current ? (frame?.contentWindow ?? null) : null;
    return nodeAtRef.current!.ask(win, baseOriginRef.current, x, y, isTabHidden());
  }, []);
  // …and the annotating chat's ask for it, same origin, answered to the
  // window that asked (the workspace host's panel chat, `ann/node-at`).
  useEffect(() => answerNodeAtAsks(window, requestNodeAt), [requestNodeAt]);
  // WHAT THE SCRIM SAYS, for as long as a request is out (canvas-shot-scrim.ts):
  // set before the frame wait, cleared with the answer — the timer's, the
  // frame's or the page's own on unmount — so the workbench is never left
  // under a wash with nothing behind it.
  const [shotPhase, setShotPhase] = useState<CanvasShotPhase | null>(null);
  // WHETHER THE OS SAYS SCREEN RECORDING IS NOT GRANTED, for the sentence a
  // Mac gets when the native still cannot (canvas-shot-permission.ts
  // `nativeShotRefusal`). Read from `GET /api/capture` once per page: the
  // grant applies on relaunch, so the answer cannot change under this
  // document.
  const sourcesRef = useRef<Promise<ScreenshotSource | null> | null>(null);
  const screenshotSource = useCallback((): Promise<ScreenshotSource | null> => {
    if (!sourcesRef.current) {
      sourcesRef.current = captureSources()
        .then((src) => src.screenshot ?? null)
        .catch(() => null);
    }
    return sourcesRef.current;
  }, []);
  const screenRecordingMissing = useCallback(
    (): Promise<boolean> => screenshotSource().then((src) => screenRecordingNeeded(src)),
    [screenshotSource],
  );
  // Where this window's viewport sits on the screen, learned from clicks
  // (`shots/native-capture` `watchTopOrigin`): the chat registers the same
  // watcher on ITS window, which is a frame of ours when a node is shown —
  // the still is taken from this document, so this document learns it too.
  useEffect(() => watchTopOrigin(window), []);
  const requestCanvasShot = useCallback(async (what: CanvasShotWhat, udf?: string, by: CanvasShotBy = "user"): Promise<ShotAnswer> => {
    // A BACKGROUND TAB (SPEC §56 WS-47) has no pixels of its own: its frame
    // is `display: none` and the window shows another tab — which is what
    // every road below would photograph, or wait 45 s on. Its own sentence.
    if (isTabHidden()) return { ok: false, error: BACKGROUND_TAB_SENTENCE };
    if (shotBusyRef.current || shotPendingRef.current) {
      return { ok: false, error: "a canvas screenshot is already being taken" };
    }
    shotBusyRef.current = true;
    const udfName = udf || (what === "udf" ? nodeRef.current?.udfName ?? null : null);
    // The crop the native road used, kept for the stale still below.
    let staleCrop: ShotRect | null = null;
    let staleWhole = false;
    let staleTried = false;
    // The agent's native roads wait for the Screen Recording grant (D1472).
    let native = true;
    // A still of the window as it last drew, for a HIDDEN page (D1472), said
    // to be possibly stale.
    const staleStill = async (): Promise<ShotAnswer | null> => {
      staleTried = true;
      if (!staleCrop) return null;
      const blob = await nativeCanvasShot(frameRef.current, by, {
        crop: staleCrop,
        stale: true,
        ...(what === "udf" ? { minWidth: SHOT_UDF_CROP_MIN_WIDTH } : {}),
      });
      return blob ? { ok: true, blob, note: STALE_SHOT_NOTE, framing: staleWhole ? "whole-frame" : what === "udf" ? "node" : "graph" } : null;
    };
    try {
      // THE FRAME FIRST. A request that lands before the workbench's first
      // hello (the agent's tool fires as its turn starts) waits for it under
      // the scrim rather than failing at a moment that fixes itself.
      if (!frameUpRef.current) {
        setShotPhase({ what, by, udf: udfName, waitingForFrame: true });
        const up = await awaitFrameUp(FRAME_UP_WAIT_MS);
        setShotPhase(null);
        if (!up) {
          // Never "reload the page": the agent relays this sentence, and
          // the page keeps itself current (D1472).
          return { ok: false, error: "the workbench is still loading in this canvas page — try again in a few seconds" };
        }
        // The scrim is still in the DOM until React commits and the browser
        // paints; the native road's gate (`frameCovered`) would find it over
        // the frame and photograph nothing. Wait for that paint.
        await nextPaint();
      }
      // THE NATIVE ROAD, always first (canvas-shot-native.ts): the frame's
      // live pixels off the screen, ~100 ms, nothing mutated, so no scrim
      // either — the still would photograph it. Cropped to the box the
      // workbench names; without an answer (a workbench build that does not
      // know the question) the WHOLE frame — graph plus the workbench's own
      // side panes — in a third of a second beats the exact picture in
      // twenty under a scrim (owner, 2026-10-28: "if you don't find the
      // rect, just take the screenshot").
      const rects = await requestEmbedRects(what === "udf" ? udfName : null);
      const frameEl = frameRef.current;
      const whole: ShotRect | null = frameEl
        ? { x: 0, y: 0, w: frameEl.clientWidth, h: frameEl.clientHeight }
        : null;
      const crop: ShotRect | null = rects ? (what === "canvas" ? rects.canvas : rects.udf) : whole;
      staleCrop = crop;
      staleWhole = crop === whole;
      // The workbench said this node has nothing to photograph (not run,
      // still loading): that sentence is the answer, on every platform.
      if (what === "udf" && rects && !rects.udf && rects.udfReason) {
        return { ok: false, error: rects.udfReason, refusal: true };
      }
      if (by === "agent") native = agentNativeAllowedHere((await screenshotSource())?.granted);
      if (crop && native) {
        const blob = await nativeCanvasShot(frameRef.current, by, {
          crop,
          ...(what === "udf" ? { minWidth: SHOT_UDF_CROP_MIN_WIDTH } : {}),
        });
        // Said as it is (D1471, F6): no rects means the whole frame.
        if (blob) return { ok: true, blob, framing: crop === whole ? "whole-frame" : what === "udf" ? "node" : "graph" };
      }
      // NATIVE COULD NOT. Off a Mac the slow embed road below draws it; on a
      // Mac that road is off unless Settings turned it on, and the answer is
      // the sentence that names the fix (canvas-shot-permission.ts).
      // A Mac with no native still at all (macOS 11–12) falls back like any
      // other platform: there is no grant to point at.
      const nativeAvailable = (await screenshotSource())?.available !== false;
      if (!(await slowRoadAllowedHere(nativeAvailable, by === "agent"))) {
        // A node the zoom draws too small for a crop (under
        // SHOT_UDF_CROP_MIN_WIDTH) is declined above so the embed road can
        // draw it at full size — a road this Mac does not take. The whole
        // frame, the node somewhere in it, is still a picture; "bring the
        // window to the front" would be the wrong sentence for it.
        if (native && whole && crop && crop !== whole) {
          const blob = await nativeCanvasShot(frameRef.current, by, { crop: whole });
          if (blob) return { ok: true, blob, framing: "whole-frame" };
        }
        // Both sentences end on the Settings switch, and the grant is one row
        // over from it: the chip's button opens that section.
        return {
          ok: false,
          error: nativeShotRefusal({ permissionMissing: await screenRecordingMissing(), app: bundleName() }),
          fix: "screen-recording",
        };
      }
      // A HIDDEN page, for the agent: the stale still BEFORE the embed road,
      // whose draw in a hidden document mostly runs out its 45 s first.
      // (Never for a background tab: the window's still is another tab's.)
      if (by === "agent" && native && document.visibilityState !== "visible" && !isTabHidden()) {
        const still = await staleStill();
        if (still) return still;
      }
    } finally {
      shotBusyRef.current = false;
    }
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) {
      setShotPhase(null);
      return { ok: false, error: "the workbench is not loaded yet" };
    }
    const win = frame.contentWindow;
    setShotPhase({ what, by, udf: udfName, waitingForFrame: false });
    const answer = await new Promise<ShotAnswer>((resolve) => {
      const req = Date.now();
      shotPendingRef.current = { req, resolve };
      try {
        win.postMessage(
          // The named node when the asker names one (the agent's tool may ask
          // for any UDF on the canvas); else the node this page shows.
          { type: "fused-embed-capture", req, what, udfName: udf || nodeRef.current?.udfName || null },
          origin,
        );
      } catch (err) {
        // A frame mid-navigation: answer now, so the slot and the scrim are
        // not held for a message that never went.
        settleShot({ ok: false, error: `the workbench could not be reached (${String(err)})` });
        return;
      }
      shotTimerRef.current = setTimeout(() => {
        if (shotPendingRef.current?.req === req) {
          settleShot({ ok: false, error: "the workbench did not answer — it may still be drawing a slow capture (map nodes); wait a minute before asking again" });
        }
      }, THUMBNAIL_TIMEOUT_MS);
    });
    setShotPhase(null);
    // THE LAST RESORT for the agent (D1472): the document is HIDDEN — the
    // window minimized, fully covered, on another Space — so both native
    // roads stood down (a hidden web view may not have painted), and the
    // workbench's own draw did not answer either. A still of the window as
    // it last drew, said to be possibly stale, beats no picture: the agent
    // had just asked to see its own work. Only for a hidden document: a
    // visible page whose workbench timed out gets the timeout's sentence,
    // not a fresh still wearing a false caveat.
    // (Tried before the embed road when the page was hidden already; here
    // for a page hidden while the embed road ran.)
    if (!answer.ok && by === "agent" && native && !staleTried && document.visibilityState !== "visible" && !isTabHidden()) {
      // The scrim the slow road showed is in the DOM until React commits
      // and the browser paints; the gate would read it as "covered" (the
      // same wait the frame-up path takes above).
      await nextPaint();
      const still = await staleStill();
      if (still) return still;
    }
    // The embed road's full-size PNG, under the view budget (D1471, F6).
    if (answer.ok) return { ok: true, blob: await fitShotBlob(answer.blob), framing: what === "udf" ? "node" : "graph" };
    return answer;
  }, [settleShot, awaitFrameUp, requestEmbedRects, screenRecordingMissing, screenshotSource]);
  // The in-page canvas chat's contract: the canvas view only (no node is
  // selected while that chat shows).
  const canvasShot = useMemo<CanvasShot>(
    () => ({ capture: requestCanvasShot, targets: ["canvas"] }),
    [requestCanvasShot],
  );
  // The agent's `canvas_screenshot`, for every chat on this canvas wherever
  // it is shown (D1471): this page answers, not the chat.
  useCanvasPageShotResponder({ env, name, shot: canvasShot, frameUp: () => frameUpRef.current, error });
  useEffect(
    () => () => {
      // A request still out when the page goes: answer it, so the asking
      // tray's `capture()` resolves and its seat comes back.
      settleShot({ ok: false, error: "the canvas page closed" });
    },
    [settleShot],
  );
  // THE FRAMED CHAT'S PICTURE, shown here: the node pane's chat posts
  // `fused-shot-view` instead of opening its own viewer, which an iframe
  // would box into the pane (ClaudeChat `hoistViewer`). Same origin only.
  const [hostViewing, setHostViewing] = useState<Viewable | null>(null);
  useEffect(() => {
    const onShotView = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "fused-shot-view") return;
      // From one of THIS page's frames only (the node pane), and the picture
      // is a blob: URL of that frame's or a same-origin path — never a URL
      // pointing elsewhere.
      const fromChild = [...document.querySelectorAll("iframe")].some(
        (f) => f.contentWindow === event.source,
      );
      if (!fromChild) return;
      const shot = event.data.shot;
      if (!shot || typeof shot !== "object" || typeof shot.kind !== "string") return;
      const src = typeof shot.src === "string" ? shot.src : undefined;
      if (src !== undefined) {
        let ok = src.startsWith("blob:");
        if (!ok) {
          try {
            ok = new URL(src, window.location.href).origin === window.location.origin;
          } catch {
            ok = false;
          }
        }
        if (!ok) return;
      }
      setHostViewing(shot as Viewable);
    };
    window.addEventListener("message", onShotView);
    return () => window.removeEventListener("message", onShotView);
  }, []);
  // The picture is the node frame's blob: URL, which dies with that
  // document: a node switch remounts the frame, so the viewer shuts rather
  // than show a broken image.
  useEffect(() => {
    setHostViewing(null);
  }, [node]);
  // The node chat's "Hide the Claude panel" (`_hidepane=1` on its frame URL):
  // same origin, and only from the node pane's own frame.
  useEffect(() => {
    const onHidePane = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const type = event.data?.type;
      if (type !== "fused-canvas-hide-pane" && type !== "fused-canvas-select-node") return;
      const frame = document.querySelector<HTMLIFrameElement>(".canvas-node-file iframe");
      if (!frame || event.source !== frame.contentWindow) return;
      // …and the node chat's PLACE TAG (apps/claude ui/PlaceTag, 2026-11-06):
      // the frame asks the editor to select its node (the workbench zooms
      // to it), or none.
      if (type === "fused-canvas-select-node") {
        // Only for THIS canvas (reviewer): the frame says which it stands in.
        if (event.data?.env !== env || event.data?.name !== name) return;
        const udf = event.data?.udfName;
        const sid = event.data?.sessionId;
        selectFromTagRef.current?.(typeof udf === "string" ? udf : null, typeof sid === "string" ? sid : null);
        return;
      }
      setSideOpen(false);
    };
    window.addEventListener("message", onHidePane);
    return () => window.removeEventListener("message", onHidePane);
  }, [env, name]);
  const selectFromTagRef = useRef<((udfName: string | null, sessionId?: string | null) => void) | null>(null);
  // The framed chat's ask, from a same-origin child frame (the node pane). The
  // answer goes back to the asking window — `event.source` — so a pane that
  // swapped frames meanwhile never receives a picture it did not ask for.
  useEffect(() => {
    const onShotAsk = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "fused-canvas-shot") return;
      const source = event.source as Window | null;
      const req = event.data.req;
      const what = event.data.what;
      const udf = typeof event.data.udf === "string" ? event.data.udf : undefined;
      // The asker, for the scrim's line; anything but "agent" is the user.
      const by: CanvasShotBy = event.data.by === "agent" ? "agent" : "user";
      if (!source) return;
      if (what !== "canvas" && what !== "udf") return;
      void requestCanvasShot(what, udf, by)
        .catch((err: unknown): CanvasShotAnswer => ({ ok: false, error: `the canvas screenshot failed: ${String(err)}` }))
        .then((answer) => {
          source.postMessage(
            { type: "fused-canvas-shot-done", req, ...answer },
            window.location.origin,
          );
        });
    };
    window.addEventListener("message", onShotAsk);
    return () => window.removeEventListener("message", onShotAsk);
  }, [requestCanvasShot]);
  const [pullError, setPullError] = useState<string | null>(null);
  // The trash folder the last Hard pull backed the clone into (the drawer
  // shows it until the next pull or another canvas).
  const [pullBackup, setPullBackup] = useState<string | null>(null);
  useEffect(() => setPullBackup(null), [env, name]);

  // The node pane frames the node's FILE, and a node the user just added in
  // the embed is selected the instant it exists there — a second or two
  // before the autosave snapshot creates its file on disk. Framing it then
  // shows the explorer's "Failed to stat" until the user re-selects. So the
  // pane mounts only once the file is there: probed on selection and on every
  // disk move (`disk_rev`), retried briefly in between. After a generous wait
  // the frame is shown anyway, so a file that is genuinely missing still
  // reports the real error instead of a spinner forever.
  // Every server state lands through here. A state older than the one held
  // (same watcher, lower disk_rev: a slow poll answer overtaken by the
  // socket) is dropped, so the delta effect never reads it as a new watcher.
  const applyState = useCallback((s: SyncState) => {
    // QA, dev builds only: `?_pushfail=1` dresses every state as a failed
    // push — a real failing deployment is not on hand to look at the panel.
    // (Pull and Fix with Claude stay live against the real clone.)
    const pushfail = import.meta.env.DEV ? new URLSearchParams(window.location.search).get("_pushfail") : null;
    if (pushfail) {
      s = {
        ...s,
        legs: {
          ...s.legs,
          // `_pushfail=2`: the server changed as well, so Pull is up too.
          ...(pushfail === "2"
            ? { server_to_disk: { state: "stale" as const, since_ms: 5000, changed: [{ slug: "udf_1", kind: "udf" }], reason: null } }
            : {}),
          disk_to_server: {
            ...s.legs.disk_to_server,
            state: "error",
            reason:
              "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='example.fused.io', port=443): Max retries exceeded with url: /server/v1/collection/by-id/00000000-0000-0000-0000-000000000000/import-toml (Caused by ReadTimeoutError(\"HTTPSConnectionPool(host='example.fused.io', port=443): Read timed out. (read timeout=5)\"))",
          },
        },
        error_detail: Array.from({ length: 24 }, (_, i) => `  File "/Applications/Fused Render.app/Contents/Resources/lib/python3.12/urllib3/connection.py", line ${600 + i}, in getresponse`),
      };
    }
    setSync((prev) =>
      prev && prev.watcher_epoch === s.watcher_epoch && s.disk_rev < prev.disk_rev ? prev : s,
    );
  }, []);

  const [nodeFileReady, setNodeFileReady] = useState<string | null>(null);
  // The node's file CONFIRMED on disk — not the give-up below. The pane opens
  // its frame on either (the frame says what is wrong); the rail's New task
  // waits for this one, since a task locked on a missing file has nothing to
  // be filed under (CodeRabbit on #2015). After a give-up the probe stops, and
  // the next `disk_rev` (the file landing) asks again.
  const [nodeFileOnDisk, setNodeFileOnDisk] = useState<string | null>(null);
  const nodePath = node && dir ? nodeFile(dir, node) : null;
  useEffect(() => {
    if (!nodePath || nodeFileOnDisk === nodePath) return;
    let cancelled = false;
    let timer: number | null = null;
    const started = Date.now();
    const probe = async () => {
      try {
        await statPath(nodePath);
        if (cancelled) return;
        setNodeFileReady(nodePath);
        setNodeFileOnDisk(nodePath);
      } catch {
        if (cancelled) return;
        if (Date.now() - started > NODE_FILE_WAIT_MS) {
          setNodeFileReady(nodePath); // give up waiting: let the frame say so
          // …BUT GO ON LOOKING, slowly (owner, 2026-11-06: "sometimes the +
          // icon doesn't work"): the rail's + waits on `nodeFileOnDisk`, the
          // file itself — a task locked on a file that is not there is the
          // #2015 bug — and a probe that stopped here left the + disabled on
          // "Saving <file>…" for as long as the node stayed selected, even
          // once the file landed (a slow sync, a late write). A disk_rev
          // change restarts the fast probe anyway (the effect's deps).
          timer = window.setTimeout(() => void probe(), NODE_FILE_PROBE_SLOW_MS);
          return;
        }
        timer = window.setTimeout(() => void probe(), NODE_FILE_PROBE_MS);
      }
    };
    void probe();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [nodePath, nodeFileOnDisk, sync?.disk_rev]);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const onPublish = useCallback(async () => {
    setPublishBusy(true);
    setPublishError(null);
    try {
      const s = await publishCanvas(env, name);
      if (!s.ok) setPublishError(s.error ?? "Publish failed");
      void getSyncState(env, name).then(applyState, () => undefined);
    } catch (e) {
      setPublishError((e as Error).message);
    } finally {
      setPublishBusy(false);
    }
  }, [env, name]);
  const onPull = useCallback(async (hard = false) => {
    setPullBusy(true);
    setPullError(null);
    try {
      // The answer is the old sync/status shape: read only its verdict. The
      // new state follows on the events socket (or the next poll).
      const s = await pullCanvas(env, name, hard);
      if (!s.ok) setPullError(s.pull_error ?? s.error ?? "pull failed");
      if (hard && s.ok) setPullBackup(s.trash ?? null);
      void getSyncState(env, name, frameId).then(applyState, () => undefined);
    } catch (e) {
      setPullError((e as Error).message);
    } finally {
      setPullBusy(false);
    }
  }, [env, name]);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  // This page's frame, to the server (SPEC 53.1): one id for the life of the
  // mount, named on every embed call and on the events socket. A reload of
  // the frame is a new generation of the same frame, not a new one.
  const frameId = useRef(newFrameId()).current;
  // The agent catalog: the AI gateway's model list for the frame (module
  // doc) and the Fix button's Claude gate both read it. Mirrored into a ref
  // for the message handlers, which must not re-bind on every catalog read.
  const agentCatalog = useAgentBackends();
  const agentCatalogRef = useRef(agentCatalog);
  agentCatalogRef.current = agentCatalog;
  const baseOriginRef = useRef<string | null>(null);

  // The node frame's src, COMPUTED ONCE per node and boot: it reads the
  // remembered session at that moment, and must not be re-derived on every
  // host render — the frame moves on to new sessions on its own, so a src
  // re-read later would differ from the one it booted on and React would set
  // the attribute, reloading the frame onto the session it is already on.
  const nodeBootRef = useRef<{ key: string; src: string } | null>(null);
  const nodeBootSrc = (path: string, file: string): string => {
    const key = path + "\0" + nodeBootSeq;
    if (nodeBootRef.current?.key !== key) {
      nodeBootRef.current = {
        key,
        src: nodeEmbedSrc(path, nodeSessions.get(nodeSessionKey(env, name, file)) ?? null, { env, name }),
      };
    }
    return nodeBootRef.current.src;
  };
  // …and forgotten with the frame: deselecting (or hiding the right pane)
  // unmounts the node pane, and the same node shown again must boot on where
  // its chat got to since, not on the src the pane was last given.
  useEffect(() => {
    if (!node || !sideOpen) nodeBootRef.current = null;
  }, [node, sideOpen]);
  // Mirror the frame's chat session as it changes (see `nodeSessions`). Bound
  // on every load — a new src replaces the window.
  const onNodeFrameLoad = useCallback(
    (e: SyntheticEvent<HTMLIFrameElement>) => {
      const frame = e.currentTarget;
      if (!frame.dataset.file) return;
      let win: Window | null = null;
      try {
        win = frame.contentWindow;
      } catch {
        win = null;
      }
      if (!win) return;
      const key = nodeSessionKey(env, name, frame.dataset.file);
      const pathname = new URL(frame.src, window.location.origin).pathname;
      // …and the page re-renders on it: `nodeSessions` is a plain map, and
      // the rail's `activeSessionId` reads it at render — a "← Chats" in the
      // frame left the rail believing the chat was still up, so the ring's
      // press on that chat did nothing (owner, 2026-11-06). A tick late: a
      // push announces `fused:urlchange` before the address settles.
      // Whether THIS frame has stood on a chat: only a frame that had one
      // and then went home has pressed "← Chats" — a frame booting on its
      // home (a node with no chat yet) is just arriving, and must not
      // deselect the node the reader just picked.
      let sawSession = false;
      const record = () => {
        recordNodeSession(win!, key, pathname);
        setTimeout(() => {
          recordNodeSession(win!, key, pathname);
          const hadSession = sawSession;
          if (nodeSessions.get(key)) sawSession = true;
          // The page's own address follows: a frame that left its chat
          // (home, a new chat) leaves `session_id` behind on the URL, and
          // the next press on that very chat would hop to the address the
          // page is on already — a no-op for the router.
          const now = nodeSessions.get(key) ?? null;
          // "← CHATS" ON A NODE THE CANVAS HAS NOT SELECTED (owner,
          // 2026-11-06: "when I click a task that has a node with it and
          // click back to chats, it shows me only one chat — it should go
          // to the all-chats page, because that node is not selected"):
          // the chat was a task's door into the node pane; leaving it goes
          // back to the whole canvas's chats, not the file's own home.
          const cur = nodeRef.current;
          if (!now && hadSession && cur && cur.file === frame.dataset.file) {
            // …and the node is deselected: "← Chats" is the ONE control
            // that deselects (owner, 2026-11-06).
            if (wbSelRef.current) {
              keepPaneRef.current = { udfName: null, until: performance.now() + KEEP_PANE_MS };
              askSelect(null);
            }
            // The address first: the canvas chat mounts on the render that
            // follows and reads `session_id` off the URL as it is then — the
            // node effect's own clean-up comes a beat too late.
            const clean = new URL(window.location.href);
            for (const k of ["session_id", "node", "node_file", "run"]) clean.searchParams.delete(k);
            if (clean.href !== window.location.href) window.history.replaceState(window.history.state, "", clean);
            canvasChatSidRef.current = null;
            setNode(null);
            return;
          }
          const url = new URL(window.location.href);
          if (url.searchParams.get("session_id") !== now && url.searchParams.get("node_file") === frame.dataset.file) {
            if (now) url.searchParams.set("session_id", now);
            else url.searchParams.delete("session_id");
            window.history.replaceState(window.history.state, "", url);
          }
          setNodeSessionSeq((n) => n + 1);
        }, 0);
      };
      record();
      win.addEventListener("fused:urlchange", record);
      win.addEventListener("popstate", record);
      win.addEventListener("pagehide", record);
    },
    [env, name],
  );

  // Make sure THIS process's watcher runs on the clone. The one place
  // sync/start is called (boot, self-heal, the owned retry): success clears
  // `owned` and gives the clone dir; a 409 `owned` (another fused-render
  // process holds the clone's lock) sets `owned` instead, which keeps the
  // workbench frame, the delta relay and the events socket down until a
  // retry gets the lock. Anything else is thrown to the caller.
  const ensureSync = useCallback(async (): Promise<void> => {
    try {
      const started = await startSync(env, name);
      setOwned(null);
      setTakeoverError(null);
      setForceQuitPid(null);
      setStartError(null);
      setDir(started.dir);
    } catch (e) {
      if (e instanceof CanvasOwnedError) {
        setOwned(e.owner);
        return;
      }
      throw e;
    }
  }, [env, name]);

  // "Take over here": the server asks the owning fused-render to release the
  // clone, then starts this process's watcher — the same success path as
  // sync/start. A refusal (an older owner without the route, one mid-publish)
  // keeps `owned` and shows the owner's reason under the button.
  const takeOver = useCallback(async (): Promise<void> => {
    setTakingOver(true);
    setTakeoverError(null);
    try {
      const started = await takeoverSync(env, name);
      setOwned(null);
      setStartError(null);
      setForceQuitPid(null);
      setDir(started.dir);
    } catch (e) {
      if (e instanceof CanvasOwnedError) setOwned(e.owner);
      setTakeoverError((e as Error).message);
      const unreachable = unreachableOwnerFromError(e);
      setForceQuitPid(unreachable?.canForceQuit && unreachable.pid > 0 ? unreachable.pid : null);
    } finally {
      setTakingOver(false);
    }
  }, [env, name]);

  // "Force quit": the holder is one of our own processes that no longer
  // answers (an update's restart left it behind). Only ever shown after the
  // server said so, and only sent on the user's press; the server re-checks
  // every guard before SIGTERM. Then sync/start, which claims the freed lock.
  const forceQuit = useCallback(async (): Promise<void> => {
    setForceQuitting(true);
    setTakeoverError(null);
    try {
      const result = await forceQuitOwner(env, name);
      if (result.freed) {
        setForceQuitPid(null);
      } else {
        // Still held: the button stays (the 5 s sync/start retry cannot
        // claim a held lock, and a second press is the user's call).
        setTakeoverError(
          `pid ${result.pid ?? "?"} was told to quit but still holds the canvas; try again in a moment.`,
        );
      }
      await ensureSync();
    } catch (e) {
      setTakeoverError((e as Error).message);
    } finally {
      setForceQuitting(false);
    }
  }, [env, name, ensureSync]);

  // Boot: base URL + handle + make sure the watcher runs. sync/start goes
  // out at once, IN PARALLEL with status + whoami (it needs neither): the
  // frame waits for both (it needs the handle for its URL and a running
  // watcher for its snapshots), so its wait is the slower of the two — the
  // whoami chain, as before — never their sum.
  useEffect(() => {
    let cancelled = false;
    void ensureSync().catch((e) => {
      if (!cancelled) setStartError((e as Error).message);
    });
    void (async () => {
      try {
        const status = await getCanvasesStatus();
        if (cancelled) return;
        // THIS canvas's environment's origin and handle, not the default's:
        // the token is posted only to this exact origin. `embed_url` is the
        // origin to frame — the custom env's loopback proxy when that is on
        // (canvas_embed_proxy.py); otherwise the workbench itself.
        const base = status.envs[env].embed_url ?? status.envs[env].base_url;
        setBaseUrl(base);
        setWorkbenchBase(status.envs[env].base_url);
        baseOriginRef.current = new URL(base).origin;
        // The clone onto the sidebar's desk (its Canvases section, the
        // Projects store): opening a canvas is what puts it there, as a task
        // under it does. From STATUS, not sync/start's answer — a clone
        // another process owns answers 409 there and would never register
        // (CodeRabbit on #1795). Idempotent on the server; the section
        // refetches on the window event (it cannot see this POST's answer).
        const cloneDir = status.envs[env].canvases_dir.replace(/\/+$/, "") + "/" + name;
        setGhostView(status.layout_view ?? null);
        setGhostDir(cloneDir);
        void addCurrentApp(cloneDir)
          .then(() => window.dispatchEvent(new Event(CURRENT_APPS_CHANGED_EVENT)))
          .catch(() => undefined);
        // THE HANDLE IS REMEMBERED (per env): it is the one fact the frame
        // URL needs, it does not change, and `fused whoami` is a CLI child
        // that can take 20 s+ on a loaded Mac. A remembered handle frames the
        // workbench NOW; whoami still runs and corrects it if it ever differs.
        // Only a first-ever open with no memory waits on it — and a timeout
        // there is retried once before it becomes the page's error.
        const remembered = rememberedHandle(env);
        if (remembered) setHandle(remembered);
        let who: Awaited<ReturnType<typeof getWhoami>> | null = null;
        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 2 && !who; attempt++) {
          try {
            who = await getWhoami(env);
          } catch (e) {
            lastErr = e as Error;
            if (cancelled) return;
          }
        }
        if (cancelled) return;
        if (!who?.handle) {
          // whoami ANSWERED with no handle: nobody is logged in any more, so
          // the memory is stale — forget it and say so, framed or not. Only
          // a whoami that could not answer at all (the timeout) lets a
          // remembered frame stand.
          if (who) {
            forgetHandle(env);
            setHandle(null);
            setError("could not determine your Fused username (fused whoami)");
            return;
          }
          if (remembered) return; // framed on memory; the correction can wait
          setError(
            lastErr?.message ?? "could not determine your Fused username (fused whoami)",
          );
          return;
        }
        rememberHandle(env, who.handle);
        if (who.handle !== remembered) setHandle(who.handle);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [env, name, ensureSync]);

  // The claude template's path for the clone (see `chatTpl`), once the clone
  // dir is known — at boot, or when an owned canvas is finally released.
  useEffect(() => {
    if (!dir) return;
    let cancelled = false;
    void statPath(dir)
      .then((st) => {
        if (cancelled) return;
        setChatTpl(st.templates?.find((t) => t.mode === "claude")?.path ?? null);
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [dir]);

  // Owned by another process, or sync/start failed: ask again every
  // OWNED_RETRY_MS so the page recovers on its own when that process quits
  // (its lock goes stale) or the server answers again.
  const retryStart = !!owned || startError !== null;
  useEffect(() => {
    if (!retryStart) return;
    const id = window.setInterval(() => {
      void ensureSync().catch((e) => setStartError((e as Error).message));
    }, OWNED_RETRY_MS);
    return () => window.clearInterval(id);
  }, [retryStart, ensureSync]);

  // The AI gateway's model list (module doc): what this Mac's enabled
  // agents can run. Posted after every token, on every hello, and whenever
  // the catalog changes. Exact targetOrigin, like every message to the frame.
  const sendAiModels = useCallback(() => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    const list = hostAiModels(agentCatalogRef.current);
    frame.contentWindow.postMessage(
      { type: "fused-embed-ai-models", models: list.models, default: list.default },
      origin,
    );
  }, []);
  useEffect(() => {
    // A Preferences switch flipped (or the first real catalog read landed):
    // the frame's picker follows. A frame that is not up yet gets the list
    // with its token.
    if (frameUpRef.current) sendAiModels();
  }, [agentCatalog, sendAiModels]);

  // Token handshake with the embedded workbench.
  const seedToken = useCallback(async () => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    try {
      // THIS canvas's env's login, as the origin is its env's: a custom
      // deployment has its own `[auth]` tenant (D1412).
      const { access_token } = await getAccessToken(env);
      // `publicOrigin`: the workbench's REAL origin. Framed through the custom
      // env's loopback proxy (canvas_embed_proxy.py) the workbench's own
      // `window.location.origin` is `http://127.0.0.1:<port>`, and every link
      // it builds from that — the Share dialog's canvas URL above all — would
      // name a port on this machine that nobody else can open. The workbench
      // builds those links from this origin instead (application embed-auth.ts).
      // Parsed apart from the post: a malformed FUSED_RENDER_WORKBENCH_URL
      // override reaches here unvalidated, and it must cost the field, not
      // the token.
      let publicOrigin: string | undefined;
      if (workbenchBase) {
        try {
          publicOrigin = new URL(workbenchBase).origin;
        } catch {
          publicOrigin = undefined;
        }
      }
      frame.contentWindow.postMessage(
        {
          type: "fused-embed-auth-token",
          accessToken: access_token,
          // What this host speaks beyond v3: the body channel, the AI
          // gateway and open-canvas (see the module doc). The frame shows
          // its editors only when it hears "body", routes its inline AI here
          // on "ai", and hands an uploaded canvas here on "open".
          // `gone`: this host answers a body post for a file deleted or
          // renamed on disk with `code: "gone"`; a frame that sees the cap
          // takes a `stale ""` from it as a really empty file, not a missing one.
          // `rename`: the canvas title in the frame asks this host to
          // rename (`fused-embed-canvas-rename`, module doc).
          caps: ["body", "ai", "open", "gone", "rename"],
          ...(publicOrigin ? { publicOrigin } : {}),
        },
        origin, // exact origin — this message carries a credential
      );
      sendAiModels();
    } catch (e) {
      setError((e as Error).message);
      setErrorFix({ text: (e as Error).message, fix: fixOf(e) });
    }
  }, [env, workbenchBase, sendAiModels]);

  // Ask the workbench to select a node (or, with null, to deselect). Exact
  // targetOrigin, like every message to the frame.
  const sendSelect = useCallback((udfName: string | null) => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage({ type: "fused-embed-select", udfName }, origin);
  }, []);
  // FIT THE WHOLE CANVAS (owner, 2026-11-06: the chat head's Canvas tag
  // "deselects everything and fitViews the canvas"): `fused-embed-fit`,
  // which the workbench answers with its own fitView (application
  // embed-auth `EMBED_FIT_EVENT`); an older workbench ignores it.
  const sendFit = useCallback(() => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage({ type: "fused-embed-fit" }, origin);
  }, []);
  // The rail card's node chip (RailPeek), or the rail's own last seat asking
  // for NO node (ClaudeRail, `null`): pressed before the frame is ready (no
  // window or origin yet), the ask is kept and replayed — in place of the
  // page's own node — when the frame comes up (auth-ready, hydration),
  // rather than dropped (CodeRabbit on #2044). Boxed, so a kept deselect
  // (`{ udfName: null }`) reads apart from nothing kept (`null`). Kept
  // through the frame's BOOT too (auth-ready seen, hello not yet): a frame
  // that has not hydrated takes no selection, and the hello replay would
  // otherwise put the page's own node back — undoing the deselect.
  const pendingSelectRef = useRef<{ udfName: string | null } | null>(null);
  const askSelect = useCallback(
    (udfName: string | null) => {
      const up = !!frameRef.current?.contentWindow && !!baseOriginRef.current && frameUpRef.current;
      pendingSelectRef.current = up ? null : { udfName };
      sendSelect(udfName);
    },
    [sendSelect],
  );
  const selectFromRail = useCallback(
    (udfName: string | null) => {
      askSelect(udfName);
      // The rail's canvas seat asks for the whole canvas: the pane goes back
      // to the canvas chat here, not on the echo — the workbench may have
      // held nothing selected while the pane showed a node's chat
      // (a task's door, 2026-11-06), and then no change is echoed.
      if (udfName === null) setNode(null);
    },
    [askSelect],
  );
  // THE PLACE TAGS (shell/claude-rail PlaceTags; the chat head's, the rail
  // cards'): a node's tag selects it (the workbench zooms to it); the Canvas
  // tag deselects everything and fits the whole canvas in view. A VIEW move:
  // the chat on screen stays (`keepPaneUntilRef`).
  const selectFromTag = useCallback(
    (udfName: string | null, sessionId: string | null = null) => {
      // A node's select is FOLLOWED by the pane (its chats = the rail's,
      // owner, 2026-11-06: "the tag filters the rail but not the Recent
      // chats in the expanded sidebar"); the Canvas tag's deselect alone
      // keeps the chat on screen.
      if (udfName === null) keepPaneRef.current = { udfName, until: performance.now() + KEEP_PANE_MS };
      else {
        // …and the chat the tag stands for comes along: the node's pane
        // boots on it (`nodeSessions`), not on its own last chat — a task
        // opened into the canvas pane seeded nothing (Bugbot on #2167).
        // A node ask outranks a fit kept for the hello.
        pendingFitRef.current = false;
        tagSessionRef.current = sessionId ? { udfName, sessionId } : null;
      }
      askSelect(udfName);
      if (udfName === null) {
        // No frame yet: the fit waits for the hello with the kept select.
        if (frameUpRef.current && frameRef.current?.contentWindow && baseOriginRef.current) sendFit();
        else pendingFitRef.current = true;
      }
    },
    [askSelect, sendFit],
  );
  selectFromTagRef.current = selectFromTag;

  // Whether the right pane is up (see the header): an older workbench's
  // expand chip acts on this pane, so it needs the state to show itself.
  // Sent on every change, and on every frame load below. `code` is always
  // false: the pane has no Code tab (the workbench's own code pane is the
  // code view).
  // The pane shares the row with the frame (it never covers it), so the
  // width it reports over the frame is always 0: the frame's collapse chip
  // sits at its own right edge.
  // Written after commit, not during render: a discarded render must not
  // leave a pane state the message handler reads that was never shown.
  const sidePanelStateRef = useRef({ open: paneShown, code: false, width: 0 });
  useLayoutEffect(() => {
    sidePanelStateRef.current = { open: paneShown, code: false, width: 0 };
  }, [paneShown]);
  const sendCodePanelState = useCallback(() => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage(
      { type: "fused-embed-side-panel", ...sidePanelStateRef.current },
      origin,
    );
  }, []);
  useEffect(() => {
    sendCodePanelState();
  }, [paneShown, sendCodePanelState]);

  // Tell the canvas whether THIS window is focused (see the header): on every
  // change, and whenever the frame (re)loads or re-hydrates, since it starts
  // from "not focused" and a page that loaded while the window was already
  // focused would never hear otherwise.
  const sendHostFocus = useCallback(() => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage(
      { type: "fused-embed-host-focus", focused: hostFocused() },
      origin,
    );
  }, []);
  useEffect(() => {
    // Focus moving INTO the frame blurs this window too, but `hasFocus()`
    // stays true while a descendant frame holds focus — so that blur reports
    // focused, as it should.
    window.addEventListener("focus", sendHostFocus);
    window.addEventListener("blur", sendHostFocus);
    document.addEventListener("visibilitychange", sendHostFocus);
    // IN A WORKSPACE TAB the focus that counts is the HOST window's (header):
    // its focus and blur are heard there, and the host's word that this tab
    // was shown or hidden here. The host outlives this document, so its
    // listeners also go when the frame does (a closed tab unmounts nothing).
    const host = hostWindow();
    const offHost = () => {
      try {
        host?.removeEventListener("focus", sendHostFocus);
        host?.removeEventListener("blur", sendHostFocus);
      } catch {
        /* the host went first */
      }
    };
    if (host) {
      window.addEventListener(TAB_VISIBILITY_EVENT, sendHostFocus);
      window.addEventListener("pagehide", offHost);
      try {
        host.addEventListener("focus", sendHostFocus);
        host.addEventListener("blur", sendHostFocus);
      } catch {
        /* no host to hear: this document's own events are what there is */
      }
    }
    return () => {
      window.removeEventListener("focus", sendHostFocus);
      window.removeEventListener("blur", sendHostFocus);
      document.removeEventListener("visibilitychange", sendHostFocus);
      if (host) {
        window.removeEventListener(TAB_VISIBILITY_EVENT, sendHostFocus);
        window.removeEventListener("pagehide", offHost);
        offHost();
      }
    };
  }, [sendHostFocus]);

  // Coming back to this canvas — the native window focused, or its tab shown
  // again — asks the watcher to probe the server now rather than on its
  // next timed poll, so a canvas edited elsewhere meanwhile shows its Pull
  // button as the user looks (the hosted workbench tab does the same on
  // focus). Detect-only; the verdict lands as the usual sync state. At most
  // once per FOCUS_CHECK_MIN_MS, and not while another process owns the clone.
  const lastFocusCheckRef = useRef(0);
  useEffect(() => {
    if (owned) return;
    const check = () => {
      if (!hostFocused()) return;
      const now = Date.now();
      if (now - lastFocusCheckRef.current < FOCUS_CHECK_MIN_MS) return;
      lastFocusCheckRef.current = now;
      void checkRemote(env, name).catch(() => undefined);
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [env, name, owned]);

  // Pointer enters the canvas pane: give the frame focus, unless the user is
  // mid-drag from elsewhere or typing (header). `preventScroll`: a focus
  // must never shift the page.
  const railCardPinnedRef = useRef(false);
  const focusCanvasOnEnter = useCallback(
    (e: React.MouseEvent) => {
      if (e.buttons !== 0) return;
      if (IS_WS_FRAME ? hostRailCardPinned() : railCardPinnedRef.current) return;
      if (activeElementIsEditable(typingDocument())) return;
      frameRef.current?.focus({ preventScroll: true });
    },
    [],
  );

  // One embed snapshot → the clone, answered to the frame. A 409 is retried
  // here (SNAPSHOT_BUSY_WINDOW_MS), because the embed only re-posts on its
  // next change or reload and would otherwise sit on "Saving…" for a
  // snapshot nothing was wrong with; a retry is abandoned the moment a newer
  // relay is queued behind it, since that one carries the full state anyway,
  // and rejected when the window runs out with nothing newer. Anything else
  // is a rejection the embed drops, reason attached.
  // Relays run strictly IN ORDER through one promise chain: the frame posts
  // seq 1, 2, 3 as it autosaves, and a 409 retry on seq 1 must not let seq 2
  // reach the clone first — the server would then read seq 1's older full
  // state as deletions of seq 2's nodes. Same chain for the rename hint,
  // which must land before the snapshot carrying the new name.
  //
  // Every relay is an entry in `relayQueue` (the embed_to_disk leg) from the
  // moment the frame's message arrives until it is applied, rejected or
  // abandoned. A relay SUPERSEDED by a newer one is answered
  // `fused-embed-snapshot-applied` with `stale: true` and the last push_seq
  // this page saw: the newer snapshot carries the full state, so the embed's
  // bridge may settle this seq instead of holding it as pending for good. One
  // whose busy window EXPIRED with nothing newer is rejected (see `abandon`).
  const relayChainRef = useRef<Promise<void>>(Promise.resolve());
  const relayTicketRef = useRef(0);
  // CLOSING THIS TAB MUST NOT DROP WHAT THE FRAME POSTED (SPEC §56 WS-46).
  // A workspace tab's close removes this document, and every relay still on
  // the chain (a snapshot, a rename hint, a body — one waiting out a busy
  // clone included) would die with it, the edit never reaching the clone.
  // `chainRelay` counts what is owed; while anything is, the host keeps this
  // frame, hidden, until the chain has drained or its short wait ran out.
  // Nothing outside a tab (`holdTabClose`).
  const relaysOwedRef = useRef(0);
  const chainRelay = useCallback((run: () => Promise<void>) => {
    relaysOwedRef.current += 1;
    relayChainRef.current = relayChainRef.current.then(run).finally(() => {
      relaysOwedRef.current -= 1;
    });
  }, []);
  useEffect(
    () =>
      holdTabClose(() => {
        if (relaysOwedRef.current === 0) return null;
        // Until NOTHING is owed, not only what is on the chain at the close:
        // a relay queued behind one still out (a body after a snapshot)
        // lengthens the chain past the promise read here. A chain that
        // stopped growing with work still counted cannot drain: stop.
        return (async () => {
          while (relaysOwedRef.current > 0) {
            const chain = relayChainRef.current;
            await chain.catch(() => undefined);
            if (relayChainRef.current === chain) break;
          }
        })();
      }),
    [],
  );
  const enqueueRelay = useCallback((gen: number, seq: number): number => {
    relayIdRef.current += 1;
    const id = relayIdRef.current;
    setRelayQueue((q) => [...q, { id, gen, seq, at: Date.now(), busy: false }]);
    return id;
  }, []);
  const settleRelay = useCallback((id: number) => {
    setRelayQueue((q) => q.filter((e) => e.id !== id));
  }, []);
  const relaySnapshot = useCallback(
    async (
      qid: number,
      gen: number,
      seq: number,
      body: Record<string, unknown> | null,
      rename: { from: string; to: string; file_from?: string | null; file_to?: string | null } | null = null,
    ) => {
      const post = (msg: Record<string, unknown>) => {
        const frame = frameRef.current;
        const origin = baseOriginRef.current;
        if (!frame?.contentWindow || !origin) return;
        frame.contentWindow.postMessage(msg, origin);
      };
      // Two different abandonments, two different answers:
      //   superseded — a newer relay is queued behind this one and carries
      //     the FULL state, so nothing is lost: a stale-applied ack settles
      //     it on the embed, strip as is.
      //   expired — 120 s of busy with nothing newer: this change is NOT on
      //     disk. A REJECTION (an applied ack, stale or not, reads as saved
      //     on the embed — its relay drops `stale`), and red on the strip.
      const abandon = (why: "superseded" | "expired") => {
        settleRelay(qid);
        if (why === "expired") {
          setRelayFailure({ kind: "expired", detail: "" });
          post({
            type: "fused-embed-snapshot-rejected",
            gen,
            seq,
            reason: "the clone stayed busy for 2 min; edit again to retry",
          });
          return;
        }
        post({
          type: "fused-embed-snapshot-applied",
          gen,
          seq,
          push_seq: lastPushSeqRef.current ?? 0,
          stale: true,
        });
      };
      const ticket = relayTicketRef.current;
      const started = Date.now();
      let markedBusy = false;
      for (;;) {
        try {
          const ack = rename
            ? await applyRename(env, name, gen, seq, rename, frameId)
            : await applySnapshot(env, name, gen, seq, body ?? {}, frameId);
          settleRelay(qid);
          setRelayFailure(null);
          // A node deleted in the canvas took its file — and the server
          // erased the chats filed on it. Forget the session this pane
          // remembered for that file too, or a new node of the same name
          // boots its pane on the erased conversation.
          if (!rename) {
            for (const file of (ack as { deleted_files?: string[] }).deleted_files ?? []) {
              nodeSessions.delete(nodeSessionKey(env, name, file));
            }
          }
          // `stale` + `rebuild`: the server wrote nothing — the body was
          // built before a delta it had cut (`rev`); the frame applies that
          // delta and posts a fresh snapshot.
          const bounced = ack as { stale?: boolean; rebuild?: boolean; rev?: number };
          post({
            type: "fused-embed-snapshot-applied",
            gen,
            seq,
            push_seq: ack.push_seq,
            ...(bounced.stale ? { stale: true } : {}),
            ...(bounced.rebuild ? { rebuild: true, rev: bounced.rev } : {}),
          });
          return;
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status === 409) {
            if (relayTicketRef.current !== ticket) return abandon("superseded"); // a newer relay waits
            if (Date.now() - started > SNAPSHOT_BUSY_WINDOW_MS) return abandon("expired");
            if (!markedBusy) {
              markedBusy = true;
              setRelayQueue((q) => q.map((x) => (x.id === qid ? { ...x, busy: true } : x)));
            }
            await new Promise((r) => window.setTimeout(r, SNAPSHOT_BUSY_RETRY_MS));
            continue;
          }
          const reason = (e as Error).message || "snapshot rejected";
          settleRelay(qid);
          setRelayFailure({ kind: "rejected", detail: reason });
          post({ type: "fused-embed-snapshot-rejected", gen, seq, reason });
          return;
        }
      }
    },
    [env, name, settleRelay],
  );

  // The body channel (module doc): one file's text, compare-and-swap on the
  // hash the frame names. Runs on the snapshot chain for ORDER only — it
  // never touches `relayTicketRef` (a body must not make a busy snapshot read
  // itself as superseded). Busy answers retry inside a short window, then
  // come back as a `busy` rejection the frame retries on its own.
  const relayBody = useCallback(
    async (seq: number, body: { node: string; file: string; base_hash: string; text: string }) => {
      const post = (msg: Record<string, unknown>) => {
        const frame = frameRef.current;
        const origin = baseOriginRef.current;
        if (!frame?.contentWindow || !origin) return;
        frame.contentWindow.postMessage(msg, origin);
      };
      const started = Date.now();
      for (;;) {
        try {
          const ack = await applyBody(env, name, body, frameId);
          if (ack.ok) {
            post({ type: "fused-embed-body-applied", seq, name: body.node, hash: ack.hash });
          } else if (ack.code === "stale") {
            post({
              type: "fused-embed-body-rejected",
              seq,
              name: body.node,
              code: ack.code,
              reason: "the file changed on disk",
              disk_text: ack.disk_text,
              disk_hash: ack.disk_hash,
            });
          } else {
            if (ack.code === "gone" && ack.kept) {
              const kept = ack.kept;
              notify(namedNotice(keptEditNotice(body.file, () => openFromNotice(viewUrlForFsPath(kept))), noticeCanvas(name)));
            }
            post({
              type: "fused-embed-body-rejected",
              seq,
              name: body.node,
              code: ack.code,
              reason:
                ack.code === "gone"
                  ? "the file was deleted or renamed on disk; not recreated"
                  : "a pull just replaced the clone; retrying once it has settled",
            });
          }
          return;
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status === 409 && Date.now() - started < BODY_BUSY_WINDOW_MS) {
            await new Promise((r) => window.setTimeout(r, SNAPSHOT_BUSY_RETRY_MS));
            continue;
          }
          const reason = (e as Error).message || "body rejected";
          post({
            type: "fused-embed-body-rejected",
            seq,
            name: body.node,
            code: status === 409 ? "busy" : "rejected",
            reason,
          });
          return;
        }
      }
    },
    [env, name],
  );

  // The AI gateway leg (module doc): one `/api/ai` stream per frame request,
  // keyed by the frame's `req`, chunks and the terminal frame posted back.
  // Not on the snapshot chain: requests are independent and the Claude
  // tier's own session lock serializes what must be serialized.
  const aiRunsRef = useRef<Map<string, AbortController>>(new Map());
  // A tools run's turn id by the frame's `req` (D1460): the `turn` frame
  // sets it, `fused-embed-ai-tool-result` posts under it, done clears it.
  const aiTurnsRef = useRef<Map<string, string>>(new Map());
  const relayAi = useCallback(
    async (
      req: string,
      modelId: string,
      systemPrompt: string,
      prompt: string,
      effort: string | undefined,
      tools: AiToolDefinition[] | undefined,
    ) => {
      const post = (msg: Record<string, unknown>) => {
        const frame = frameRef.current;
        const origin = baseOriginRef.current;
        if (!frame?.contentWindow || !origin) return;
        frame.contentWindow.postMessage(msg, origin);
      };
      const row = findHostAiModel(hostAiModels(agentCatalogRef.current), modelId);
      if (!row) {
        // A stale picker (an agent switched off since the list went out):
        // refused here, nothing fetched; the fresh list follows.
        post({
          type: "fused-embed-ai-done",
          req,
          ok: false,
          error: { type: "bad_request", message: `${modelId} is not a model this host offers` },
        });
        sendAiModels();
        return;
      }
      aiRunsRef.current.get(req)?.abort();
      const controller = new AbortController();
      aiRunsRef.current.set(req, controller);
      try {
        const result = await streamAiText(
          {
            provider: row.backend,
            model: row.model,
            systemPrompt,
            prompt,
            // Only a level this model takes; the relay reports a dropped
            // one in `warnings[]`, this just saves the round trip.
            ...(effort && row.efforts.includes(effort) ? { effort } : {}),
            ...(tools && tools.length ? { tools } : {}),
          },
          controller.signal,
          (text) => post({ type: "fused-embed-ai-chunk", req, text }),
          (frame) => {
            // A frame of a run this `req` has since replaced is stale: the
            // replacement's `turn` id must not be overwritten or wiped.
            if (aiRunsRef.current.get(req) !== controller) return;
            if (frame.type === "turn") {
              aiTurnsRef.current.set(req, frame.id);
              return;
            }
            // One call the model made; the frame runs it and answers with
            // `fused-embed-ai-tool-result`, which posts to the turn.
            post({ type: "fused-embed-ai-tool-call", req, id: frame.id, name: frame.name, input: frame.input });
          },
        );
        if (result.finishReason === "cancelled") {
          // The Activity row's ✕ (not the frame's Stop): the relay closes
          // the stream as ok with no text. Not a completion the frame should
          // apply — an error it shows and the user retries.
          post({
            type: "fused-embed-ai-done",
            req,
            ok: false,
            error: { type: "cancelled", message: "Cancelled in Fused Render" },
          });
          return;
        }
        post({
          type: "fused-embed-ai-done",
          req,
          ok: true,
          usage: result.usage ?? null,
          warnings: result.warnings ?? [],
        });
      } catch (e) {
        // The frame asked for the stop: it already knows; nothing to say.
        if (controller.signal.aborted) return;
        const err = e as AiStreamError;
        post({
          type: "fused-embed-ai-done",
          req,
          ok: false,
          error: { type: err.type ?? "ai_error", message: err.message || "AI request failed" },
        });
      } finally {
        // Owner-guarded like the controller: a replacement run under the
        // same `req` may already hold the map's entries.
        if (aiRunsRef.current.get(req) === controller) {
          aiRunsRef.current.delete(req);
          aiTurnsRef.current.delete(req);
        }
      }
    },
    [sendAiModels],
  );
  const relayAiToolResult = useCallback(
    (req: string, id: string, content: string, isError: boolean) => {
      const turn = aiTurnsRef.current.get(req);
      if (!turn) return; // the run ended (or never had tools): nothing waits
      void postAiToolResult(turn, { id, content, isError }).catch(() => {
        // The turn closed between the frame and this answer (Stop, a
        // timeout): the bridge was already failed by the server.
      });
    },
    [],
  );
  const abortAi = useCallback((req: string) => {
    const controller = aiRunsRef.current.get(req);
    if (!controller) return;
    aiRunsRef.current.delete(req);
    controller.abort();
  }, []);
  const abortAllAi = useCallback(() => {
    for (const controller of aiRunsRef.current.values()) controller.abort();
    aiRunsRef.current.clear();
  }, []);
  // This page going away takes every run with it: nobody is left to read.
  useEffect(() => () => abortAllAi(), [abortAllAi]);

  // The delta leg: disk moved → fetch diff(disk, what the frame holds) → post
  // it to the frame. One relay at a time, in order, through a promise chain
  // (a full state must not overtake the delta cut before it). A held or busy
  // answer is retried on a timer; the frame's hello asks for a full state.
  const deltaChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastDeltaRevRef = useRef<number | null>(null);
  // A full state was sent to heal a refused delta and no delta has been
  // applied since: a second refusal does not heal again (no loop).
  const deltaHealRef = useRef(false);
  // Nodes a posted delta removes because their file was deleted on disk
  // (sync-notices), by rev: announced on the frame's applied ack, minus the
  // ones it skipped. A few revs at most are ever in flight.
  const removalsByRevRef = useRef(new Map<number, Removal[]>());
  const relayDelta = useCallback(
    (full: boolean) => {
      deltaChainRef.current = deltaChainRef.current.then(async () => {
        const started = Date.now();
        for (;;) {
          try {
            const delta = await getDelta(env, name, full, frameId);
            if (delta.held !== undefined) {
              if (Date.now() - started > DELTA_RETRY_WINDOW_MS) return;
              await new Promise((r) => window.setTimeout(r, DELTA_RETRY_MS));
              continue;
            }
            // Assigned, not max'd: the counter is per watcher and starts
            // over with a new one (see the effect below).
            lastDeltaRevRef.current = delta.rev;
            const ops = delta.ops ?? [];
            // Nothing to apply against a known base: the server moved its
            // picture itself; nothing to post.
            if (!delta.full && ops.length === 0) return;
            const frame = frameRef.current;
            const origin = baseOriginRef.current;
            if (!frame?.contentWindow || !origin) {
              // No frame to tell: drop the cut, unacked. The frame's hello
              // asks for a full state whatever the server thinks it holds,
              // and a refusal here would paint the strip red ("the workbench
              // refused the delta") for a frame that was simply not there.
              return;
            }
            frame.contentWindow.postMessage(
              {
                type: "fused-embed-delta",
                rev: delta.rev,
                base_rev: delta.base_rev ?? null,
                full: Boolean(delta.full),
                ops,
                // What the host had applied of the frame's snapshots when it
                // cut this delta: the frame keeps its own later changes.
                gen: delta.gen ?? null,
                seq: delta.seq ?? null,
              },
              origin,
            );
            const removed = fileDeletedRemovals(ops);
            if (removed.length) {
              const byRev = removalsByRevRef.current;
              byRev.set(delta.rev, removed);
              for (const old of [...byRev.keys()].sort((a, b) => a - b).slice(0, -16)) byRev.delete(old);
            }
            return;
          } catch (e) {
            const status = (e as { status?: number }).status;
            // A full state is asked once (a hello, a heal on `embed_heal_seq`)
            // and nothing re-asks it if it is lost: any failure retries
            // within the window, not only a busy clone.
            if ((status === 409 || full) && Date.now() - started <= DELTA_RETRY_WINDOW_MS) {
              await new Promise((r) => window.setTimeout(r, DELTA_RETRY_MS));
              continue;
            }
            return;
          }
        }
      });
    },
    [env, name],
  );
  const watcherEpochRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const rev = sync?.disk_rev;
    if (typeof rev !== "number") return;
    const epoch = sync?.watcher_epoch ?? null;
    if (lastDeltaRevRef.current === null) {
      // First sight of the counter: nothing to diff against yet. The frame's
      // hello (after it hydrates) asks for the full state.
      lastDeltaRevRef.current = rev;
      watcherEpochRef.current = epoch;
      return;
    }
    if (epoch !== watcherEpochRef.current || rev < lastDeltaRevRef.current) {
      // A DIFFERENT watcher (a stop/start, a server restart; none at all
      // reads null and 0). It counts from 0 again — possibly landing on the
      // very number the old one left — and knows nothing of the frame, while
      // its disk may have moved meanwhile: ask now (it answers with a full
      // state) instead of waiting for its counter to pass the old mark. At 0
      // there is no watcher to ask (or one that has not looked yet); the
      // next counter move is asked here.
      watcherEpochRef.current = epoch;
      lastDeltaRevRef.current = rev;
      if (rev === 0) return;
    } else if (rev === lastDeltaRevRef.current) {
      return;
    }
    relayDelta(false);
  }, [sync?.disk_rev, sync?.watcher_epoch, relayDelta]);

  // The server saw the frame skip the same nodes delta after delta with no
  // edit of its own posted (`embed_heal_seq` moves once per such streak):
  // send it a full state, as a hello would. Per watcher, like the counter
  // above; the first sight of a watcher's value is a baseline, not a move.
  const healMarkRef = useRef<HealMark | null>(null);
  useEffect(() => {
    const { heal, mark } = healWanted(healMarkRef.current, sync?.watcher_epoch ?? null, sync?.embed_heal_seq);
    healMarkRef.current = mark;
    if (heal) relayDelta(true);
  }, [sync?.embed_heal_seq, sync?.watcher_epoch, relayDelta]);

  // The node this page currently shows, readable from the message handler
  // without re-subscribing it on every selection.
  const nodeRef = useRef<NodeSel | null>(node);
  nodeRef.current = node;
  // A legacy open-code for a node not yet shown: the pane opens only once
  // the workbench's selection echo has set that node (a refused select
  // changes nothing).
  const pendingOpenRef = useRef<string | null>(null);

  // A HOP ONTO THIS CANVAS WHILE IT IS MOUNTED — the Tasks page's door on
  // another node of the canvas the reader is already on, a notification —
  // changes the URL and nothing else: App.tsx keys this component on (env,
  // name) alone, so `nodeFromUrl` never re-runs and the new `?node=` +
  // `session_id` would go unread. The router announces every push on
  // NAV_EVENT (the node effect's own replaceState writes never do), so re-read
  // them there: select the node in the workbench, remember the session under
  // it and reboot the pane; the same node with a new session reboots alone.
  // A hop to the bare canvas page deselects, and `navHopRef` keeps the node
  // effect from clearing the `session_id` that hop carries for the canvas
  // chat, which reads it off the URL as it mounts.
  const navHopRef = useRef(false);
  useEffect(() => {
    const onNav = () => {
      // Every push announces here, including the ones that LEAVE: the hop
      // to another canvas, or to /tasks, reaches this still-mounted instance
      // first. Only this canvas's own URL is ours to read — otherwise B's
      // session would be filed under A's node of the same name, and the old
      // frame told to deselect on the way out.
      const here = canvasNameFromPath(window.location.pathname);
      if (!here || here.env !== env || here.name !== name) return;
      const next = nodeFromUrl();
      // The pane's wish and the view ask, read before the ask is taken off
      // the URL (a tag's hop never opens a shut pane: `sideOpenFromUrl`).
      const sideWish = sideOpenFromUrl();
      const focus = takeFocusFromUrl();
      // A URL naming no node states the pane's own shut/open (`side=off`,
      // sideOpenFromUrl); one naming a node asks to see its pane (below).
      if (!next) {
        setSideOpen(sideWish);
      }
      const had = next ? nodeSessions.get(nodeSessionKey(env, name, next.file)) : undefined;
      const sid = next ? seedNodeSessionFromUrl(env, name, next) : null;
      const cur = nodeRef.current;
      // The hop's own view ask (`focus=`, the place tags from another
      // page): spent now, with the frame up — else on its hello.
      const spendFocus = () => {
        if (!focus) return;
        if (focus === "view") return;
        if (!frameUpRef.current) {
          bootFocusRef.current = focus;
          return;
        }
        selectFromTagRef.current?.(focus === "node" && next ? next.udfName : null);
      };
      if (!next) {
        if (!cur) {
          // Already on the canvas chat: a URL naming a session it did not
          // mount on — another one, or none after Back — remounts it; the
          // mount reads `session_id` off the URL as it is now.
          const want = new URLSearchParams(window.location.search).get("session_id");
          if (want !== canvasChatSidRef.current) {
            canvasChatSidRef.current = want;
            setCanvasChatSeq((n) => n + 1);
          }
          spendFocus();
          return;
        }
        canvasChatSidRef.current = new URLSearchParams(window.location.search).get("session_id");
        navHopRef.current = true;
        // A chat's door (a task's, the rail's — the session alone on the
        // URL) shows it in the canvas pane and leaves the workbench's
        // selection ALONE (owner, 2026-11-06: "opening and closing a task
        // shouldn't select or deselect a node; only the tag selects, only
        // back-to-chats deselects").
        setNode(null);
        spendFocus();
        return;
      }
      // A link naming a node is a request to see its pane: a shut one opens
      // — unless it is a tag's hop (`focus`), a view move that leaves the
      // pane as it was.
      setSideOpen(focus ? sideWish : true);
      if (cur && cur.file === next.file) {
        // The same node: a session the pane is not on reboots it. Read off
        // the FRAME itself, not the map alone (owner, 2026-11-06: "← Chats"
        // in the node pane, then the same task from the rail, landed on the
        // pane's home): the frame's own moves can outrun the mirror.
        let live: string | null | undefined;
        const frameEl = document.querySelector<HTMLIFrameElement>(".canvas-node-file iframe");
        try {
          const fw = frameEl?.contentWindow;
          live = fw ? new URLSearchParams(fw.location.search).get("session_id") : undefined;
        } catch {
          live = undefined;
        }
        if (sid && live !== undefined && live !== sid && frameEl) {
          // The frame moved off the session its src names: a src React
          // would set again is the same string, so no reload comes of it —
          // the frame is sent back to the chat by hand.
          try {
            const target = new URL(frameEl.src);
            target.searchParams.set("session_id", sid);
            frameEl.contentWindow?.location.replace(target.href);
          } catch {
            setNodeBootSeq((n) => n + 1);
          }
        } else if (sid && sid !== had) setNodeBootSeq((n) => n + 1);
        spendFocus();
        return;
      }
      // Marked as a hop so the node effect leaves the `session_id` the link
      // carries on the URL: the pane boots off the seeded map either way,
      // but the address should still restore the task's session on reload.
      // The node is the PANE's: the workbench is not told to select it, and
      // nothing zooms — the node's tag does that (2026-11-06).
      navHopRef.current = true;
      setNodeBootSeq((n) => n + 1);
      setNode(next);
      spendFocus();
    };
    // THE CHAT MOVING ON BY ITSELF keeps `canvasChatSidRef` honest (owner,
    // 2026-11-06: "on Recent chats, open a task from the bottom window, click
    // Open — nothing happens"): the canvas chat's own moves — "← Chats", a
    // new chat, a session landing on a brand-new chat — rewrite the URL with
    // replaceState and announce `fused:urlchange`, no nav event; the ref
    // kept the session the chat had left, and a hop back onto that very
    // session read as "already there" and remounted nothing. Deferred a
    // tick: a PUSH announces `fused:urlchange` first and the nav event
    // right after (main.tsx, router `navigateUrl`), and `onNav` must read
    // the ref as it was. Only the canvas chat's URL: a node's is its frame's.
    let sync = 0;
    const onUrl = () => {
      window.clearTimeout(sync);
      sync = window.setTimeout(() => {
        const here = canvasNameFromPath(window.location.pathname);
        if (!here || here.env !== env || here.name !== name) return;
        if (nodeFromUrl() || nodeRef.current) return;
        const was = canvasChatSidRef.current;
        canvasChatSidRef.current = new URLSearchParams(window.location.search).get("session_id");
        // The chat went home by itself ("← Chats"): the one control that
        // deselects the workbench's node (owner, 2026-11-06).
        if (was && !canvasChatSidRef.current && wbSelRef.current) {
          keepPaneRef.current = { udfName: null, until: performance.now() + KEEP_PANE_MS };
          askSelect(null);
        }
      }, 0);
    };
    // Back / Forward move the URL without a push: `popstate`, which the
    // router does not re-announce, lands on this same reader.
    window.addEventListener(NAV_EVENT, onNav);
    window.addEventListener("popstate", onNav);
    window.addEventListener("fused:urlchange", onUrl);
    return () => {
      window.clearTimeout(sync);
      window.removeEventListener(NAV_EVENT, onNav);
      window.removeEventListener("popstate", onNav);
      window.removeEventListener("fused:urlchange", onUrl);
    };
  }, [env, name, sendSelect]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== baseOriginRef.current) return;
      const type = event.data?.type;
      if (type === "fused-embed-auth-ready" || type === "fused-embed-auth-refresh") {
        // From THE workbench frame only, like every message below.
        if (event.source !== frameRef.current?.contentWindow) return;
        void seedToken();
        if (type === "fused-embed-auth-ready") {
          sendHostFocus();
          sendCodePanelState();
          setRepostSeq((n) => n + 1); // a fresh frame has no sync state yet
        }
        // Restore the node this page is on (a reload, or a frame that
        // reloaded): the workbench answers with a selection message, which is
        // what keeps the two sides in step — see the handler below. Sent for
        // NO node too: the page is the owner of what the right pane is about,
        // and a frame left to its own default (UDF #0 on hydration) would
        // announce that node and move the pane off the canvas chat — the
        // Tasks door on a canvas-level task landed on the task's session and
        // then lost it to the first node's file (Akshil, 2026-10-27).
        if (type === "fused-embed-auth-ready") {
          // A fresh document: down until its next hello (the selection gate
          // below), whether or not the src changed.
          if (frameUpRef.current) setGhostLoad((n) => n + 1);
          frameUpRef.current = false;
          setFrameUp(false);
          const kept = pendingSelectRef.current;
          // The workbench's own last selection, not the pane's node
          // (2026-11-06; `wbSelRef`).
          sendSelect(kept ? kept.udfName : wbSelRef.current?.udfName ?? null);
        }
      }
      if (type === "fused-embed-snapshot") {
        // From THE workbench frame only: it writes the clone (FP-10).
        if (event.source !== frameRef.current?.contentWindow) return;
        const { gen, seq, body } = (event.data ?? {}) as {
          gen?: unknown; seq?: unknown; body?: unknown;
        };
        if (typeof gen !== "number" || typeof seq !== "number" || !body || typeof body !== "object") return;
        relayTicketRef.current += 1;
        const qid = enqueueRelay(gen, seq);
        chainRelay(() => relaySnapshot(qid, gen, seq, body as Record<string, unknown>));
      }
      if (type === "fused-embed-rename") {
        // The rename hint: posted the moment a UDF is renamed, before any
        // snapshot carries the new name, so disk follows the name (file, row,
        // edges) instead of reading the next snapshot as delete + add.
        if (event.source !== frameRef.current?.contentWindow) return;
        const { gen, seq, from, to, file_from, file_to } = (event.data ?? {}) as {
          gen?: unknown; seq?: unknown; from?: unknown; to?: unknown;
          file_from?: unknown; file_to?: unknown;
        };
        if (typeof gen !== "number" || typeof seq !== "number") return;
        if (typeof from !== "string" || typeof to !== "string" || !from || !to) return;
        relayTicketRef.current += 1;
        const qid = enqueueRelay(gen, seq);
        chainRelay(() =>
          relaySnapshot(qid, gen, seq, null, {
            from,
            to,
            file_from: typeof file_from === "string" ? file_from : null,
            file_to: typeof file_to === "string" ? file_to : null,
          }),
        );
      }
      if (type === "fused-embed-body") {
        // From THE workbench frame only, like the snapshot: it writes a file.
        if (event.source !== frameRef.current?.contentWindow) return;
        const { seq, name: node, file, base_hash, text } = (event.data ?? {}) as {
          seq?: unknown; name?: unknown; file?: unknown; base_hash?: unknown; text?: unknown;
        };
        if (typeof seq !== "number" || typeof node !== "string" || !node) return;
        if (typeof file !== "string" || typeof base_hash !== "string" || typeof text !== "string") return;
        const body = { node, file, base_hash, text };
        chainRelay(() => relayBody(seq, body));
      }
      if (type === "fused-embed-ai") {
        // From THE workbench frame only: it spends this Mac's agent logins.
        if (event.source !== frameRef.current?.contentWindow) return;
        const { req, model, systemPrompt, prompt, effort, tools } = (event.data ?? {}) as {
          req?: unknown; model?: unknown; systemPrompt?: unknown; prompt?: unknown; effort?: unknown;
          tools?: unknown;
        };
        if (typeof req !== "string" || !req || typeof model !== "string" || !model) return;
        if (typeof prompt !== "string" || !prompt.trim()) return;
        void relayAi(
          req,
          model,
          typeof systemPrompt === "string" ? systemPrompt : "",
          prompt,
          typeof effort === "string" && effort ? effort : undefined,
          Array.isArray(tools) ? (tools as AiToolDefinition[]) : undefined,
        );
      }
      if (type === "fused-embed-ai-tool-result") {
        if (event.source !== frameRef.current?.contentWindow) return;
        const { req, id, content, isError } = (event.data ?? {}) as {
          req?: unknown; id?: unknown; content?: unknown; isError?: unknown;
        };
        if (typeof req !== "string" || !req || typeof id !== "string" || !id) return;
        relayAiToolResult(req, id, typeof content === "string" ? content : JSON.stringify(content ?? ""), !!isError);
      }
      if (type === "fused-embed-ai-abort") {
        if (event.source !== frameRef.current?.contentWindow) return;
        const req = event.data?.req;
        if (typeof req === "string" && req) abortAi(req);
      }
      if (type === "fused-embed-capture-done") {
        // From THE workbench frame only: a same-origin window that guessed
        // the pending `req` must not settle it with its own picture.
        if (event.source !== frameRef.current?.contentWindow) return;
        const { req, ok, error, blob, rects } = (event.data ?? {}) as {
          req?: unknown; ok?: unknown; error?: unknown; blob?: unknown; rects?: unknown;
        };
        // The fast road's measurement, matched to its own req (negative).
        if (rectsPendingRef.current && req === rectsPendingRef.current.req) {
          const r = rects as { canvas?: unknown; udf?: unknown; udfReason?: unknown } | null | undefined;
          const box = (v: unknown): ShotRect | null => {
            const o = v as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | null;
            return o && [o.x, o.y, o.w, o.h].every((n) => typeof n === "number" && Number.isFinite(n))
              ? { x: o.x as number, y: o.y as number, w: o.w as number, h: o.h as number }
              : null;
          };
          rectsPendingRef.current.resolve(
            ok === true && r && typeof r === "object"
              ? {
                  canvas: box(r.canvas),
                  udf: box(r.udf),
                  ...(typeof r.udfReason === "string" ? { udfReason: r.udfReason } : {}),
                }
              : null,
          );
          return;
        }
        // Only the answer to OUR request: a stale one (after the timer gave
        // up) must not settle a later request.
        if (!shotPendingRef.current || req !== shotPendingRef.current.req) return;
        if (ok === true && blob instanceof Blob) settleShot({ ok: true, blob });
        else {
          settleShot({
            ok: false,
            error: typeof error === "string" ? error : "the workbench sent no picture",
          });
        }
      }
      if (type === "fused-embed-node-at-done") {
        // From THE workbench frame only, for a req still out.
        if (event.source !== frameRef.current?.contentWindow) return;
        nodeAtRef.current?.answer(event.data);
        return;
      }
      if (type === "fused-embed-hello") {
        // From THE workbench frame only: a same-origin window's hello must
        // not mark the frame up, nor say what it can capture.
        if (event.source !== frameRef.current?.contentWindow) return;
        frameUpRef.current = true;
        setFrameUp(true);
        // What this build can capture (`capture: ["canvas","udf","rects"]`
        // from the workbench's `postEmbedHello`); a hello without the list is
        // a build from before the question existed.
        const abilities = (event.data as { capture?: unknown }).capture;
        rectsSilentRef.current = !(Array.isArray(abilities) && abilities.includes("rects"));
        // …and whether it answers "which node is at this point" (D1574).
        nodeAtRef.current?.hello(event.data);
        const waiters = frameUpWaitersRef.current;
        frameUpWaitersRef.current = [];
        for (const wake of waiters) wake();
        // The frame (re)hydrated from the server: bring it to disk with a
        // full state, whatever the server thought it held before.
        relayDelta(true);
        sendHostFocus();
        sendCodePanelState();
        sendAiModels();
        setRepostSeq((n) => n + 1);
        // Once more now that the canvas is there to select in: an older
        // workbench picks its first UDF on hydration, and this puts it back
        // on what the workbench held (`wbSelRef`) — or nothing: the page's
        // own node is the PANE's, and the URL that named it asked for its
        // chat, not its selection (2026-11-06). A current workbench already
        // settled on the replay it was holding, and a repeat is a no-op
        // there. A chip press that came before the frame (`selectFromRail`)
        // is spent here, and so is the URL's own view ask (`bootFocusRef`:
        // the place tags' `focus=node` selects the page's node after all,
        // `focus=canvas` fits the whole canvas).
        const kept = pendingSelectRef.current;
        pendingSelectRef.current = null;
        const focus = bootFocusRef.current;
        bootFocusRef.current = null;
        const ask = kept
          ? kept.udfName
          : focus === "node" && nodeRef.current
            ? nodeRef.current.udfName
            : focus === "canvas"
              ? null
              : wbSelRef.current?.udfName ?? null;
        helloAtRef.current = performance.now();
        helloAskedRef.current = ask;
        // A kept DESELECT is a view move (the Canvas tag's): its echo leaves
        // the pane alone; a kept node ask is followed by the pane (Bugbot
        // on #2167). The fit goes only with a canvas ask.
        if (kept && kept.udfName === null) keepPaneRef.current = { udfName: null, until: performance.now() + KEEP_PANE_MS };
        sendSelect(ask);
        if (ask === null && (focus === "canvas" || pendingFitRef.current)) sendFit();
        pendingFitRef.current = false;
      }
      if (type === "fused-embed-delta-applied" || type === "fused-embed-delta-rejected") {
        // The ack moves the server's picture of THIS frame: only it may send one.
        if (event.source !== frameRef.current?.contentWindow) return;
        const rev = event.data?.rev;
        if (typeof rev !== "number") return;
        // Through the SNAPSHOT chain, not fire-and-forget: the frame posts a
        // snapshot before it applies a delta, and the server adopts the
        // acked reading as "what the frame holds". An ack that overtook that
        // snapshot (the snapshot route answers busy while a force pull or a
        // pause holds the clone; the ack route waits for it) would make the server
        // read a node the delta added as one the snapshot deleted.
        const ok = type === "fused-embed-delta-applied";
        const said = event.data?.reason;
        const reason = ok ? undefined : typeof said === "string" ? said : "refused";
        // A frame still booting refuses every delta ("not hydrated yet"):
        // its hello asks for the full state once it hydrates, so that is
        // no error and needs no heal (the server ignores the reason too).
        const booting = reason === "not hydrated yet";
        if (ok) deltaHealRef.current = false;
        const skippedRaw = event.data?.skipped;
        const skipped = Array.isArray(skippedRaw)
          ? skippedRaw.filter((n: unknown): n is string => typeof n === "string")
          : undefined;
        const removed = removalsByRevRef.current.get(rev);
        removalsByRevRef.current.delete(rev);
        if (ok && removed) {
          const notice = removalNotice(removed.filter((r) => !skipped?.includes(r.name)));
          if (notice) notify(namedNotice(notice, noticeCanvas(name)));
        }
        relayChainRef.current = relayChainRef.current.then(() =>
          ackDelta(env, name, rev, ok, reason, skipped, frameId).then(() => undefined, () => undefined),
        );
        // A REAL refusal: the server has dropped its picture of the frame
        // and marks the leg red. Send a full state once, right away, so the
        // error heals itself — once only: a full state refused again stays
        // red (until the next applied delta) rather than looping.
        if (!ok && !booting && !deltaHealRef.current) {
          deltaHealRef.current = true;
          relayChainRef.current = relayChainRef.current.then(() => relayDelta(true));
        }
      }
      if (type === "fused-embed-selection") {
        if (event.source !== frameRef.current?.contentWindow) return;
        // Before its first hello the frame has not hydrated: what it holds
        // selected is the shell's boot default (`udf_1`), not a node of this
        // canvas, and following it opened that file's pane over the chat the
        // page opened on and dropped the task's `session_id` off the URL.
        // The frame posts its settled selection once it has hydrated.
        if (!frameUpRef.current) return;
        const udfName = event.data?.udfName;
        // The pane follows a CHANGE of selection only (`wbSelRef`): the
        // embed re-posts its selection after every delta it applies
        // (endEmbedRehydrate), and the pane may be on a chat the canvas
        // did not select — a task's door (2026-11-06). A place tag's own
        // ask moves the view alone (`keepPaneUntilRef`).
        const was = wbSelRef.current;
        const now = performance.now();
        const asked = keepPaneRef.current;
        const named = typeof udfName === "string" && udfName ? udfName : null;
        // The ask's own echo only: a different node within the window is
        // the reader's press, and the pane follows it (reviewer).
        const keepPane = !!asked && now < asked.until && asked.udfName === named;
        if (keepPane) keepPaneRef.current = null;
        // An older workbench's boot pick, right after the hello (header).
        const bootPick = now - helloAtRef.current < HELLO_SETTLE_MS && named !== helloAskedRef.current && named !== null;
        if (typeof udfName === "string" && udfName) {
          const kind = event.data?.kind === "widget" ? "widget" : "udf";
          const stated = event.data?.file;
          const file =
            typeof stated === "string" && stated && !stated.includes("/")
              ? stated
              : `${udfName}.${kind === "widget" ? "json" : "py"}`;
          wbSelRef.current = { udfName, file };
          setWbSelFile(file);
          const tagged = tagSessionRef.current;
          if (tagged && tagged.udfName === udfName) {
            tagSessionRef.current = null;
            nodeSessions.set(nodeSessionKey(env, name, file), tagged.sessionId);
            setNodeBootSeq((n) => n + 1);
          }
          if ((was && was.udfName === udfName && was.file === file) || keepPane || bootPick) return;
          // The node already shown: nothing to do.
          const cur = nodeRef.current;
          if (cur && cur.udfName === udfName && cur.file !== file) {
            // The SAME node, whose file changed kind (Claude rewrote
            // `w.json` as `w.html`; the host rebuilt the node in the frame).
            // The pane is keyed by file, so it remounts on the new one: the
            // chat it was on — likely the very run that made the change —
            // comes along under the new key, or the pane would boot a fresh
            // chat while Claude's turn ran on invisibly.
            const sid = nodeSessions.get(nodeSessionKey(env, name, cur.file));
            if (sid) nodeSessions.set(nodeSessionKey(env, name, file), sid);
            setNode({ udfName, kind, file });
          } else if (!cur || cur.udfName !== udfName) {
            // Another node: its pane replaces this one.
            setNode({ udfName, kind, file });
          }
          if (pendingOpenRef.current === udfName) {
            pendingOpenRef.current = null;
            setSideOpen(true);
          }
        } else {
          pendingOpenRef.current = null;
          wbSelRef.current = null;
          setWbSelFile(null);
          // A repeat of "nothing selected" — or the Canvas tag's own
          // deselect — leaves the pane's chat where it is.
          if (!was || keepPane) return;
          // The canvas deselected (pane click, folder node, multi-select, or
          // the node is gone after a re-hydrate): follow it back to the
          // canvas chat. Owner call — the canvas is the one source of truth
          // for what the right pane is about.
          setNode(null);
        }
      }
      if (type === "fused-embed-open-code") {
        // A legacy workbench's node toolbar code button (header): show the
        // node's pane. The workbench frame's own window only, on top of the
        // origin check above.
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const udfName = event.data?.udfName;
        if (typeof udfName !== "string" || !udfName) return;
        // The pane already up on that node: the button is its "Hide".
        if (sidePanelStateRef.current.open && nodeRef.current?.udfName === udfName) {
          setSideOpen(false);
          return;
        }
        // Not the node shown: select it in the workbench, whose selection
        // echo (above) is what sets `node` — it alone states the node's kind
        // and file — and opens the pane then (`pendingOpenRef`).
        if (nodeRef.current?.udfName !== udfName) {
          pendingOpenRef.current = udfName;
          sendSelect(udfName);
          return;
        }
        setSideOpen(true);
        return;
      }
      if (type === "fused-embed-delete") {
        // The canvas menu's confirmed "Delete canvas" (header). The editor
        // frame's own window only.
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const reject = (reason: string) => {
          const origin = baseOriginRef.current;
          if (!origin) return;
          frameRef.current?.contentWindow?.postMessage(
            { type: "fused-embed-delete-rejected", reason },
            origin,
          );
        };
        if (event.data?.name !== name) {
          reject(`this window holds "${name}", not "${String(event.data?.name ?? "")}"`);
          return;
        }
        void deleteCanvas(env, name)
          .then(() => {
            // `replace`: Back must not land on the deleted canvas's editor.
            navigateUrl(catalogPath(env), { replace: true });
          })
          .catch((e) => {
            setError(`Delete canvas failed: ${(e as Error).message}`);
            reject((e as Error).message);
          });
        return;
      }
      if (type === "fused-embed-canvas-rename") {
        // The workbench's canvas title (header): open the host's rename
        // dialog. The editor frame's own window only, for this canvas only.
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        if (event.data?.name !== name) return;
        setRenameOpen(true);
        return;
      }
      if (type === "fused-embed-open-canvas") {
        // A canvas the frame created on the server (a zip upload; header):
        // clone it, arm its sync and move this window to it. The editor
        // frame's own window only. Another process owning the clone is no
        // reason to stay here: the workspace shows who owns it (as the list
        // page's own open does).
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const target = event.data?.name;
        if (typeof target !== "string" || !target) return;
        const reject = (reason: string) => {
          const origin = baseOriginRef.current;
          if (!origin) return;
          frameRef.current?.contentWindow?.postMessage(
            { type: "fused-embed-open-rejected", reason },
            origin,
          );
        };
        void cloneCanvas(env, target)
          .then(() => startSync(env, target).catch((e) => {
            if (!(e instanceof CanvasOwnedError)) throw e;
          }))
          .then(() => {
            navigateUrl(canvasWorkspacePath(env, target));
          })
          .catch((e) => {
            setError(`Open canvas failed: ${(e as Error).message}`);
            reject((e as Error).message);
          });
        return;
      }
      if (type === "fused-embed-open-side" || type === "fused-embed-close-side") {
        // An older workbench's right-edge chips (header). A close also drops
        // an open-code still waiting on its selection echo: the close wins.
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const open = type === "fused-embed-open-side";
        if (!open) pendingOpenRef.current = null;
        setSideOpen(open);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [seedToken, sendSelect, sendHostFocus, sendCodePanelState, sendAiModels, relaySnapshot, relayBody, relayAi, relayAiToolResult, abortAi, relayDelta, enqueueRelay, chainRelay, env, name, settleShot]);

  // The hosted editor's URL, for the sync strip's workbench link.
  const workbenchUrl =
    workbenchBase && handle
      ? `${workbenchBase}/workbench/${encodeURIComponent(handle)}/${encodeURIComponent(name)}`
      : null;

  // Mirror the node onto this page's URL so a reload lands on it, and drop the
  // chat ids whenever the chat CHANGES: `session_id`/`run` belong to whichever
  // chat the URL names (one ChatMount at a time, both on "url" params), and
  // canvas → node, node → canvas and node → node are all a different chat.
  // The previous chat's session is one click away in its own Recent list.
  //
  // Every transition clears, not only node → node: with canvas → node left
  // alone, the node sidebar's fresh ChatMount read the canvas chat's
  // `session_id` off the URL and RESUMED it — a folder session shown under a
  // node, which the node's Recent list (filed by the transcript's leading
  // app-state `entry`, which a folder chat never has) could not find again
  // after the next remount. The mount itself is exempt: a reload lands on
  // `?node=` + `session_id` together and must resume that node's chat.
  const prevNodeKeyRef = useRef<string | null>(null);
  const nodeEffectRanRef = useRef(false);
  useEffect(() => {
    const key = node ? node.file : null;
    const url = new URL(window.location.href);
    if (node) {
      url.searchParams.set("node", node.udfName);
      url.searchParams.set("node_file", node.file);
    } else {
      url.searchParams.delete("node");
      url.searchParams.delete("node_file");
    }
    // `node_tab` is from the days the pane had a Code tab: an old link's is
    // dropped.
    url.searchParams.delete("node_tab");
    if (nodeEffectRanRef.current && prevNodeKeyRef.current !== key && !navHopRef.current) {
      url.searchParams.delete("session_id");
      url.searchParams.delete("run");
    }
    navHopRef.current = false;
    nodeEffectRanRef.current = true;
    prevNodeKeyRef.current = key;
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, "", url);
    }
  }, [node]);

  // …and the right pane's shut state (`side=off`, see `sideOpenFromUrl`) —
  // and the shared flag with it, so the explorer and the app page open the
  // way this page was left (platform/lib/side-hidden).
  // Not from a workspace tab (WS-47): it draws no pane, so its `sideOpen` is
  // nobody's choice — and the flag is every other page's.
  useEffect(() => {
    if (IS_WS_FRAME) return;
    setSideHidden(!sideOpen);
    const url = new URL(window.location.href);
    if (sideOpen) url.searchParams.delete("side");
    else url.searchParams.set("side", SIDE_OFF);
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, "", url);
    }
  }, [sideOpen]);

  // After every push, tell the workbench's save chip it is published. This
  // names the UDFs it changed; the frame never reloads or re-fetches on it (the
  // delta leg above is how disk changes reach it).
  const lastPushSeqRef = useRef<number | null>(null);
  const pushSeqsRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (!sync?.watcher_epoch) return;
    const { push_seq: seq, push_changed_at: at = {} } = sync.legs.disk_to_server;
    const seqs = pushSeqsRef.current;
    const prev = seqs.get(sync.watcher_epoch) ?? (seqs.size ? 0 : seq);
    lastPushSeqRef.current = Math.max(prev, seq);
    seqs.set(sync.watcher_epoch, lastPushSeqRef.current);
    if (seq <= prev) return;
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    const changed = Object.keys(at).filter((n) => at[n] > prev && at[n] <= seq);
    frame.contentWindow.postMessage({ type: "fused-embed-pushed", push_seq: seq, changed }, origin);
  }, [sync?.legs.disk_to_server.push_seq, sync?.watcher_epoch]);

  // Self-heal: a state saying no watcher runs here (a server restart, a
  // stop) re-arms it through sync/start — which answers `owned` instead if
  // another process took the clone meanwhile. Throttled.
  const lastHealRef = useRef(0);
  const heal = useCallback(() => {
    if (Date.now() - lastHealRef.current < HEAL_MIN_INTERVAL_MS) return;
    lastHealRef.current = Date.now();
    void ensureSync().catch(() => undefined);
  }, [ensureSync]);
  useEffect(() => {
    if (sync && noWatcher(sync)) heal();
  }, [sync, heal]);

  // The sync state, live: WS /api/canvases/sync/events pushes a `state` on
  // every change — a disk_rev bump reaches the delta effect above at once —
  // and `log` events for the drawer. While the socket is down the page polls sync/state every
  // SYNC_POLL_MS and reconnects with backoff. Nothing runs while another
  // process owns the clone (or before sync/start has answered).
  const syncLive = !!dir && !owned;
  useEffect(() => {
    if (!syncLive) return;
    let closed = false;
    let sock: WebSocket | null = null;
    let retryTimer: number | null = null;
    let pollTimer: number | null = null;
    let retryMs = 0;
    let failures = 0;
    const pollOnce = () => {
      void getSyncState(env, name, frameId).then(
        (s) => {
          failures = 0;
          if (!closed) applyState(s);
        },
        () => {
          // A few misses in a row: treat it as a dropped watcher.
          failures += 1;
          if (!closed && failures >= FAILED_POLLS_BEFORE_RELEASE) {
            failures = 0;
            heal();
          }
        },
      );
    };
    // A background tab (WS-47) skips the fallback's ticks: nobody reads its
    // strip, and the socket's reconnect (never paused) brings the state — and
    // whatever moved meanwhile, `onopen` — the moment it is back. Shown again,
    // the next tick is at most SYNC_POLL_MS away.
    const pollTick = () => {
      if (!isTabHidden()) pollOnce();
    };
    const startPolling = () => {
      if (pollTimer === null) pollTimer = window.setInterval(pollTick, SYNC_POLL_MS);
    };
    const stopPolling = () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      pollTimer = null;
    };
    const scheduleReconnect = () => {
      if (closed || retryTimer !== null) return;
      retryMs = Math.min(WS_RETRY_MAX_MS, retryMs ? retryMs * 2 : WS_RETRY_MIN_MS);
      retryTimer = window.setTimeout(connect, retryMs);
    };
    const connect = () => {
      retryTimer = null;
      let s: WebSocket;
      try {
        s = new WebSocket(syncEventsUrl(env, name, frameId));
      } catch {
        startPolling();
        scheduleReconnect();
        return;
      }
      sock = s;
      s.onopen = () => {
        retryMs = 0;
        stopPolling();
        setLive(true);
        pollOnce(); // whatever moved while the socket was down
      };
      s.onmessage = (ev) => {
        let msg: unknown;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        const m = msg as { type?: unknown; state?: unknown; event?: unknown };
        if (m.type === "state" && m.state && typeof m.state === "object") {
          applyState(m.state as SyncState);
        } else if (m.type === "log" && m.event && typeof m.event === "object") {
          wsLogAtRef.current = Date.now();
          setLogEvents((buf) => mergeLogEvents(buf, [m.event as SyncLogEvent]));
        }
        // `ping` (heartbeat) and anything unknown: nothing to do.
      };
      // `error` is always followed by `close`, which does the bookkeeping.
      s.onerror = () => {};
      s.onclose = () => {
        if (sock === s) sock = null;
        if (closed) return;
        setLive(false);
        startPolling();
        scheduleReconnect();
      };
    };
    pollOnce(); // first paint does not wait for the socket
    connect();
    return () => {
      closed = true;
      stopPolling();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      sock?.close();
      setLive(false);
    };
  }, [syncLive, env, name, applyState, heal]);

  // The log ring restarts with a new watcher (its seqs count from 0 again):
  // drop the drawer's buffer when the epoch moves.
  const logEpochRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const epoch = sync?.watcher_epoch;
    if (epoch === undefined) return;
    if (logEpochRef.current !== undefined && logEpochRef.current !== epoch) setLogEvents([]);
    logEpochRef.current = epoch;
  }, [sync?.watcher_epoch]);

  // "Fix with Claude" reads `fix_active` — set server-side the instant a fix
  // spawns, cleared only by that run's own completion (D336 follow-up),
  // never guessed from transcript activity. It rides sync/state; the local
  // copy only bridges the click → next state gap (`onFix` sets it at once).
  const pushError = sync?.legs.disk_to_server.state === "error";
  // One per "✗" line of the CLI's detail (its validation errors); a push that
  // died some other way (a traceback) counts as one.
  const pushErrorCount = pushError
    ? Math.max(1, (sync?.error_detail ?? []).filter((l) => /^\s*✗/.test(l)).length)
    : 0;
  const pushBannerShown = pushError && pushDetailOpen;
  // Back to the default once a push lands, so the next failure starts the
  // same way; open while Claude works on it, so its state stays in view.
  useEffect(() => {
    if (!pushError) setPushDetailOpen(false);
    else if (fixActive || fixBusy) setPushDetailOpen(true);
  }, [pushError, fixActive, fixBusy]);
  const stateFixActive = sync?.fix_active;
  useEffect(() => {
    if (stateFixActive !== undefined) setFixActive(stateFixActive);
  }, [stateFixActive]);

  // The merged state to the workbench frame (`fused-embed-sync-state`, the
  // embed's save chip reads it). Exact targetOrigin, like every post.
  const postSyncState = useCallback((state: MergedSyncState) => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage({ type: "fused-embed-sync-state", state }, origin);
  }, []);
  const onLogEvents = useCallback((events: SyncLogEvent[]) => {
    setLogEvents((buf) => mergeLogEvents(buf, events));
  }, []);

  // Splitter drag: track the pointer over the whole window so the drag
  // survives entering the iframes (which would otherwise swallow mousemove —
  // pointer-events are disabled on both panes while dragging).
  useEffect(() => {
    if (!dragging) return;
    // The ratio is snapped to the seam's RENDERED position as the drag
    // starts, so the pane does not jump: the pane's floor (PANE_MIN_W) and
    // the canvas's flex-shrink can hold the seam left of the ratio `leftFrac`
    // names after a window shrink.
    //
    // NO PAN from here: the pane shares the row, so the drag resizes the
    // frame, and the workbench's own ResizeObserver keeps the canvas's
    // visible centre put, as it does for a window resize or its code pane.
    // A host pan on top of that moved the canvas twice (header:
    // fused-embed-pan).
    {
      const row = rowRef.current;
      const canvas = row?.firstElementChild as HTMLElement | null | undefined;
      const rowW = row?.getBoundingClientRect().width ?? 0;
      if (canvas && rowW > 0) {
        const actual = canvas.getBoundingClientRect().width / rowW;
        if (Math.abs(actual - leftFracRef.current) > 0.001) setLeftFrac(actual);
      }
    }
    const onMove = (e: MouseEvent) => {
      const row = rowRef.current;
      if (!row) return;
      const rect = row.getBoundingClientRect();
      // The rail standing past the pane (favourites on, rail-peek-lib
      // `railInset`): the pane ends at its edge, not the row's.
      const inset = railInset(row);
      // THE PANE'S FLOOR IS THE EXPLORER SIDEBAR'S (PANE_MIN_W): the
      // same chat, and below it the composer and the header clip. Dragged
      // past that floor by a hand's width the pane SHUTS — the explorer's
      // own gesture (SideChrome) — and the rail takes the edge. The canvas
      // keeps the explorer's content floor on its side.
      // On a row too narrow for both floors the pane's yields, as its
      // column's CSS floor does (`.canvas-workspace-pane`): the canvas keeps
      // CANVAS_MIN_W beside the pane and a standing rail.
      const paneFloor = Math.max(0, Math.min(PANE_MIN_W, rect.width - inset - CANVAS_MIN_W));
      const paneW = rect.right - inset - e.clientX;
      if (paneW < paneFloor - 60) {
        setDragging(false);
        setSideOpen(false);
        return;
      }
      const maxFrac = rect.width > 0 ? Math.max(0, (rect.width - inset - paneFloor) / rect.width) : 0.85;
      const minFrac = rect.width > 0 ? Math.min(maxFrac, CANVAS_MIN_W / rect.width) : 0.15;
      const frac = Math.min(maxFrac, Math.max(minFrac, (e.clientX - rect.left) / rect.width));
      setLeftFrac(frac);
    };
    const onUp = () => setDragging(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging]);

  // Right pane: the Claude chat over the local clone, chat-only — the chat's
  // own left preview would be a second canvas beside the live workbench. Shown
  // once the clone exists and the registry says a chat serves it.
  const chatHere = !!(dir && chatTpl);

  // PULLING THE RAIL'S EDGE OPENS THE PANE (ClaudeRail `onPullStart`): the
  // explorer's reopen edge, measured from the rail rather than the window
  // (platform/lib/panel-drag `reopenWidth`). Nothing happens for the first
  // OPEN_PULL px; past that the pane opens at its floor and then follows the
  // pointer, clamped between the floor and the canvas's own floor.
  //
  // CAPTURE ON documentElement, as SideReopenEdge does: the rail unmounts the
  // moment the pane opens, and capture on a detached element would end the
  // drag exactly when it starts being about a width. `html.side-reopening`
  // (preview.css) holds the cursor and makes every iframe inert meanwhile.
  const onRailPull = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const row = rowRef.current;
    if (!row) return;
    const root = document.documentElement;
    try {
      root.setPointerCapture(e.pointerId);
    } catch {
      /* no capture; the listeners below still see the gesture */
    }
    root.classList.add("side-reopening");
    let opened = false;
    // One pass of the pull at the pointer (rail-pull `railPullAt`). ONCE OPEN,
    // the rail may still stand past the pane (favourites on, rail-peek-lib
    // `railInset`) — the pane ends at its edge, as the seam's drag above
    // measures it; before the open the rail is what stands under the pointer,
    // and RAIL_W says so for the threshold alone.
    const pass = (ev: PointerEvent) => {
      const rect = row.getBoundingClientRect();
      const at = railPullAt(ev.clientX, opened, {
        right: rect.right,
        width: rect.width,
        inset: opened ? railInset(row) : 0,
        closedWidth: RAIL_W,
        paneMin: PANE_MIN_W,
        canvasMin: CANVAS_MIN_W,
      });
      if (!at) return;
      const { frac } = at;
      setLeftFrac(frac);
      // No pan, as the seam's drag: the frame resizes and the workbench
      // keeps its own centre.
      if (!opened) {
        opened = true;
        setSideOpen(true);
      }
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      pass(ev);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      // The opening pass could not know whether the rail stays beside the
      // pane it opened (it measured with no inset); a release with no move
      // after it settles the split against the rail as it now stands, as
      // SideChrome's `startSideReopenPull` does.
      if (opened) pass(ev);
      root.classList.remove("side-reopening");
      try {
        root.releasePointerCapture(e.pointerId);
      } catch {
        /* never captured */
      }
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerup", onUp);
      root.removeEventListener("pointercancel", onUp);
    };
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerup", onUp);
    root.addEventListener("pointercancel", onUp);
  }, []);

  // The rail's door (ClaudeRail `onOpen`) opens the pane as it is. A press
  // on one of the rail's chats is a NAVIGATION to that chat's Tasks-page door
  // (`onOpenChat`): the hop reader above already selects the node, seeds its
  // session and opens the pane, exactly as for a hop from the Tasks page. The
  // rail's + is not a door into the pane at all: it opens the New task card
  // over the canvas (ClaudeRail, 2026-10-28).
  const openFromRail = useCallback(() => setSideOpen(true), []);
  // THE RAIL'S + BESIDE THE OPEN PANE (ClaudeRail `onNewChat`): the pane's
  // home, a new chat's composer — the node's frame rebooted with no session
  // (its remembered one forgotten, `nodeSessions`), or the canvas chat
  // remounted with none on the URL, behind the composer's leave guard.
  // Already home: nothing to load (the rail focuses the composer).
  const paneHomeFromRail = () => {
    setSideOpen(true);
    if (node) {
      const key = nodeSessionKey(env, name, node.file);
      if (!nodeSessions.has(key)) return;
      nodeSessions.delete(key);
      const url = new URL(window.location.href);
      url.searchParams.delete("session_id");
      window.history.replaceState(window.history.state, "", url);
      setNodeBootSeq((n) => n + 1);
      return;
    }
    const home = paneHomeHref(window.location.href);
    if (home === null) return;
    void confirmLeave().then((ok) => {
      if (!ok) return;
      window.history.replaceState(window.history.state, "", home);
      canvasChatSidRef.current = null;
      setCanvasChatSeq((n) => n + 1);
    });
  };
  // THE RAIL'S DOORS (ClaudeRail `onOpenChat`). The New task card's Open is a
  // landing door onto the clone, or onto one node file in it (`paneLandingHop`):
  // that is THIS page's right pane on its new-chat composer, never the clone's
  // listing in the explorer (Akshil, 2026-11-30). The card's draft goes with
  // it: the canvas chat takes it in place (`held-draft-handoff`); a node's
  // frame is another document, so it is remounted and picks the node's newest
  // draft — the card's, written before the hop. Every other href navigates.
  const openChatFromRail = (href: string): Promise<boolean> => {
    const hop = dir ? paneLandingHop(href, dir) : null;
    if (!hop) return navigateUrl(href);
    setSideOpen(true);
    if (hop.file === null) {
      // The card was pressed on the whole canvas and a node's pane is up
      // since: back to the canvas chat, as the rail's canvas seat goes.
      if (node) {
        const url = new URL(window.location.href);
        for (const k of CHAT_PARAMS) url.searchParams.delete(k);
        window.history.replaceState(window.history.state, "", url);
        canvasChatSidRef.current = null;
        // A fresh mount, so a Fix run's `runId` is not handed to it again.
        setCanvasChatSeq((n) => n + 1);
        selectFromRail(null);
      } else paneHomeFromRail();
      return Promise.resolve(true);
    }
    nodeSessions.delete(nodeSessionKey(env, name, hop.file));
    const url = new URL(window.location.href);
    for (const k of CHAT_PARAMS) url.searchParams.delete(k);
    window.history.replaceState(window.history.state, "", url);
    nodeBootRef.current = null;
    if (node?.file === hop.file) {
      setNodeHomeSeq((n) => n + 1);
      return Promise.resolve(true);
    }
    // Another node than the pane's (the card keeps the place it was pressed
    // on): the PANE moves to it now, not on the workbench's echo — the
    // workbench may already hold that node selected (a task's door moved the
    // pane alone), and then no echo comes (Bugbot on #2545). The workbench is
    // asked to select it too, so the rail and the selection agree.
    const sel = nodeSelOf(hop.file);
    setNodeBootSeq((n) => n + 1);
    setNode(sel);
    askSelect(sel.udfName);
    return Promise.resolve(true);
  };
  // WHERE THE RAIL STANDS (claude-rail-lib `RailPlace`): this canvas, narrowed
  // to the node's file the WORKBENCH holds selected (`wbSelFile`) — not the
  // pane's node (owner, 2026-11-06: "filtering is based only on selection,
  // which happens when we click on the node or on a tag with the node's
  // name"; a task's door shows a chat and narrows nothing). Memoised: the
  // rail's seats derive from it.
  const railPlace = useMemo(
    () => ({ kind: "canvas" as const, env, name, dir, file: wbSelFile }),
    [env, name, dir, wbSelFile],
  );

  // Hand a fresh fix run to the chat: `run` goes on this page's own URL (the
  // chat's "url" params store reads it — the chat adopts the session and then
  // clears the param itself), and the key remount below makes the chat boot
  // and see it.
  useEffect(() => {
    if (!fixRunId) return;
    const url = new URL(window.location.href);
    url.searchParams.set("run", fixRunId);
    window.history.replaceState(window.history.state, "", url);
  }, [fixRunId]);

  const claudeOff = isBackendOff("claude");
  // IN A WORKSPACE TAB this page has no pane: the fix's chat is the window's
  // panel's (SPEC §56 WS-35) — the clone's chat attached to the run by its
  // `run` door param, as this page's own pane attaches by `runId`. With no
  // run known (a reload while the fix runs) the clone's Claude home lists it.
  const showFixInPanel = (runId: string | null) => {
    if (!dir) return;
    openInWorkspace(chatUrl(dir, "") + (runId ? "&run=" + encodeURIComponent(runId) : ""));
  };
  const fixPanelGateRef = useRef<HiddenGated | null>(null);
  useEffect(() => () => fixPanelGateRef.current?.cancel(), []);
  const onFix = async () => {
    setFixBusy(true);
    setFixError(null);
    setFixErrorFix(null);
    try {
      const { run_id } = await fixWithClaude(env, name);
      // THE READER LEFT WHILE THE REQUEST WAS OUT (CodeRabbit, PR #2242): the
      // fix is running either way and `fix_active` says so on the way back,
      // but everything below is about THIS page's chat — and the address it
      // edits would by now be another page's.
      const here = canvasNameFromPath(window.location.pathname);
      if (!here || here.env !== env || here.name !== name) return;
      // Don't wait for the next sync state to reflect that a fix is now
      // running: the gap would let a double-click through to a second POST
      // (the server answers it 409, a confusing thing to show right after a
      // successful click).
      setFixActive(true);
      // The fix runs on the CLONE (canvases.py spawns on the dir), so it is
      // the canvas chat's to show: leave the node, on both sides.
      if (nodeRef.current) {
        sendSelect(null);
        setNode(null);
      }
      // …and shown: the button now says "see chat →", so a shut pane opens.
      setSideOpen(true);
      // THE ADDRESS FIRST, like "← Chats" above: the fix is a NEW conversation,
      // and the chat remounts on the render that follows and reads the URL as
      // it is then. A `session_id` left there from the chat the reader had
      // open is another conversation's — boot would restore THAT transcript
      // and (rightly, `ResumeOptions.ownSession`) write the fix run off as not
      // its own, so the fix would run with nobody watching. `run` goes on in
      // the same write so the two can never disagree for a frame.
      // EVERY conversation param goes (`CHAT_PARAMS`, the pane-home door's own
      // list), not `session_id` alone: a `queued` leader left behind would have
      // the new chat adopt THAT entry's session, and a `backend` the last chat
      // named would label a Claude fix as another agent's.
      const fresh = new URL(window.location.href);
      for (const k of CHAT_PARAMS) fresh.searchParams.delete(k);
      fresh.searchParams.set("run", run_id);
      if (fresh.href !== window.location.href) window.history.replaceState(window.history.state, "", fresh);
      canvasChatSidRef.current = null;
      // WHICH MOUNT THE RUN IS FOR: the one this click makes. `canvasChatSeq`
      // moves on every later hop, and a mount made by one of those is some
      // other chat (see `runId` below).
      setFixChatSeq(canvasChatSeqRef.current);
      setFixRunId(run_id);
      // …beside THIS tab only (WS-47): a reader who switched tabs while the
      // request was out gets the fix's chat when this tab is next shown, not
      // over the page they went to.
      if (IS_WS_FRAME) {
        fixPanelGateRef.current?.cancel();
        fixPanelGateRef.current = pauseWhileHidden(() => showFixInPanel(run_id));
        fixPanelGateRef.current();
      }
    } catch (e) {
      setFixError((e as Error).message);
      setFixErrorFix(fixOf(e));
    } finally {
      setFixBusy(false);
    }
  };

  // The workbench frame loads only once THIS process's watcher runs on the
  // clone (sync/start answered): before that, and while another process owns
  // the clone, every snapshot it posted would meet a 409 and sit in the
  // relay's busy loop — the relay running in all but name.
  const frameSrc =
    baseUrl && handle && dir && !owned
      ? `${baseUrl}/workbench/${encodeURIComponent(handle)}/${encodeURIComponent(name)}?fused_embed_auth=1&fused_embed_v=3`
      : null;
  // A frame that reloads (new src) is down again until its next hello, and
  // the AI runs it had in flight have no reader left.
  useEffect(() => {
    // An address change under a frame that was up (whoami correcting a
    // remembered handle) is a new load: it gets a ghost of its own, counted
    // here because the auth-ready that follows finds the frame already down.
    if (frameUpRef.current) setGhostLoad((n) => n + 1);
    frameUpRef.current = false;
    setFrameUp(false);
    abortAllAi();
  }, [frameSrc, abortAllAi]);
  const ghostAt = ghostSrc(ghostView, ghostDir);
  const ghostOf = ghostFile(ghostDir);

  // No header bar (owner call): the workspace is the two panes, full height,
  // under ONE line — the sync strip (SyncStrip.tsx): the worst of the four
  // sync legs, "Published 12 s ago" when all is well, the Pull button when
  // the server moved, and the sync log drawer on click.
  const s2dState = sync?.legs.server_to_disk.state;

  const pushLeg = sync?.legs.disk_to_server;

  // The sync chrome, above the panes: the page's own errors (no handle,
  // sync/start failing), the strip, the drawer on click, the failed-push
  // banner.
  const chrome = (
    <>
      {error && <ErrorBanner fix={errorFix?.text === error ? errorFix.fix : null}>{error}</ErrorBanner>}
      {startError && !error && (
        <ErrorBanner>{`Could not start syncing this canvas (retrying): ${startError}`}</ErrorBanner>
      )}
      {/* Always up ("Connecting…" before the first state): it carries the
          way back to the listing, which must not wait on sync. */}
      <SyncStrip
        name={name}
        env={env}
        server={sync}
        queue={relayQueue}
        failure={relayFailure}
        owned={owned}
        live={live}
        open={drawerOpen}
        // No drawer to open before the first state: arming it now would pop
        // it unprompted when that state lands.
        onToggle={() => {
          if (sync || owned) setDrawerOpen((o) => !o);
        }}
        // Back to the environment this canvas lives in, not the default.
        onBack={() => navigateUrl(catalogPath(env))}
        workbenchUrl={workbenchUrl}
        explorerLink={dir ? spaLinkProps(dir, { isDir: true }) : null}
        pushErrors={
          pushError
            ? { count: pushErrorCount, open: pushDetailOpen, onToggle: () => setPushDetailOpen((o) => !o) }
            : null
        }
        pull={{
          busy: pullBusy,
          error: pullError,
          disabled: pullBusy || s2dState === "pulling" || pushLeg?.state === "pushing",
          onPull: () => void onPull(),
        }}
        publish={{ busy: publishBusy, error: publishError, onPublish: () => void onPublish() }}
      />
      {drawerOpen && (sync || owned) && (
        <SyncDrawer
          env={env}
          name={name}
          epoch={sync?.watcher_epoch ?? null}
          events={logEvents}
          wsLogAtRef={wsLogAtRef}
          onEvents={onLogEvents}
          hardPull={{
            busy: pullBusy,
            error: pullError,
            trashRoot: sync?.trash_root ?? null,
            agentLive: sync?.agent_live === true,
            lastBackup: pullBackup,
            // Also held while a snapshot relay is queued: applied after the
            // pull it would write the discarded canvas back (the server
            // fences such snapshots too; this keeps the common case clean).
            // NOT held for a live Claude session: the server lets a hard
            // pull through over one (the drawer warns and asks to type
            // "pull"), because a stuck session is one of the states this
            // door recovers from.
            disabled:
              !!owned ||
              !sync ||
              pullBusy ||
              relayQueue.length > 0 ||
              s2dState === "pulling" ||
              pushLeg?.state === "pushing",
            onPull: () => void onPull(true),
          }}
          onClose={() => setDrawerOpen(false)}
        />
      )}
      {pushBannerShown && pushLeg && sync && (
        // The disk_to_server leg's error, in full: the strip above carries
        // the one-line reason; this is the CLI's per-line detail and the
        // Fix with Claude door.
        <div
          style={{
            padding: "8px 12px",
            borderBottom: "1px solid rgba(220,60,60,0.35)",
            background: "rgba(220,60,60,0.08)",
            fontSize: 13,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <strong style={{ minWidth: 0, overflowWrap: "anywhere" }}>
              {pushLeg.reason ?? "Publishing failed"}
            </strong>
            {/* Claude's feature (D17): no door while Claude is switched off.
                In a workspace tab the fix's chat stands in the window's panel
                (WS-35), so the door stays and "see chat" opens it there. */}
            {!claudeOff && <button
              className="btn btn-primary"
              // In a tab, "see chat →" is a door: the panel shows it again.
              disabled={fixBusy || (fixActive && !(IS_WS_FRAME && dir))}
              onClick={() => (fixActive && IS_WS_FRAME ? showFixInPanel(fixRunId) : void onFix())}
              title="Start a Claude session on the local clone, primed with these errors"
            >
              {fixActive
                ? "Claude is on it — see chat →"
                : fixBusy
                  ? "Starting…"
                  : "Fix with Claude"}
            </button>}
            {fixError && <span style={{ color: "rgb(200,60,60)" }}>{fixError}</span>}
            {fixError && <FixButton fix={fixErrorFix} />}
            <span style={{ flex: 1 }} />
            <button
              className="btn"
              aria-label="Hide the push errors"
              title="Hide — the strip's error pill brings this back"
              onClick={() => setPushDetailOpen(false)}
            >
              ×
            </button>
          </div>
          {sync.error_detail?.length > 0 && (
            <pre
              style={{
                margin: "6px 0 0",
                maxHeight: 140,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                fontSize: 12,
                opacity: 0.85,
              }}
            >
              {sync.error_detail.join("\n")}
            </pre>
          )}
        </div>
      )}
    </>
  );

  // IN A WORKSPACE TAB the window's one rail stands instead (SPEC §56 WS-20):
  // this canvas says what its rail would show, as data — the + held for the
  // same two waits — and the host's node chip and place tags select HERE
  // (`WS_SELECT_NODE_EVENT`).
  useWorkspacePlace(
    IS_WS_FRAME
      ? {
          place: railPlace,
          newTask: {
            target: dir && node ? nodeFile(dir, node) : dir,
            waiting:
              dir === null
                ? "Loading the canvas…"
                : node && nodeFileOnDisk !== nodeFile(dir, node)
                  ? `Saving ${node.file}…`
                  : null,
            on: node?.udfName ?? null,
            where: { canvas: name, node: node?.udfName ?? null },
          },
          fileModes: null,
          canvasSelect: true,
        }
      : null,
  );
  useEffect(() => {
    if (!IS_WS_FRAME) return;
    const onSelect = (e: Event) => {
      const d = (e as CustomEvent<{ udfName?: unknown; sessionId?: unknown; tag?: unknown } | null>).detail;
      if (!d || typeof d !== "object") return;
      const udf = typeof d.udfName === "string" ? d.udfName : null;
      if (d.tag) selectFromTag(udf, typeof d.sessionId === "string" ? d.sessionId : null);
      else selectFromRail(udf);
    };
    window.addEventListener(WS_SELECT_NODE_EVENT, onSelect);
    return () => window.removeEventListener(WS_SELECT_NODE_EVENT, onSelect);
  }, [selectFromRail, selectFromTag]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minWidth: 0 }}>
      {chrome}
      {frameSrc && (
        <SyncFramePoster
          name={name}
          server={sync}
          queue={relayQueue}
          failure={relayFailure}
          repost={repostSeq}
          post={postSyncState}
        />
      )}
      <div
        ref={rowRef}
        // The canvas frame and the right pane share the row: the pane never
        // covers the workbench, so its header, chips and toolbars stay in
        // view whatever the pane's width.
        style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "row" }}
      >
        <div
          // The wrapper, not the iframe: a frame swallows pointer events, but
          // the wrapper's mouseenter still fires as the pointer crosses in.
          onMouseEnter={focusCanvasOnEnter}
          style={{
            // A shut pane leaves the row to the canvas; up, the seam's drag
            // sets the split (`leftFrac`).
            // `0 1`: the canvas yields when the window narrows under the
            // pane's floor (the pane column's minWidth below), never the
            // other way round.
            flex: !paneShown ? "1 1 auto" : `0 1 ${leftFrac * 100}%`,
            minWidth: 0,
            position: "relative",
            pointerEvents: dragging ? "none" : "auto",
          }}
        >
          {frameSrc ? (
            <iframe
              ref={frameRef}
              src={frameSrc}
              title={`Workbench: ${name}`}
              // Cross-origin frame: without this the workbench's
              // navigator.clipboard calls (Copy link, copy/paste UDFs) reject.
              allow="clipboard-read; clipboard-write"
              // The custom env's embed proxy admits this frame's load only
              // with the app's origin as its Referer (canvas_embed_proxy.py),
              // so the policy is spelled out here rather than inherited.
              referrerPolicy="origin"
              /* NO `data-fused-annotate-target` here on the canvas page itself,
                 deliberately: the canvas chat gets this frame as a getter
                 (`annotateTarget` below), and the explorer engine in the right
                 pane finds its own content frame by that attribute — a marked
                 workbench frame earlier in the DOM would win the query, a
                 cross-origin frame the file chat can neither read nor pin into.

                 IN A WORKSPACE TAB it IS marked (SPEC §56 WS-55): the tab draws
                 no right pane (`paneShown` is false in a workspace frame), so
                 there is no second query in this document for the mark to
                 win, and the window's panel chat reads it down through the
                 tab. The frame is cross-origin, so the chat takes the
                 subsystem's "xo" layout over it: point notes only, the overlay
                 in this tab's document over the frame's box. */
              data-fused-annotate-target={WS_ROLE === "tab" ? "" : undefined}
              style={{ width: "100%", height: "100%", border: 0 }}
            />
          ) : (
            !error &&
            (owned ? (
              <div style={{ padding: 16, opacity: 0.8, display: "grid", gap: 10, justifyItems: "start" }}>
                <p style={{ margin: 0 }}>
                  Another Fused process (pid {owned.pid}, port {owned.port}) is syncing this
                  canvas. Close it there and this page picks the canvas up on its own, or take
                  it over here.
                </p>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void takeOver()}
                    disabled={takingOver || forceQuitting}
                  >
                    {takingOver ? "Taking over…" : "Take over here"}
                  </button>
                  {forceQuitPid !== null && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void forceQuit()}
                      disabled={forceQuitting || takingOver}
                      title="Send that Fused process the ordinary quit signal (SIGTERM). It is a leftover of this app that no longer answers; nothing else is touched."
                    >
                      {forceQuitting ? "Quitting it…" : `Force quit that Fused (pid ${forceQuitPid})`}
                    </button>
                  )}
                </div>
                {takeoverError && (
                  <p role="alert" style={{ margin: 0, color: "var(--error, #d44)" }}>
                    {takeoverError}
                  </p>
                )}
              </div>
            ) : (
              <p style={{ padding: 16 }}>Loading workbench…</p>
            ))
          )}
          {ghostAt && ghostOf && !error && !owned && (
            // The canvas as its canvas.toml lays it out, until the workbench
            // has drawn it (canvas-ghost.ts). Keyed on the canvas and on the
            // frame's load count: each load starts its own.
            <CanvasGhost key={`${env}/${name}/${ghostLoad}`} src={ghostAt} file={ghostOf} up={frameUp} />
          )}
          {shotPhase && (
            // Over the frame, taking the pointer: see canvas-shot-scrim.ts.
            // `aria-busy` on the region the chat's seat also reports busy.
            <div className="canvas-shot-scrim" role="status" aria-live="polite" aria-busy="true">
              <div className="canvas-shot-scrim-card">
                <span className="canvas-shot-scrim-spinner" aria-hidden="true" />
                <p className="canvas-shot-scrim-label">{canvasShotScrimLabel(shotPhase)}</p>
                {!shotPhase.waitingForFrame && (
                  <p className="canvas-shot-scrim-hint">{CANVAS_SHOT_SCRIM_HINT}</p>
                )}
              </div>
            </div>
          )}
        </div>
        {paneShown && (
          <div
            // The right pane's column: the seam and the pane, the rest of
            // the row past the canvas's share. Its floor is
            // `.canvas-workspace-pane` (canvases.css): the chat's (see the
            // drag above) — a window resize that leaves the split under it
            // shrinks the canvas, not the chat — down to the canvas's own
            // floor, less a rail standing past the pane (favourites on), so
            // the canvas keeps CANVAS_MIN_W whatever stands at the edge.
            className="canvas-workspace-pane"
            style={{
              // Basis 0, not auto: the pane is what the canvas's share leaves.
              // With `auto` its basis was the chat's content width (a long
              // transcript is wide), and once the canvas could shrink too the
              // two split the squeeze — a drag to the floor stopped at ~580px.
              flex: "1 1 0px",
              display: "flex",
              flexDirection: "row",
              background: "var(--bg)",
            }}
          >
        <div
          // The explorer's preview/side seam, reused as-is: one hairline that
          // lights `--seam-hot` on hover and drag like every other draggable
          // seam in the app. It used to be a 6px grey band that turned blue
          // under the cursor — the only seam styled on its own.
          className={dragging ? "preview-side-divider dragging" : "preview-side-divider"}
          onMouseDown={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          title="Drag to resize"
        />
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            pointerEvents: dragging ? "none" : "auto",
          }}
        >
          {chatHere && dir && node ? (
            // A node is selected: the explorer's embed, open on the node's
            // file in its chat mode — per-file sessions and all, no header
            // strip (the workbench's own code pane is the code view). Keyed
            // per file so a node switch is a fresh open.
            <div
              key={nodeFile(dir, node) + "\0" + nodeHomeSeq}
              className="canvas-node-file"
              style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
            >
              {nodeFileReady === nodeFile(dir, node) ? (
                <iframe
                  className="preview-side-frame"
                  src={nodeBootSrc(nodeFile(dir, node), node.file)}
                  data-file={node.file}
                  onLoad={onNodeFrameLoad}
                  title={`${node.udfName} — Claude`}
                />
              ) : (
                <p style={{ padding: 16, opacity: 0.7 }}>Saving {node.file}…</p>
              )}
            </div>
          ) : chatHere && dir && !node ? (
            // key forces a REMOUNT when a fix run starts: the run id is read at
            // BOOT (the chat adopts the session and clears the param), so an
            // already-running chat has to be rebooted to see it — the "have to
            // reload the page to see the fix session" bug.
            //
            // `run` and `session_id` live on the `/canvases/<env>/<name>` URL, which is
            // why `paramsSource` is "url" and why the effect above writes `run`
            // there. It is also handed over directly as `runId`, so the mount
            // does not depend on that write having landed first.
            //
            // The annotate target is the SIBLING workbench iframe; the host
            // hands the element over. The mark stays on that iframe for PR3 to
            // read (below).
            <ChatMount
              onBreakout={breakoutOpener()}
              key={(fixRunId ?? "chat") + ":" + canvasChatSeq}
              file={dir}
              chatOnly
              paramsSource="url"
              // …ONLY WHILE THAT FIX IS RUNNING. `fixRunId` is kept (the key
              // above must not remount the chat the reader is watching), but a
              // finished fix handed to every later mount made each Recent-row
              // hop boot on a dead run and adopt ITS session over the chat just
              // opened (Sina, 2026-11-10: T004 opened wearing T006's header).
              // …AND ONLY TO THE MOUNT THE FIX CLICK MADE (`fixChatSeq`;
              // CodeRabbit, PR #2242): a new chat started from the rail while
              // the fix runs remounts with no session, and handed the run it
              // attached to the fix instead of opening empty.
              {...(fixRunId && fixActive && canvasChatSeq === fixChatSeq ? { runId: fixRunId } : {})}
              annotateTarget={() => frameRef.current}
              // THE HEAD'S PLACE TAGS (shell/claude-rail PlaceTags): this
              // canvas and the workbench's select — the Canvas tag deselects
              // everything and fits the canvas, a node's tag selects it.
              pageRoot={placeRoot(railPlace)}
              onSelectNode={selectFromTag}
              // The Screenshot seat photographs the canvas through the frame's
              // own capture (`requestCanvasShot`), not a cross-origin DOM walk.
              canvasShot={canvasShot}
              // The pane's close, at the chat's top row's left end.
              onHidePane={() => setSideOpen(false)}
              // A Recent row that is a FILE chat on one of this canvas's nodes
              // does not leave for the explorer: it opens that chat in the
              // node pane. Everything else hops as the chat always did.
              onNavigate={(url) => {
                const hop = nodeHopFromUrl(url, dir);
                if (!hop || !hop.sessionId) {
                  navigateUrl(url);
                  return;
                }
                // The chat resumes HERE, in the canvas pane (2026-11-06):
                // the node pane is the selected node's, and a Recent row
                // selects nothing.
                navigateUrl(canvasPagePath(env, name, { sessionId: hop.sessionId }));
              }}
            />
          ) : (
            !error && <p style={{ padding: 16 }}>Loading editor…</p>
          )}
        </div>
          </div>
        )}
        {!IS_WS_FRAME && (
          // The pane shut: the rail takes its edge (ClaudeRail.tsx) — the way
          // back in, plus Claude's state on this canvas, which is what the
          // pane was showing. It stands past the OPEN pane too, at the row's
          // right edge (`paneOpen`).
          <ClaudeRail
            paneOpen={sideOpen}
            place={railPlace}
            // The + makes a task on the clone — on the node's file under it
            // while a node is selected — said as the canvas and the node
            // (ClaudeRail `NewTaskSeed`); held until the clone exists and
            // the node's file is ON DISK (`nodeFileOnDisk`, not the pane's
            // own give-up `nodeFileReady`: a task on a file that is not
            // there is the #2015 bug) — and the probe never stops looking
            // (NODE_FILE_PROBE_SLOW_MS), so the + is never held for a file
            // that has landed (owner, 2026-11-06).
            newTask={{
              target: dir && node ? nodeFile(dir, node) : dir,
              waiting:
                dir === null
                  ? "Loading the canvas…"
                  : node && nodeFileOnDisk !== nodeFile(dir, node)
                    ? `Saving ${node.file}…`
                    : null,
              on: node?.udfName ?? null,
              where: { canvas: name, node: node?.udfName ?? null },
            }}
            // The chat the pane would open on: a node's is the one its frame
            // last sat on (`nodeSessions`, the node pane's boot source — the
            // page URL's `session_id` is cleared on every node switch); the
            // canvas chat's is the URL's.
            activeSessionId={
              node
                ? nodeSessions.get(nodeSessionKey(env, name, node.file)) ?? null
                : new URLSearchParams(window.location.search).get("session_id")
            }
            onOpenChat={openChatFromRail}
            // The card's node chip: the workbench selects the node (zooms to
            // it, shows its code); its selection echo sets `node` here.
            onSelectNode={selectFromRail}
            onTagSelect={selectFromTag}
            onOpen={openFromRail}
            onNewChat={paneHomeFromRail}
            onPullStart={onRailPull}
            onCardPinned={(on) => {
              railCardPinnedRef.current = on;
            }}
          />
        )}
      </div>
      <ShotViewer shot={hostViewing} paneNoun="canvas" onClose={() => setHostViewing(null)} />
      {renameOpen && (
        <RenameCanvasDialog env={env} name={name} onClose={() => setRenameOpen(false)} />
      )}
    </div>
  );
}
