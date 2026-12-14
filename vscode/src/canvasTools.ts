// The canvas tools AI agents get, as plain functions over the Fused Render
// client. No `vscode` import: the language model tools (src/tools.ts) and the
// stdio MCP server (src/mcp/server.ts) both call these, so the two channels
// cannot drift. The tool names, descriptions and input schemas must match
// `contributes.languageModelTools` in package.json (a test checks it).
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApiError, CanvasLayout, FusedApi, SyncLeg, SyncState } from "./api";

/** The canvas a tool acts on: its name in one environment, and its clone. */
export interface ToolCanvas {
  env: string;
  name: string;
  dir: string;
}

export type ToolPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Shaped like an MCP tool result so the MCP server can send it as is. */
export interface ToolResult {
  content: ToolPart[];
  /** The action did not happen (or did not finish); the text says why. */
  isError: boolean;
}

export interface ToolDefinition {
  name: string;
  /** What the model reads (the manifest's `modelDescription`). */
  description: string;
  inputSchema: { type: "object"; properties: Record<string, { type: string; description?: string }> };
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "fused_canvas_status",
    description:
      "Report the sync status of the Fused canvas open in this workspace: whether local edits have been published, whether the server has changes waiting, who holds the edit lease, and the error output of a failed publish. Call this after editing canvas files to confirm the change reached the canvas.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fused_canvas_structure",
    description:
      "Describe the Fused canvas open in this workspace: its nodes (name, kind, file, title), folders and the edges between nodes, read from canvas.toml on disk. Call this before editing to learn which file backs which node.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fused_canvas_screenshot",
    description:
      "Take a picture of the layout of the Fused canvas open in this workspace as its canvas.toml on disk describes it, fitted to the whole canvas or framed on one node or folder. Nothing is run. Use it to check a layout edit.",
    inputSchema: {
      type: "object",
      properties: {
        focus: { type: "string", description: "Name of a node or folder to frame. Omit for the whole canvas." },
      },
    },
  },
  {
    name: "fused_canvas_publish",
    description:
      "Publish the local files of the Fused canvas open in this workspace to the server now, through the sync engine's merge guard, without waiting for the automatic debounce. Never run 'fused canvas push' directly; use this tool.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fused_canvas_pull",
    description:
      "Merge the server's version of the Fused canvas open in this workspace into the local files now. Local edits are kept; canvas.toml merges per node. Where the installed fused CLI cannot merge, the server's files replace the local ones and the answer names the backup copy.",
    inputSchema: { type: "object", properties: {} },
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name);

export interface ToolInput {
  focus?: unknown;
}

/** Runs one tool. Never throws: every failure is an `isError` result whose
 *  text says what happened and what to do. */
export async function runTool(name: string, api: FusedApi, canvas: ToolCanvas, input: ToolInput = {}): Promise<ToolResult> {
  try {
    switch (name) {
      case "fused_canvas_status":
        return await canvasStatus(api, canvas);
      case "fused_canvas_structure":
        return await canvasStructure(api, canvas);
      case "fused_canvas_screenshot":
        return await canvasScreenshot(api, canvas, input);
      case "fused_canvas_publish":
        return await canvasPublish(api, canvas);
      case "fused_canvas_pull":
        return await canvasPull(api, canvas);
      default:
        return failure(`There is no canvas tool named ${name}.`);
    }
  } catch (error) {
    return failure(describeError(error, api.baseUrl));
  }
}

function text(lines: string | string[], isError = false): ToolResult {
  return { content: [{ type: "text", text: Array.isArray(lines) ? lines.join("\n") : lines }], isError };
}

function failure(message: string | string[]): ToolResult {
  return text(message, true);
}

/** The server's messages are lower-case clauses; a tool answer starts a sentence. */
function sentence(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return trimmed;
  const capital = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : capital + ".";
}

/** A server message after a colon: kept as written (it may start with a
 *  file name such as canvas.toml), ended with a full stop. */
function clause(message: string): string {
  const trimmed = message.trim();
  return !trimmed || /[.!?]$/.test(trimmed) ? trimmed : trimmed + ".";
}

/** Whether `error` is fetch failing to connect (not an HTTP error answer). */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof ApiError) return false;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return false;
  return error instanceof TypeError || (error instanceof Error && /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET/.test(String(error.cause ?? error.message)));
}

export function unreachableMessage(baseUrl: string): string {
  return (
    `Fused Render is not reachable at ${baseUrl}. Start it (run fused-render, or open the canvas ` +
    "folder in VS Code with the Fused Canvas extension) and try again."
  );
}

