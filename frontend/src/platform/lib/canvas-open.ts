// OPENING A CANVAS, the pieces two apps share: the Canvases page (its cards)
// and the explorer (a canvas folder's "Open as Canvas" / "Open in Workbench",
// owner 2026-12-14). Down here rather than in apps/canvases because an app may
// not import another (scripts/check-boundaries.mjs); apps/canvases/api.ts
// re-exports what it always offered, so its callers are unchanged.
import { getJson, postJson } from "@platform/lib/api";
import { ownedConflict } from "@platform/lib/canvas-owned";

/** A canvas's workspace page in this app, /canvases/<env>/<name>. */
export const canvasWorkspacePath = (env: string, name: string) =>
  `/canvases/${env}/${encodeURIComponent(name)}`;

/** "Show the canvas" on a workspace URL (`?show=canvas`): the page spends it
 *  on arrival — taken off the address, the page switched to its Canvas mode.
 *  A canvas page is one tab per page, so "Open as Canvas" may only activate
 *  a tab left in its Listing mode; the query makes that tab navigate, and the
 *  page reads it (owner, 2026-12-14). */
export const CANVAS_SHOW_PARAM = "show";

/** Where "Open as Canvas" goes: the workspace page, asked to show its canvas. */
export const canvasWorkspaceOpenUrl = (env: string, name: string) =>
  `${canvasWorkspacePath(env, name)}?${CANVAS_SHOW_PARAM}=canvas`;

/** The hosted workbench's own page of a canvas, `<base>/workbench/<handle>/<name>`. */
export const workbenchWebUrl = (base: string, handle: string, name: string) =>
  `${base.replace(/\/+$/, "")}/workbench/${encodeURIComponent(handle)}/${encodeURIComponent(name)}`;

const GUARD = { headers: { "X-Fused": "1" } };

/** The account's canvases, raw (apps/canvases/api `listCanvases` types the
 *  rows). Without `fresh`, the server answers from its on-disk baseline. */
export const listCanvasRows = <T extends { name: string }>(env: string, fresh = false, scope = "self") =>
  getJson<{ canvases: T[]; stale: boolean }>(
    `/api/canvases/list?env=${env}${fresh ? "&fresh=1" : ""}${scope === "self" ? "" : `&scope=${scope}`}`,
    GUARD,
  );

export const cloneCanvas = (env: string, name: string) =>
  postJson<{ ok: boolean; dir: string }>("/api/canvases/clone", { name, env });

/** Copy a team or public canvas (collection `id`) into the account as
 *  canvas `name` (POST /api/canvases/copy): exported fresh by id, then
 *  pushed like an upload. 409 when the name is taken. The caller clones and
 *  opens it, as after createCanvas. */
export const copyCanvas = (env: string, id: string, name: string) =>
  postJson<{ ok: boolean; name: string }>("/api/canvases/copy", { env, id, name });

/** sync/start before opening a canvas. Another process owning the clone
 *  (409 `owned`) is not a reason to stay put: the workspace shows who owns
 *  it and picks the canvas up when that process quits. */
export async function startSyncForOpen(env: string, name: string): Promise<void> {
  try {
    await postJson("/api/canvases/sync/start", { name, env });
  } catch (e) {
    if (ownedConflict(e)) return;
    throw e;
  }
}

// The server's canvas-name rule (`_NAME_RE`): a copy's name stays inside it.
const NAME_MAX = 128;

/** A hosted name outside that rule (a dash, a space) keeps its shape in it. */
export const copyBase = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

/** The hosted home's copy name: `<name>_copy`, else `<name>_copy_1`, `_2`, …
 *  — the first not in the account (`own`, lower-cased: the server refuses a
 *  near-miss in case too). */
export function copyName(name: string, own: Set<string>): string {
  const base = copyBase(name);
  for (let i = 0; ; i++) {
    const suffix = i === 0 ? "_copy" : `_copy_${i}`;
    const candidate = base.slice(0, NAME_MAX - suffix.length) + suffix;
    if (!own.has(candidate.toLowerCase())) return candidate;
  }
}

// The last `fused whoami` handle per env (localStorage), written by the canvas
// workspace's boot. A bare string, no JSON — nothing to parse wrong.
const HANDLE_KEY = "canvases:handle:";
const BASE_KEY = "canvases:base:";
function remembered(key: string): string | null {
  try {
    const v = localStorage.getItem(key);
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}
export const rememberedHandle = (env: string) => remembered(HANDLE_KEY + env);
export const rememberedBase = (env: string) => {
  const base = remembered(BASE_KEY + env);
  return base && URL.canParse(base) ? base : null;
};
export function forgetHandle(env: string): void {
  try {
    localStorage.removeItem(HANDLE_KEY + env);
  } catch {
    // nothing to forget
  }
}
function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode / quota: the next open just asks again.
  }
}
export const rememberHandle = (env: string, handle: string) => remember(HANDLE_KEY + env, handle);
export const rememberBase = (env: string, base: string) => remember(BASE_KEY + env, base);
