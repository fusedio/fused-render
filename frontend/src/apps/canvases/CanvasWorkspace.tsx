// Canvas workspace (/canvases/<env>/<name>): the embedded live workbench
// under a sync status strip for the local clone. The page draws NO Claude pane
// and no Claude rail of its own: in a workspace tab the window's right panel
// and rail are Claude's (the page says where it stands, `useWorkspacePlace`),
// and any other document (an embed) is the canvas alone.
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
//            builds (share URLs): under a deployment's loopback proxy its
//            own origin is 127.0.0.1:<port>.
// The token is the CLI's own `fused login` JWT (GET /api/canvases/token) and
// is posted with an EXACT targetOrigin — never "*" — so it cannot leak to a
// frame that navigated elsewhere.
//
// Node selection (the node this page stands on, `node`): the same
// listener carries three more messages once the workbench is told this host
// speaks v2 or later (`fused_embed_v=3` on the frame URL — the flag also hides the
// workbench's own code editor, so an OLD host keeps that editor and an old
// WORKBENCH simply never sends a selection):
//   iframe → { type: "fused-embed-selection", udfName, backendId, kind }
//            on every change and once after ready; a null name (pane click,
//            folder node, multi-select) returns this page to the whole canvas
//            (owner call: the page follows the canvas)
//   parent → { type: "fused-embed-select", udfName }  (the rail's node chip,
//            the place tags; null deselects, so both sides agree)
//   parent → { type: "fused-embed-pushed", push_seq, changed }  after a push, for the
//            workbench's save chip ("Published"); it triggers no reload.
//   parent → { type: "fused-embed-open-comment", threadId }  the URL's
//            `comment=<thread id>` (api `CANVAS_COMMENT_PARAM`), spent once:
//            the workbench opens its comments drawer on that thread (an
//            older workbench ignores it).
//   iframe → { type: "fused-embed-canvas-rect", left, top, width, height }
//            where the canvas area (no code pane, no sidebars) sits in the
//            frame, on load and every resize: the starter composer floats
//            inside it (CanvasStarter).
//   iframe → { type: "fused-embed-open-code", udfName, backendId? }  LEGACY:
//            a workbench on the body channel (`caps: ["body"]`) toggles its
//            OWN code pane from the node toolbar's code button and never
//            posts this. This page has no pane and no Code tab, so from an
//            older workbench the message selects the node (fused-embed-select
//            when it is not the one the page stands on) — the nearest thing
//            the host has, rather than a dead button. Accepted only from the
//            workbench frame's own window.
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
//   parent → { type: "fused-embed-side-panel", open, code, width }  whether a
//            right pane is up here: never (`open: false`, `code: false`,
//            `width: 0`), on every frame load. A workbench on the body channel
//            draws its own pane and chips and ignores this; an older one
//            shows its expand chip, whose `fused-embed-open-side` this page
//            does not answer (there is no pane to open).
//   The workbench still accepts a `fused-embed-pan` { dx, dy } (made for
//   the overlay pane of #1867), but this page never sends it.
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
// nodes in place: camera, selection and results all survive. A frame that just hydrated says
//   iframe → { type: "fused-embed-hello" }
// and gets a full state (`full=1`). The frame's own edits never come back
// this way: after a snapshot lands the server re-reads disk as what the
// frame holds, so the diff is empty.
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
//     keystrokes out of the chat onto canvas hotkeys. Nor while the Claude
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
import { isBackendOff, useAgentBackends } from "@platform/lib/agent-backends";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addCurrentApp, onPrefsWrittenElsewhere } from "@platform/lib/api";
import { CURRENT_APPS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import type { CanvasShot, CanvasShotAnswer, CanvasShotBy, CanvasShotWhat } from "@apps/claude";
import { statPath } from "@platform/lib/api";
import { WS_SELECT_NODE_EVENT, holdTabClose, openInWorkspace, useWorkspacePlace, workspaceHost } from "@platform/lib/workspace-bridge";
import { TAB_VISIBILITY_EVENT, isPageHidden, isTabHidden, pauseWhileHidden, type HiddenGated } from "@platform/lib/pause-while-hidden";
import { chatUrl } from "@platform/lib/queue";
import { IS_WS_FRAME, WS_ROLE, NAV_EVENT, navigateUrl, spaLinkProps, viewUrlForFsPath } from "@platform/lib/router";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { fixOf, type FixId } from "@platform/lib/fixes";
import { FixButton } from "@platform/ui/FixButton";
import { CanvasGhost } from "./CanvasGhost";
import { ghostFile, ghostSrc } from "./canvas-ghost";
import { FRAME_BOX_ATTR, HERO_RELEASE_EVENT } from "./canvas-hero";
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
  HOSTED_ENVS,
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
  CANVAS_COMMENT_PARAM,
  CANVAS_FOCUS_PARAM,
  CANVAS_START_PARAM,
  commentThreadFromSearch,
  nodeAfterBareHop,
  type CanvasFocus,
} from "./api";
import { findHostAiModel, hostAiModels } from "./host-ai";
import { SyncDrawer } from "./SyncDrawer";
import { notify } from "@platform/lib/notifications";
import { fileDeletedRemovals, keptEditNotice, namedNotice, noticeOpensIn, removalNotice, type Removal } from "./sync-notices";
import { activeElementIsEditable, canvasHostFocused } from "./canvas-tab-focus";
import { RenameCanvasDialog } from "./RenameCanvasDialog";
import { CanvasStarter, type CanvasRect } from "./CanvasStarter";
import { isBackendEnabled } from "@platform/lib/agent-backends";
import { SyncFramePoster, SyncLegDots, SyncStrip } from "./SyncStrip";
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
import { captureSources } from "@platform/lib/capture-audio";
import { bundleName } from "@platform/lib/flavor";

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
// (debounce + relay, normally ~1–2 s). The node's probe waits for it this often,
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