export function describeError(error: unknown, baseUrl: string): string {
  if (error instanceof ApiError) return sentence(error.message);
  if (isUnreachable(error)) return unreachableMessage(baseUrl);
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return `Fused Render at ${baseUrl} did not answer in time. Try again in a moment.`;
  }
  return sentence(error instanceof Error ? error.message : String(error));
}

// -- status ---------------------------------------------------------------------

/** "40 ms", "12 s", "3 min", "2 h" (the canvas page's own wording). */
export function formatAge(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60_000) return `${Math.floor(v / 1000)} s`;
  if (v < 3_600_000) return `${Math.floor(v / 60_000)} min`;
  return `${Math.floor(v / 3_600_000)} h`;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface ChangedEntry {
  slug: string | null;
  kind: string;
  identical?: boolean;
}

function serverChanges(leg: SyncLeg): string {
  const changed = Array.isArray(leg["changed"]) ? (leg["changed"] as ChangedEntry[]) : [];
  if (changed.length === 0) return "the canvas layout";
  return changed
    .map((u) => (u.kind === "layout" || u.slug === null ? "the canvas layout" : `${u.slug} (${u.kind}${u.identical ? ", already the same here" : ""})`))
    .join(", ");
}

function mergedFiles(leg: SyncLeg): string[] {
  const files = Array.isArray(leg["files"]) ? (leg["files"] as unknown[]) : [];
  return files.map((f) => (typeof f === "string" ? f : str((f as { path?: unknown })?.path) ?? "")).filter(Boolean);
}

/** One plain sentence on where the canvas stands, the same reading of the
 *  legs as the canvas page's sync strip (frontend sync-state.ts `worstLeg`),
 *  worded for an agent that can act on it. */
export function statusSummary(state: SyncState, now = Date.now()): string {
  if (state.watching === false) {
    const other = state.other_watchers?.[0] ?? state.owner;
    if (other && (other.pid != null || other.port != null)) {
      return `Another Fused Render (pid ${other.pid ?? "unknown"}, port ${other.port ?? "unknown"}) syncs this canvas, not the one these tools talk to.`;
    }
    return (
      "Not syncing: Fused Render has no watcher running for this canvas, so edits in this folder are not published. " +
      "Open the canvas in Fused Render or VS Code to start syncing."
    );
  }
  const d2s = state.legs.disk_to_server;
  const s2d = state.legs.server_to_disk;
  const d2e = state.legs.disk_to_embed;
  const d2sReason = str(d2s["reason"]);
  const s2dReason = str(s2d["reason"]);
  if (d2s.state === "error") {
    return (
      `Publishing failed: ${d2sReason ?? "see the error output below"}. Fix the files, then publish again ` +
      "(fused_canvas_publish) or let the next automatic publish pick them up."
    );
  }
  if (s2d.state === "error") return `Pulling server changes failed: ${s2dReason ?? "no reason given"}.`;
  if (d2s.state === "held") {
    let next = "";
    if (s2d.state === "stale") next = " Pull the server's changes with fused_canvas_pull, then publish.";
    else if (s2d.state === "leased") next = " It resumes when the edit lease is released.";
    return `Publishing is held: ${d2sReason ?? "no reason given"}.${next}`;
  }
  if (s2d.state === "stale") {
    const same = s2d["all_identical"] === true ? " Every changed file is already the same here, so pulling changes nothing." : "";
    return `The server has changes this folder does not have yet: ${serverChanges(s2d)}. Pull them with fused_canvas_pull.${same}`;
  }
  if (s2d.state === "leased") {
    const owner = str(s2d["owner"]) ?? "another editor";
    const until = str(s2d["lease_until"]);
    return `The canvas is checked out by ${owner}${until ? ` until ${until}` : ""}; publishing waits for the lease.`;
  }
  if (d2e.state === "error" || d2e.state === "held") {
    return `The open canvas view has not taken a change from this folder: ${str(d2e["reason"]) ?? d2e.state}.`;
  }
  if (d2s.state === "pushing") return "Publishing now.";
  if (d2s.state === "pending") {
    if (d2s["waiting_on_session"] === true && d2sReason) {
      return `Waiting to publish: ${d2sReason}. Call fused_canvas_publish to publish now.`;
    }
    if (d2sReason) return `Waiting to publish: ${d2sReason}.`;
    return "Local edits are waiting to be published; the automatic publish runs after a short quiet period.";
  }
  if (s2d.state === "pulling") return "Pulling server changes now.";
  if (s2d.state === "merged") {
    const files = mergedFiles(s2d);
    return files.length ? `Merged server changes into this folder: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}.` : "Merged server changes into this folder.";
  }
  const pending = num(state.pending_files);
  if (pending) return `${pending} ${pending === 1 ? "file differs" : "files differ"} from the last sync point; the automatic publish picks ${pending === 1 ? "it" : "them"} up shortly.`;
  const last = num(d2s["last_push_at"]);
  if (last != null) return `In sync with the server; last published ${formatAge(now - last * 1000)} ago.`;
  return "In sync with the server.";
}

const LEG_LINES: [keyof SyncState["legs"], string][] = [
  ["disk_to_server", "Publish (this folder to the server)"],
  ["server_to_disk", "Server changes (server to this folder)"],
  ["disk_to_embed", "Open canvas view (this folder to the page)"],
];

function legLine(key: keyof SyncState["legs"], label: string, leg: SyncLeg, now: number): string {
  const parts = [leg.state];
  const age = num(leg["oldest_age_ms"]) ?? num(leg["since_ms"]);
  if (age != null && leg.state !== "idle") parts[0] += ` for ${formatAge(age)}`;
  const reason = str(leg["reason"]);
  if (reason) parts.push(reason);
  if (key === "disk_to_server") {
    const last = num(leg["last_push_at"]);
    parts.push(last != null ? `last published ${formatAge(now - last * 1000)} ago` : "not published since syncing started");
    const seq = num(leg["push_seq"]);
    if (seq) parts.push(`${seq} ${seq === 1 ? "publish" : "publishes"} so far`);
  }
  if (key === "server_to_disk" && leg.state === "stale") parts.push(`changed: ${serverChanges(leg)}`);
  return `- ${label}: ${parts.join("; ")}`;
}

export function statusText(state: SyncState, canvas: ToolCanvas, now = Date.now()): string {
  const lines = [statusSummary(state, now), "", `Canvas ${canvas.name} (environment ${canvas.env}) in ${canvas.dir}`];
  if (state.watching !== false) {
    lines.push("Sync legs:");
    for (const [key, label] of LEG_LINES) lines.push(legLine(key, label, state.legs[key], now));
  }
  const pending = num(state.pending_files);
  if (pending != null) lines.push(`Files changed since the last sync point: ${pending}`);
  const lease = state.lease;
  if (lease) {
    const until = lease.lease_until ? ` until ${lease.lease_until}` : "";
    lines.push(
      lease.mine
        ? `Edit lease: held by this Fused Render${lease.owner ? ` (${lease.owner})` : ""}${until}`
        : `Edit lease: held by ${lease.owner ?? "another editor"}${until}; publishing waits for it`,
    );
  } else if (state.watching !== false) {
    lines.push("Edit lease: none held");
  }
  const base = num(state.base_revision);
  const server = num(state.server_revision);
  if (base != null || server != null) {
    const ahead = base != null && server != null && server > base ? " (the server is ahead)" : "";
    lines.push(`Revisions: this folder is based on ${base ?? "unknown"}; the server is at ${server ?? "unknown"}${ahead}`);
  }
  if (state.fix_active) lines.push("A Fix with Claude session is running for this canvas.");
  if (state.error_detail?.length) {
    lines.push("", "Publish error output:", ...state.error_detail);
  }
  return lines.join("\n");
}

async function canvasStatus(api: FusedApi, canvas: ToolCanvas): Promise<ToolResult> {
  const state = await api.syncState(canvas.env, canvas.name, true);
  return text(statusText(state, canvas));
}

// -- structure ------------------------------------------------------------------

/** Extensions of a node's source file, in the order the reader picks a kind. */
const SOURCE_SUFFIXES = [".py", ".json", ".html", ".md"];
/** Files beside canvas.toml that are folder state, never a node's source. */
const NOT_NODE_FILES = new Set(["CLAUDE.md", ".fusedignore", ".fused-canvas.json", "canvas.toml"]);

/** The files in the clone that can back a node: `.py`, `.json`, `.html` and
 *  `.md`, not hidden, not a `_helper.py` module, not the seeded CLAUDE.md. */
export async function nodeFiles(dir: string): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter((f) => {
      if (f.startsWith(".") || NOT_NODE_FILES.has(f)) return false;
      const suffix = SOURCE_SUFFIXES.find((s) => f.endsWith(s));
      if (!suffix || f.length === suffix.length) return false;
      return !(suffix === ".py" && f.startsWith("_"));
    })
    .sort();
}