/** How long after a place tag's ask the workbench's selection echo leaves
 *  the page's node alone (`keepPaneRef`): the echo lands within a
 *  frame or two; a second is room for a loaded Mac. */
const KEEP_PANE_MS = 1000;
/** How long after a hello an echo naming a node the page did not ask for
 *  reads as an older workbench's boot pick (header `helloAtRef`). */
const HELLO_SETTLE_MS = 1500;

/** THE VIEW ASK ON THE URL (`focus=`, api `CanvasFocus`; the place tags),
 *  taken off the address as it is read: it is spent once, on arrival —
 *  `node` selects the URL's node in the workbench (which zooms to it),
 *  `canvas` deselects everything and fits the canvas. Without it a URL
 *  naming a node (a task's door, a ring's press, a reload) leaves the
 *  workbench alone: it is not told to select, nothing zooms (owner,
 *  2026-11-06: "decouple the node selection and zoom-in from task opening —
 *  for that we have the tag"). */
function takeFocusFromUrl(): CanvasFocus | null {
  const url = new URL(window.location.href);
  const focus = url.searchParams.get(CANVAS_FOCUS_PARAM);
  if (focus !== "node" && focus !== "canvas" && focus !== "view") return null;
  url.searchParams.delete(CANVAS_FOCUS_PARAM);
  window.history.replaceState(window.history.state, "", url);
  return focus;
}

/** THE COMMENT ASK ON THE URL (`comment=<thread id>`), taken off the address
 *  as it is read, like `focus=`: spent once, on the frame's hello (or at
 *  once, by a hop while the frame is up). */
function takeCommentFromUrl(): string | null {
  const url = new URL(window.location.href);
  const threadId = commentThreadFromSearch(url.search);
  if (!url.searchParams.has(CANVAS_COMMENT_PARAM)) return null;
  url.searchParams.delete(CANVAS_COMMENT_PARAM);
  window.history.replaceState(window.history.state, "", url);
  return threadId;
}