function stemOf(file: string): string {
  const suffix = SOURCE_SUFFIXES.find((s) => file.endsWith(s));
  return suffix ? file.slice(0, -suffix.length) : file;
}

function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

function oneLine(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

function round(v: unknown): string {
  return typeof v === "number" && Number.isFinite(v) ? String(Math.round(v)) : "?";
}

export function structureText(layout: CanvasLayout, canvas: ToolCanvas, files: string[]): string {
  const nodes = Array.isArray(layout.nodes) ? layout.nodes : [];
  const folders = Array.isArray(layout.folders) ? layout.folders : [];
  const edges = Array.isArray(layout.edges) ? layout.edges : [];
  const siblings = layout.siblings ?? {};
  const title = layout.name ?? canvas.name;
  const lines = [
    `Canvas "${title}" (${canvas.name}, environment ${canvas.env}): ${plural(nodes.length, "node")}, ${plural(folders.length, "folder")}, ${plural(edges.length, "edge")}.`,
    `Folder: ${canvas.dir}`,
    "Positions are canvas.toml's own x and y: relative to the folder for a node inside one.",
  ];
  if (nodes.length === 0) lines.push("", "This canvas.toml defines no nodes yet.");
  else {
    lines.push("", "Nodes:");
    for (const node of nodes) {
      const exts = siblings[node.udfName] ?? [];
      const file = exts.length ? exts.map((ext) => node.udfName + ext).join(" and ") : "no file";
      const parts = [`${node.kind}`, `file ${file}`];
      if (node.title && node.title !== node.udfName) parts.push(`title "${node.title}"`);
      const folder = node.parent != null ? folders[node.parent] : undefined;
      if (folder) parts.push(`in folder "${folder.folderName}"`);
      parts.push(`at x ${round(node.x)}, y ${round(node.y)}, size ${round(node.width)} x ${round(node.height)}`);
      if (node.visible === false) parts.push("hidden");
      lines.push(`- ${node.udfName}: ${parts.join(", ")}`);
      if (node.description) lines.push(`  Description: ${oneLine(node.description)}`);
    }
  }
  if (folders.length) {
    const names = new Set(nodes.map((n) => n.udfName));
    lines.push("", "Folders:");
    for (const folder of folders) {
      const children = (folder.childUdfOrder ?? []).map((c) => (names.has(c) ? c : `${c} (no such node)`));
      const parts = [children.length ? `holds ${children.join(", ")}` : "empty"];
      parts.push(`at x ${round(folder.x)}, y ${round(folder.y)}, size ${round(folder.width)} x ${round(folder.height)}`);
      if (folder.isLocked) parts.push("locked");
      lines.push(`- ${folder.folderName}: ${parts.join(", ")}`);
    }
  }
  if (edges.length) {
    lines.push("", "Edges (from, to):");
    for (const [from, to] of edges) lines.push(`- ${from} -> ${to}`);
  }
  lines.push("", files.length ? `Node files in the folder: ${files.join(", ")}` : "Node files in the folder: none");
  const named = new Set(nodes.map((n) => n.udfName));
  const orphans = files.filter((f) => !named.has(stemOf(f)));
  if (orphans.length) lines.push(`Files no canvas.toml row names (not on the canvas): ${orphans.join(", ")}`);
  const fileless = nodes.filter((n) => !(siblings[n.udfName] ?? []).length).map((n) => n.udfName);
  if (fileless.length) lines.push(`Nodes with no source file here: ${fileless.join(", ")}`);
  return lines.join("\n");
}

async function canvasStructure(api: FusedApi, canvas: ToolCanvas): Promise<ToolResult> {
  const toml = path.join(canvas.dir, "canvas.toml");
  try {
    await fs.access(toml);
  } catch {
    return failure(`This folder has no canvas.toml: ${canvas.dir}`);
  }
  const run = await api.canvasLayout(toml, canvas.env);
  if (!run.ok || !run.result) {
    const kind = run.error?.type ?? "";
    const message = run.error?.message ?? "no reason given";
    if (kind.includes("TOMLDecodeError")) return failure(`canvas.toml does not parse: ${message}`);
    if (kind === "FileNotFoundError") return failure(`This folder has no canvas.toml: ${canvas.dir}`);
    return failure(`canvas.toml could not be read: ${kind ? `${kind}: ` : ""}${message}`);
  }
  return text(structureText(run.result, canvas, await nodeFiles(canvas.dir)));
}

// -- screenshot -----------------------------------------------------------------

async function canvasScreenshot(api: FusedApi, canvas: ToolCanvas, input: ToolInput): Promise<ToolResult> {
  if (input.focus !== undefined && input.focus !== null && typeof input.focus !== "string") {
    return failure("focus must be the name of a node or folder.");
  }
  const focus = typeof input.focus === "string" ? input.focus.trim() : "";
  try {
    const shot = await api.layoutShot(canvas.dir, focus || undefined);
    const framing = shot.focus ? `framed on ${shot.focus}` : "of the whole canvas";
    const line =
      `Layout ${framing}, ${shot.width} x ${shot.height} px: ${plural(shot.nodes, "node")}, ` +
      `${plural(shot.folders, "folder")}, ${plural(shot.edges, "edge")}. Drawn from canvas.toml on disk; nothing was run.`;
    return { content: [{ type: "text", text: line }, { type: "image", data: shot.image, mimeType: shot.mime || "image/png" }], isError: false };
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) {
      if (error.body?.["no_browser"] === true) {
        return failure(
          "The layout cannot be drawn here: no Chrome, Chromium, Edge or Brave browser is installed on this computer, " +
            "and Fused Render needs one to draw the picture. Install one and try again; fused_canvas_structure still describes the layout as text.",
        );
      }
      return failure(`The layout could not be drawn: ${clause(error.message)}`);
    }
    throw error;
  }
}

// -- publish and pull -----------------------------------------------------------

/** The 409 refusals publish and pull share, in words an agent can act on. */
function refusal(error: ApiError, verb: "published" | "pulled", canvas: ToolCanvas): string | null {
  if (error.status !== 409) return null;
  const code = error.code;
  if (code === "busy") return `Not ${verb}: ${clause(error.message)} Nothing failed; this is a timing clash.`;
  if (code === "no_watcher") {
    return (
      `Not ${verb}: Fused Render is not syncing canvas ${canvas.name} (no watcher is running). ` +
      "Open the canvas in Fused Render or VS Code to start syncing, then try again."
    );
  }
  if (code === "owned") {
    const owner = (error.body?.["owner"] ?? {}) as { pid?: unknown; port?: unknown };
    return (
      `Not ${verb}: another Fused Render (pid ${owner.pid ?? "unknown"}, port ${owner.port ?? "unknown"}) syncs this canvas. ` +
      "Use that one, or close it and open the canvas here."
    );
  }
  return null;
}

/** What sync/state says about a publish that answered without landing. */
async function heldReason(api: FusedApi, canvas: ToolCanvas): Promise<string> {
  try {
    return statusSummary(await api.syncState(canvas.env, canvas.name));
  } catch {
    return "";
  }
}

async function canvasPublish(api: FusedApi, canvas: ToolCanvas): Promise<ToolResult> {
  let answer: Record<string, unknown>;
  try {
    answer = await api.publish(canvas.env, canvas.name);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const common = refusal(error, "published", canvas);
    if (common) return failure(common);
    if (error.code === "server_changed") {
      const stale = (error.body?.["server_stale"] ?? {}) as { udfs?: { slug?: string; kind?: string }[] };
      const changed = (stale.udfs ?? []).map((u) => `${u.slug} (${u.kind})`).join(", ") || "the canvas layout";
      const lines = [
        `Not published: the canvas changed on the server since the last sync (${changed}). ` +
          "Pull those changes with fused_canvas_pull, then publish again.",
      ];
      const pullError = str(error.body?.["pull_error"]);
      if (pullError) lines.push(`The last pull did not land: ${pullError}`);
      lines.push(`Fused Render said: ${clause(error.message)}`);
      return failure(lines);
    }
    return failure(`Publishing failed: ${clause(error.message)}`);
  }
  const detail = Array.isArray(answer["error_detail"]) ? (answer["error_detail"] as unknown[]).map(String) : [];
  const error = str(answer["error"]);
  if (answer["ok"] === true) {
    const seq = num(answer["push_seq"]);
    const lines = [`Published: the canvas on the server now matches this folder${seq ? ` (publish ${seq})` : ""}.`];
    if (answer["push_state"] === "pending") lines.push("Files changed while it ran; they go out with the next publish.");
    return text(lines);
  }
  if (error) {
    const lines = [`Publishing failed: ${clause(error)}`];
    if (detail.length) lines.push("", "Error output:", ...detail);
    lines.push("", "Fix the files and publish again.");
    return failure(lines);
  }
  const why = await heldReason(api, canvas);
  return failure(`Not published.${why ? ` ${why}` : " The server did not take the change; check fused_canvas_status."}`);
}