/** THE STARTER ASK ON THE URL (`start=1`, set by New canvas): taken off the
 *  address as it is read, so a reload or Back never shows the composer again. */
function takeStartFromUrl(): boolean {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(CANVAS_START_PARAM)) return false;
  url.searchParams.delete(CANVAS_START_PARAM);
  window.history.replaceState(window.history.state, "", url);
  return true;
}

// The page's node onto its URL, so a reload lands on it.
function mirrorNodeToUrl(node: NodeSel | null): void {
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
  if (url.href !== window.location.href) {
    window.history.replaceState(window.history.state, "", url);
  }
}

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

/** The node restored from this page's own URL (`?node=` + `node_file=`), or
 *  null. An older URL with `node=` alone is read as a UDF (`<name>.py`). */
function nodeFromUrl(): NodeSel | null {
  const q = new URLSearchParams(window.location.search);
  const name = q.get("node");
  if (!name) return null;
  const file = q.get("node_file") || `${name}.py`;
  return { udfName: name, kind: file.endsWith(".py") ? "udf" : "widget", file };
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
  // The node this page stands on (null = the whole canvas): what the window's
  // rail makes a new task on. Seeded from `?node=` so a reload keeps the
  // node; written back below.
  const [node, setNode] = useState<NodeSel | null>(() => nodeFromUrl());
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
  const [error, setError] = useState<string | null>(null);
  // The fix the banner's error named (platform/lib/fixes), keyed by its text:
  // only the token read sets one (409 "not signed in" → `fused-login`), and
  // any other setError replaces the text, so the button cannot outlive it.
  const [errorFix, setErrorFix] = useState<{ text: string; fix: FixId | null } | null>(null);
  // An error or the takeover notice is what this page shows instead of the
  // workbench: the card's open transition, still standing in for the ghost,
  // gives way to it (canvas-hero.tsx).
  useEffect(() => {
    if (error || owned) window.dispatchEvent(new Event(HERO_RELEASE_EVENT));
  }, [error, owned]);
  // The frame's canvas title asked for a rename (`fused-embed-canvas-rename`).
  const [renameOpen, setRenameOpen] = useState(false);
  // A "Fix with Claude" run in flight (the window's panel attaches to it by
  // its `run` door param). Kept after the push recovers — the session may
  // still be finishing its final message.
  const [fixRunId, setFixRunId] = useState<string | null>(null);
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
  // A PICTURE FROM THE WORKBENCH, on request (the agent's `canvas_screenshot`,
  // `useCanvasPageShotResponder` below). The frame is cross-origin, so nothing
  // here can photograph it; the frame captures with its own tools — the graph
  // as the viewport shows it, or one node's output — uploads nothing, and
  // answers `fused-embed-capture-done` with the Blob. One request at a time,
  // matched to its answer by `req`; a frame that never answers (an older
  // workbench build without the handler) is released by the timer.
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
  // The URL's comment ask (`takeCommentFromUrl`), the same way: spent on
  // the frame's hello, or at once by a hop while the frame is up.
  const [bootComment] = useState<string | null>(() => takeCommentFromUrl());
  // The starter composer (CanvasStarter), up until it sends or is put away.
  const [starter, setStarter] = useState<boolean>(() => takeStartFromUrl());
  // Where the workbench's canvas area sits in the frame (`fused-embed-canvas-rect`),
  // for the starter: null until the frame says (or an older workbench).
  const [canvasRect, setCanvasRect] = useState<CanvasRect | null>(null);
  const pendingCommentRef = useRef<string | null>(bootComment);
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
  // The page's shot contract: the canvas view.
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
  const selectFromTagRef = useRef<((udfName: string | null) => void) | null>(null);
  const [pullError, setPullError] = useState<string | null>(null);
  // The trash folder the last Hard pull backed the clone into (the drawer
  // shows it until the next pull or another canvas).
  const [pullBackup, setPullBackup] = useState<string | null>(null);
  useEffect(() => setPullBackup(null), [env, name]);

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

  // The node's file CONFIRMED on disk: a node the user just added in the
  // embed is selected the instant it exists there — a second or two before
  // the autosave snapshot creates its file. The rail's New task waits for
  // it, since a task locked on a missing file has nothing to be filed under
  // (CodeRabbit on #2015). Probed on selection and on every disk move
  // (`disk_rev`), retried briefly in between.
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
        setNodeFileOnDisk(nodePath);
      } catch {
        if (cancelled) return;
        // AFTER THE WAIT, GO ON LOOKING, slowly (owner, 2026-11-06:
        // "sometimes the + icon doesn't work"): the rail's + waits on
        // `nodeFileOnDisk`, the file itself — a task locked on a file that
        // is not there is the #2015 bug — and a probe that stopped left the
        // + disabled on "Saving <file>…" for as long as the node stayed
        // selected, even once the file landed (a slow sync, a late write). A
        // disk_rev change restarts the fast probe anyway (the effect's deps).
        timer = window.setTimeout(
          () => void probe(),
          Date.now() - started > NODE_FILE_WAIT_MS ? NODE_FILE_PROBE_SLOW_MS : NODE_FILE_PROBE_MS,
        );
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

  // Make sure THIS process's watcher runs on the clone. The one place
  // sync/start is called (boot, self-heal, the owned retry): success clears
  // `owned` and gives the clone dir; a 409 `owned` (another fused-render
  // process holds the clone's lock) sets `owned` instead, which keeps the
  // workbench frame, the delta relay and the events socket down until a
  // retry gets the lock. A 409 `not_cloned` (the page was opened on a canvas
  // with no clone here — a launcher or ⌘K row, a Home link) clones it ONCE
  // per page and starts again, as the catalog's open does; never a second
  // time, so the 5 s retry cannot turn a failing clone into a pull loop, and
  // never for an existing clone, whose unpushed edits a pull would reset.
  // Anything else is thrown to the caller.
  const cloneTriedRef = useRef<string | null>(null);
  const ensureSync = useCallback(async (): Promise<void> => {
    try {
      const key = `${env}/${name}`;
      let cloneFailed = false;
      const started = await startSync(env, name).catch(async (e: unknown) => {
        const code = ((e as { body?: { code?: unknown } }).body ?? {}).code;
        if (code !== "not_cloned" || cloneTriedRef.current === key) throw e;
        cloneTriedRef.current = key;
        try {
          await cloneCanvas(env, name);
        } catch (err) {
          // The page's one clone failed — or the background create it waited
          // on (newCanvas): a page error, not the retrying sync banner, whose
          // retries could only ever answer `not_cloned` again.
          cloneFailed = true;
          setError(`Couldn't open ${name}: ${(err as Error).message}`);
          return null;
        }
        return startSync(env, name);
      });
      if (cloneFailed || !started) return;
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
        // origin to frame — a deployment's loopback proxy when that is on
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

  // The clone dir must stat, once it is known — at boot, or when an owned
  // canvas is finally released: a clone that cannot be read says so in the
  // page's banner.
  useEffect(() => {
    if (!dir) return;
    let cancelled = false;
    void statPath(dir).catch((e) => {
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
      // THIS canvas's env's login, as the origin is its env's: a
      // deployment has its own tenant.
      const { access_token } = await getAccessToken(env);
      // `publicOrigin`: the workbench's REAL origin. Framed through a
      // deployment's loopback proxy (canvas_embed_proxy.py) the workbench's own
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
  // Open a comment thread in the workbench's comments drawer. Exact
  // targetOrigin, like every message to the frame.
  const sendOpenComment = useCallback((threadId: string) => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage({ type: "fused-embed-open-comment", threadId }, origin);
  }, []);
  // For the nav listener, which is set up once per canvas.
  const sendOpenCommentRef = useRef(sendOpenComment);
  sendOpenCommentRef.current = sendOpenComment;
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
      // The rail's canvas seat asks for the whole canvas: the page's node
      // goes here, not on the echo — the workbench may have held nothing
      // selected while the page stood on a node (a task's door,
      // 2026-11-06), and then no change is echoed.
      if (udfName === null) setNode(null);
    },
    [askSelect],
  );
  // THE PLACE TAGS (shell/claude-rail PlaceTags; the chat head's, the rail
  // cards'): a node's tag selects it (the workbench zooms to it); the Canvas
  // tag deselects everything and fits the whole canvas in view. A VIEW move
  // (`keepPaneRef`).
  const selectFromTag = useCallback(
    (udfName: string | null) => {
      // A node's select is FOLLOWED by the page's node; the Canvas tag's
      // deselect alone leaves it where it is.
      if (udfName === null) keepPaneRef.current = { udfName, until: performance.now() + KEEP_PANE_MS };
      // A node ask outranks a fit kept for the hello.
      else pendingFitRef.current = false;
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
  // The hello's view ask, asked again once the frame can act on it (the
  // hello handler's `armViewReask`): boxed, so a kept fit (`null`) reads
  // apart from nothing armed.
  const viewReaskRef = useRef<{ udfName: string | null; timer: number } | null>(null);
  const spendViewReask = useCallback(() => {
    const armed = viewReaskRef.current;
    if (!armed) return;
    viewReaskRef.current = null;
    window.clearTimeout(armed.timer);
    selectFromTagRef.current?.(armed.udfName);
  }, []);
  const armViewReask = useCallback(
    (udfName: string | null) => {
      if (viewReaskRef.current) window.clearTimeout(viewReaskRef.current.timer);
      viewReaskRef.current = { udfName, timer: window.setTimeout(spendViewReask, HELLO_SETTLE_MS) };
    },
    [spendViewReask],
  );
  useEffect(() => () => {
    if (viewReaskRef.current) window.clearTimeout(viewReaskRef.current.timer);
  }, []);

  // This page has no right pane (see the header): an older workbench is told
  // so — shut, no Code tab, no width over the frame — on every frame load.
  const sendCodePanelState = useCallback(() => {
    const frame = frameRef.current;
    const origin = baseOriginRef.current;
    if (!frame?.contentWindow || !origin) return;
    frame.contentWindow.postMessage(
      { type: "fused-embed-side-panel", open: false, code: false, width: 0 },
      origin,
    );
  }, []);
  useEffect(() => {
    sendCodePanelState();
  }, [sendCodePanelState]);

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

  // THE FRAME'S ORIGIN CAN MOVE UNDER AN OPEN CANVAS — a deployment's only:
  // an edit to its table (Preferences, often in another window or tab)
  // starts or stops its loopback proxy, retargets it (a new port) or moves
  // the workbench origin itself. The boot read above was the only one, so an open canvas
  // kept framing the old origin — a stopped port, or the gateway's login
  // redirect — until the app restarted. Status is read again when a
  // preference is written elsewhere and when the canvas is looked at again
  // (the server applies the proxy on that read), and the frame is moved only
  // when the origin really changed: a reload drops the AI runs in flight.
  const lastEmbedCheckRef = useRef(0);
  useEffect(() => {
    if (HOSTED_ENVS.includes(env)) return;
    let cancelled = false;
    // Only the newest read may move the frame: a focus read and a
    // preference read can overlap, and the older answer landing last would
    // put the old origin back.
    let seq = 0;
    const recheck = (throttle: boolean) => {
      if (isPageHidden()) {
        // A preference written while this canvas is out of sight: the next
        // look must read status, however recently the last one did.
        if (!throttle) lastEmbedCheckRef.current = 0;
        return;
      }
      const now = Date.now();
      if (throttle && now - lastEmbedCheckRef.current < FOCUS_CHECK_MIN_MS) return;
      lastEmbedCheckRef.current = now;
      const mine = ++seq;
      void getCanvasesStatus()
        .then((status) => {
          const current = baseOriginRef.current;
          const entry = status.envs[env];
          // Superseded, not framed yet (the boot read owns the first
          // origin), or a settings file mid-edit that names no endpoint.
          if (cancelled || mine !== seq || !current || !entry?.available) return;
          const base = entry.embed_url ?? entry.base_url;
          let origin: string;
          try {
            origin = new URL(base).origin;
          } catch {
            return;
          }
          setWorkbenchBase(entry.base_url);
          if (origin === current) return;
          baseOriginRef.current = origin;
          setBaseUrl(base);
        })
        .catch(() => undefined);
    };
    const onLook = () => recheck(true);
    const offPrefs = onPrefsWrittenElsewhere(() => recheck(false));
    window.addEventListener("focus", onLook);
    document.addEventListener("visibilitychange", onLook);
    window.addEventListener(TAB_VISIBILITY_EVENT, onLook);
    // The host outlives this document: a closed tab removes the frame
    // without unmounting, so its listener also goes on pagehide.
    const host = hostWindow();
    const offHost = () => {
      try {
        host?.removeEventListener("focus", onLook);
      } catch {
        /* the host went first */
      }
    };
    try {
      host?.addEventListener("focus", onLook);
    } catch {
      /* no host to hear */
    }
    if (host) window.addEventListener("pagehide", offHost);
    return () => {
      cancelled = true;
      offPrefs();
      window.removeEventListener("focus", onLook);
      document.removeEventListener("visibilitychange", onLook);
      window.removeEventListener(TAB_VISIBILITY_EVENT, onLook);
      window.removeEventListener("pagehide", offHost);
      offHost();
    };
  }, [env]);

  // Pointer enters the canvas pane: give the frame focus, unless the user is
  // mid-drag from elsewhere or typing (header). `preventScroll`: a focus
  // must never shift the page.
  const focusCanvasOnEnter = useCallback(
    (e: React.MouseEvent) => {
      if (e.buttons !== 0) return;
      if (hostRailCardPinned()) return;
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

  // A HOP ONTO THIS CANVAS WHILE IT IS MOUNTED — the Tasks page's door on
  // another node of the canvas the reader is already on, a notification —
  // changes the URL and nothing else: App.tsx keys this component on (env,
  // name) alone, so `nodeFromUrl` never re-runs and the new `?node=` would go
  // unread. The router announces every push on NAV_EVENT (the node effect's
  // own replaceState writes never do), so re-read it there. A hop to the bare
  // canvas page drops the page's node.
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
      const focus = takeFocusFromUrl();
      const comment = takeCommentFromUrl();
      if (comment) {
        if (frameUpRef.current) sendOpenCommentRef.current?.(comment);
        else pendingCommentRef.current = comment;
      }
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
        // A hop naming no node (a canvas task's door) leaves the workbench's
        // selection ALONE (owner, 2026-11-06: "opening and closing a task
        // shouldn't select or deselect a node; only the tag selects"). A
        // comment link keeps the page's node and its chat, and puts it back
        // on the URL the link replaced.
        const kept = nodeAfterBareHop(cur, comment);
        if (kept) mirrorNodeToUrl(kept);
        else if (cur) setNode(null);
        spendFocus();
        return;
      }
      if (cur && cur.file === next.file) {
        spendFocus();
        return;
      }
      // The workbench is not told to select the node, and nothing zooms —
      // the node's tag does that (2026-11-06).
      setNode(next);
      spendFocus();
    };
    // Back / Forward move the URL without a push: `popstate`, which the
    // router does not re-announce, lands on this same reader.
    window.addEventListener(NAV_EVENT, onNav);
    window.addEventListener("popstate", onNav);
    return () => {
      window.removeEventListener(NAV_EVENT, onNav);
      window.removeEventListener("popstate", onNav);
    };
  }, [env, name]);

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
      if (type === "fused-embed-hello") {
        // From THE workbench frame only: a same-origin window's hello must
        // not mark the frame up, nor say what it can capture.
        if (event.source !== frameRef.current?.contentWindow) return;
        frameUpRef.current = true;
        setFrameUp(true);
        window.dispatchEvent(new Event(HERO_RELEASE_EVENT));
        // What this build can capture (`capture: ["canvas","udf","rects"]`
        // from the workbench's `postEmbedHello`); a hello without the list is
        // a build from before the question existed.
        const abilities = (event.data as { capture?: unknown }).capture;
        rectsSilentRef.current = !(Array.isArray(abilities) && abilities.includes("rects"));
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
        // A NEW TAB'S VIEW ASK (owner, 2026-12-07: "if the canvas is opening
        // for the first time in a new tab it doesn't zoom in"): a frame just
        // hydrated selects the node but cannot zoom to it yet, its nodes not
        // laid out. Asked again, the press way (`selectFromTag`, the node
        // tag on a canvas already up, which zooms), once the frame has taken
        // the full state sent above — its first delta ack — or after
        // HELLO_SETTLE_MS, whichever comes first.
        if (!kept && (focus === "node" || focus === "canvas")) armViewReask(ask);
        // The URL's comment ask: the workbench keeps it until its comments
        // are up, so it goes now.
        const comment = pendingCommentRef.current;
        pendingCommentRef.current = null;
        if (comment) sendOpenComment(comment);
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
        if (ok) spendViewReask();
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
        // canvas. The frame posts its settled selection once it has hydrated.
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
          if ((was && was.udfName === udfName && was.file === file) || keepPane || bootPick) return;
          // Another node — or the SAME node whose file changed kind (Claude
          // rewrote `w.json` as `w.html`; the host rebuilt the node in the
          // frame): the page's node follows. The node already held: nothing.
          const cur = nodeRef.current;
          if (!cur || cur.udfName !== udfName || cur.file !== file) setNode({ udfName, kind, file });
        } else {
          wbSelRef.current = null;
          setWbSelFile(null);
          // A repeat of "nothing selected" — or the Canvas tag's own
          // deselect — leaves the page's node where it is.
          if (!was || keepPane) return;
          // The canvas deselected (pane click, folder node, multi-select, or
          // the node is gone after a re-hydrate): the page follows it back
          // to the whole canvas.
          setNode(null);
        }
      }
      if (type === "fused-embed-canvas-rect") {
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const d = event.data ?? {};
        const nums = [d.left, d.top, d.width, d.height];
        if (!nums.every((n) => typeof n === "number" && Number.isFinite(n)) || d.width <= 0 || d.height <= 0) return;
        setCanvasRect({ left: d.left, top: d.top, width: d.width, height: d.height });
        return;
      }
      if (type === "fused-embed-open-code") {
        // A legacy workbench's node toolbar code button (header): this page
        // has no pane to show, so the node is selected in the workbench —
        // whose selection echo (above) is what sets `node`. The workbench
        // frame's own window only, on top of the origin check above.
        if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
        const udfName = event.data?.udfName;
        if (typeof udfName !== "string" || !udfName) return;
        if (nodeRef.current?.udfName !== udfName) sendSelect(udfName);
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
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [seedToken, sendSelect, sendOpenComment, sendHostFocus, sendCodePanelState, sendAiModels, relaySnapshot, relayBody, relayAi, relayAiToolResult, abortAi, relayDelta, enqueueRelay, chainRelay, env, name, settleShot]);

  // The hosted editor's URL, for the sync strip's workbench link.
  const workbenchUrl =
    workbenchBase && handle
      ? `${workbenchBase}/workbench/${encodeURIComponent(handle)}/${encodeURIComponent(name)}`
      : null;

  // Mirror the node onto this page's URL so a reload lands on it.
  useEffect(() => mirrorNodeToUrl(node), [node]);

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

  const claudeOff = isBackendOff("claude");
  // This page has no chat of its own: in a workspace tab the fix's chat is
  // the window's panel's (SPEC §56 WS-35) — the clone's chat attached to the
  // run by its `run` door param. With no run known (a reload while the fix
  // runs) the clone's Claude home lists it.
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
        // Back to the environment this canvas lives in, not the default. In
        // tabs mode it stays in this tab (or shows the tab already on that
        // listing), the way the card's open came in: back, not a new tab.
        onBack={() => navigateUrl(catalogPath(env), { stay: true })}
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
          legDots={
            !owned && sync ? (
              <SyncLegDots name={name} server={sync} queue={relayQueue} failure={relayFailure} />
            ) : null
          }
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
      const d = (e as CustomEvent<{ udfName?: unknown; tag?: unknown } | null>).detail;
      if (!d || typeof d !== "object") return;
      const udf = typeof d.udfName === "string" ? d.udfName : null;
      if (d.tag) selectFromTag(udf);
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
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "row" }}>
        <div
          // The wrapper, not the iframe: a frame swallows pointer events, but
          // the wrapper's mouseenter still fires as the pointer crosses in.
          onMouseEnter={focusCanvasOnEnter}
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            position: "relative",
          }}
          // Where the card's open transition grows to (canvas-hero.tsx).
          {...{ [FRAME_BOX_ATTR]: "" }}
        >
          {frameSrc ? (
            <iframe
              ref={frameRef}
              src={frameSrc}
              title={`Workbench: ${name}`}
              // Cross-origin frame: without this the workbench's
              // navigator.clipboard calls (Copy link, copy/paste UDFs) reject.
              allow="clipboard-read; clipboard-write"
              // A deployment's embed proxy admits this frame's load only
              // with the app's origin as its Referer (canvas_embed_proxy.py),
              // so the policy is spelled out here rather than inherited.
              referrerPolicy="origin"
              /* MARKED AS THE ANNOTATE TARGET IN A WORKSPACE TAB (SPEC §56
                 WS-55): the window's panel chat reads it down through the
                 tab. The frame is cross-origin, so the chat takes the
                 subsystem's "xo" layout over it: point notes only, the overlay
                 in this tab's document over the frame's box. */
              data-fused-annotate-target={WS_ROLE === "tab" ? "" : undefined}
              // A BLOCK, NOT INLINE (owner, 2026-12-09: "the canvas tab is
              // scrollable … don't clip workbench make it fit"): an inline
              // frame sits on a line box, whose descender ran ~4px past the
              // pane and scrolled the whole tab page, its scrollbar cutting
              // the strip's line.
              style={{ display: "block", width: "100%", height: "100%", border: 0 }}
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
          {starter && IS_WS_FRAME && !error && isBackendEnabled("claude") && (
            // On mount, not on the frame's hello: the workbench takes ~20 s
            // to come up on a new canvas, and the start needs only the
            // watcher New canvas already started. Its chat opens in the
            // window's panel, which only a workspace tab has.
            <CanvasStarter
              env={env}
              name={name}
              rect={frameSrc ? canvasRect : null}
              ready={!!dir}
              onDismiss={() => setStarter(false)}
              onStarted={(runId, cloneDir) => {
                setStarter(false);
                openInWorkspace(chatUrl(cloneDir, "") + "&run=" + encodeURIComponent(runId));
              }}
            />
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
      </div>
      {renameOpen && (
        <RenameCanvasDialog env={env} name={name} onClose={() => setRenameOpen(false)} />
      )}
    </div>
  );
}