async function canvasPull(api: FusedApi, canvas: ToolCanvas): Promise<ToolResult> {
  let answer: Record<string, unknown>;
  try {
    answer = (await api.pull(canvas.env, canvas.name)) as unknown as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const common = refusal(error, "pulled", canvas);
    if (common) return failure(common);
    return failure(`Pulling failed: ${clause(error.message)}`);
  }
  const trash = str(answer["trash"]);
  if (answer["ok"] === true) {
    const lines = ["Pulled: the server's version of the canvas is merged into this folder."];
    if (trash) lines.push(`A copy of the folder from before the pull is in ${trash}.`);
    if (answer["push_state"] === "pending" || answer["push_state"] === "held") {
      lines.push("Local edits remain to be published; the merged folder publishes next.");
    }
    return text(lines);
  }
  const pullError = str(answer["pull_error"]) ?? "no reason given";
  if (answer["code"] === "busy" || answer["code"] === "agent_live") {
    return failure(`Not pulled yet: ${clause(pullError)} Nothing was written.`);
  }
  return failure(`Pulling failed: ${clause(pullError)}`);
}

// -- finding the server and the canvas -------------------------------------------

export const DEFAULT_SERVER_URL = "http://127.0.0.1:1777";

export interface ServerLocation {
  url: string;
  /** Where the address came from, for logs and messages. */
  source: "argument" | "environment" | "canvas lock" | "server.json" | "default";
}

async function answers(url: string): Promise<boolean> {
  try {
    await new FusedApi(url, 2_000).health();
    return true;
  } catch {
    return false;
  }
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Where Fused Render runs, without a port baked into anyone's config.
 *
 *  In order: an explicit address; `FUSED_RENDER_URL`, or `FUSED_RENDER_ORIGIN`
 *  (set for every process Fused Render itself spawns); the port on the
 *  clone's sync lock (`<env>/.sync/<name>.lock` beside `<env>/user/<name>`),
 *  which names the server syncing this very canvas; the origin Fused Render
 *  publishes in `server.json` under its home folder; the default port.
 *  Discovered addresses are used only when they answer, since both files can
 *  outlive the server that wrote them. */
export async function locateServer(options: { url?: string; dir: string; env?: NodeJS.ProcessEnv }): Promise<ServerLocation> {
  const env = options.env ?? process.env;
  if (options.url) return { url: options.url, source: "argument" };
  const fromEnv = env["FUSED_RENDER_URL"] || env["FUSED_RENDER_ORIGIN"];
  if (fromEnv) return { url: fromEnv, source: "environment" };

  const dir = path.resolve(options.dir);
  if (path.basename(path.dirname(dir)) === "user") {
    const lock = path.join(path.dirname(path.dirname(dir)), ".sync", `${path.basename(dir)}.lock`);
    const card = await readJson(lock);
    const port = num(card?.["port"]);
    if (port && port > 0) {
      const url = `http://127.0.0.1:${port}`;
      if (await answers(url)) return { url, source: "canvas lock" };
    }
  }

  const home = env["FUSED_RENDER_HOME"] || path.join(os.homedir(), ".fused-render");
  const published = str((await readJson(path.join(home, "server.json")))?.["origin"]);
  if (published && (await answers(published))) return { url: published, source: "server.json" };

  return { url: DEFAULT_SERVER_URL, source: "default" };
}

/** The canvas `dir` is a clone of, asked of the server; a subfolder of a
 *  clone counts too. Null when it is no clone. */
export async function resolveCanvas(api: FusedApi, dir: string): Promise<ToolCanvas | null> {
  let candidate = path.resolve(dir);
  for (let depth = 0; depth < 3; depth++) {
    const { canvas } = await api.cloneOf(candidate);
    if (canvas) return { env: canvas.env, name: canvas.name, dir: candidate };
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return null;
}

export function notACloneMessage(dir: string): string {
  return (
    `This folder is not a clone of a Fused canvas: ${dir}. Canvas clones live in ` +
    "~/Fused/canvas/<environment>/user/<canvas>; clone the canvas from Fused Render's Canvases page " +
    "or the Fused sidebar in VS Code, and run the agent in that folder. If it is a clone, check that Fused Workbench " +
    "is turned on in Fused Render's Preferences."
  );
}
