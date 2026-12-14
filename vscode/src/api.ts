// HTTP client for the Fused Render server's canvas routes
// (fused_render/canvases.py). No `vscode` import: the extension host and the
// stdio MCP server (src/mcp/server.ts) both use it.
//
// The types are the subset of the server's answers this extension reads; the
// full shapes are documented in frontend/src/apps/canvases/api.ts and
// sync-state.ts.

export interface EnvStatus {
  /** Display name, for example "Production". */
  label?: string;
  /** The hosted workbench's web origin for this environment. */
  base_url?: string;
  /** The folder this environment's clones live in, one folder per canvas. */
  canvases_dir?: string;
  cloned_count?: number;
  available?: boolean;
  signed_in?: boolean;
  [key: string]: unknown;
}

export interface CanvasesStatus {
  cli_found: boolean;
  logged_in: boolean;
  auth_env: string;
  creds_stamp: number | null;
  login_in_flight: boolean;
  login_url?: string | null;
  login_error?: string | null;
  workbench_env: string;
  locked: boolean;
  enabled_envs?: string[];
  envs: Record<string, EnvStatus>;
  /** Absolute path of the canvas.toml view's page (templates/canvas/); its
   *  `reader.py` sits beside it. */
  layout_view?: string;
}

/** One UDF, widget, html or note node as the canvas.toml view's reader
 *  (templates/canvas/reader.py) gives it. */
export interface CanvasLayoutNode {
  udfName: string;
  kind: string;
  title: string;
  description: string;
  visible: boolean;
  type: string;
  /** Position as the row writes it: relative to its folder when it has one. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Index into `folders`, or null. */
  parent: number | null;
  [key: string]: unknown;
}

export interface CanvasLayoutFolder {
  udfName: string;
  folderName: string;
  folderColor: string;
  childUdfOrder: string[];
  isLocked: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  [key: string]: unknown;
}

export interface CanvasLayout {
  name: string | null;
  version: unknown;
  nodes: CanvasLayoutNode[];
  folders: CanvasLayoutFolder[];
  edges: [string, string][];
  /** udfName → the source file extensions present beside canvas.toml. */
  siblings: Record<string, string[]>;
}

/** POST /api/run's answer (the page runtime's `runPython`). */
export interface RunResult<T> {
  ok: boolean;
  result?: T;
  error?: { type?: string; message?: string; traceback?: string } | null;
}

export interface CanvasEntry {
  name: string;
  id: string | null;
  cloned: boolean;
  n_udfs: number | null;
  mtime: number | null;
  n_code_udfs?: number | null;
  updated_at: number | null;
  share_token?: string | null;
}

export interface SyncLeg {
  state: string;
  [key: string]: unknown;
}

export interface SyncOwner {
  pid?: number;
  port?: number;
  [key: string]: unknown;
}

export interface SyncState {
  name: string;
  legs: {
    embed_to_disk: SyncLeg;
    disk_to_embed: SyncLeg;
    disk_to_server: SyncLeg;
    server_to_disk: SyncLeg;
  };
  disk_rev: number;
  watcher_epoch: string | null;
  owner: SyncOwner | null;
  other_watchers: SyncOwner[];
  error_detail: string[];
  watching?: boolean;
  fix_active?: boolean;
  agent_live?: boolean;
  base_revision?: number | null;
  server_revision?: number | null;
  lease?: { owner: string | null; lease_until: string | null; mine: boolean } | null;
  pending_files?: unknown;
}

export interface SyncStatus {
  name: string;
  dir: string;
  ok?: boolean;
  pull_error?: string | null;
  trash?: string | null;
  error: string | null;
}

export interface SyncLogEvent {
  seq: number;
  t: number;
  leg: string;
  action: string;
  ms: number | null;
  ok: boolean;
  detail: string;
}

export interface CloneOf {
  canvas: { env: string; name: string } | null;
}

export interface LayoutShot {
  image: string;
  mime: string;
  width: number;
  height: number;
  nodes: number;
  folders: number;
  edges: number;
  focus: string | null;
}

export interface Health {
  pid: number;
  version: string;
  [key: string]: unknown;
}

/** A non-2xx answer. `body` is the parsed JSON when there was one; the
 *  server's own message is `error` on it and becomes this error's message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "ApiError";
  }

  get code(): string | null {
    const code = this.body?.["code"];
    return typeof code === "string" ? code : null;
  }
}

export class FusedApi {
  readonly baseUrl: string;

  /** `baseUrl` is the server's origin, for example `http://127.0.0.1:1777`. */
  constructor(baseUrl: string, private readonly timeoutMs = 60_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const response = await fetch(this.baseUrl + path, {
      method,
      // The server refuses a mutating request without this header (its guard
      // against blind cross-origin POSTs); reads accept it too.
      headers: { "X-Fused": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const message = typeof record?.["error"] === "string" ? (record["error"] as string) : `${method} ${path} answered ${response.status}`;
      throw new ApiError(response.status, message, record);
    }
    return parsed as T;
  }

  private static query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
  }

  health(): Promise<Health> {
    return this.request("GET", "/api/health", undefined, 3_000);
  }

  status(env?: string): Promise<CanvasesStatus> {
    return this.request("GET", "/api/canvases/status" + FusedApi.query({ env }));
  }

  /** Starts the browser sign-in; poll `status()` until `logged_in`. */
  login(env?: string): Promise<unknown> {
    return this.request("POST", "/api/canvases/login", env ? { env } : {});
  }

  /** Whether Fused Workbench is turned on in Fused Render's preferences. While
   *  it is off the server answers "not a canvas" for every folder. */
  async canvasesEnabled(): Promise<boolean> {
    const prefs = await this.request<{ canvases?: { enabled?: boolean } }>("GET", "/api/prefs");
    return prefs.canvases?.enabled === true;
  }

  setCanvasesEnabled(enabled: boolean): Promise<unknown> {
    return this.request("PUT", "/api/prefs", { canvases_enabled: enabled });
  }

  logout(env?: string): Promise<unknown> {
    return this.request("POST", "/api/canvases/logout", env ? { env } : {});
  }

  async list(env: string, fresh = false): Promise<CanvasEntry[]> {
    const answer = await this.request<{ canvases?: CanvasEntry[] } | CanvasEntry[]>(
      "GET",
      "/api/canvases/list" + FusedApi.query({ env, fresh: fresh ? 1 : undefined }),
    );
    return Array.isArray(answer) ? answer : (answer.canvases ?? []);
  }

  /** Clones the canvas into its environment's folder (a no-op when it is
   *  already there). A first clone downloads the canvas, so allow minutes. */
  clone(env: string, name: string): Promise<{ dir?: string; [key: string]: unknown }> {
    return this.request("POST", "/api/canvases/clone", { env, name }, 300_000);
  }

  /** Starts (or re-arms) the watcher that syncs the clone; answers its folder. */
  syncStart(env: string, name: string): Promise<SyncStatus> {
    return this.request("POST", "/api/canvases/sync/start", { env, name });
  }

  syncState(env: string, name: string, files = false): Promise<SyncState> {
    return this.request("GET", "/api/canvases/sync/state" + FusedApi.query({ env, name, files: files ? 1 : undefined }));
  }

  syncLog(env: string, name: string, after = 0): Promise<{ events: SyncLogEvent[]; next: number }> {
    return this.request("GET", "/api/canvases/sync/log" + FusedApi.query({ env, name, after }));
  }

  pull(env: string, name: string): Promise<SyncStatus> {
    return this.request("POST", "/api/canvases/sync/pull", { env, name }, 300_000);
  }

  publish(env: string, name: string): Promise<Record<string, unknown>> {
    return this.request("POST", "/api/canvases/sync/push", { env, name }, 300_000);
  }

  /** Which canvas, if any, the folder at `path` is a clone of. */
  cloneOf(path: string): Promise<CloneOf> {
    return this.request("GET", "/api/canvases/clone-of" + FusedApi.query({ path }));
  }

  layoutShot(path: string, focus?: string): Promise<LayoutShot> {
    return this.request("POST", "/api/canvases/layout-shot", focus ? { path, focus } : { path }, 120_000);
  }

  /** Runs a page's Python file the way a page's `runPython` does: `py` is
   *  absolute or relative to `html`. A failure inside the script is
   *  `ok: false` on a 200, not an ApiError. */
  runPython<T>(py: string, html: string | undefined, params: Record<string, unknown>): Promise<RunResult<T>> {
    return this.request("POST", "/api/run", { py, html, params });
  }

  /** canvas.toml read by the canvas view's own reader: the parse the layout
   *  picture and the canvas page use, so nothing here re-implements TOML. */
  async canvasLayout(tomlPath: string, env?: string): Promise<RunResult<CanvasLayout>> {
    const view = (await this.status(env)).layout_view;
    if (!view) {
      throw new ApiError(404, "this Fused Render is too old to read canvas.toml for the canvas tools; update it", null);
    }
    return this.runPython<CanvasLayout>("./reader.py", view, { file: tomlPath });
  }

  /** The Fused Render page for one canvas; `embed` drops the app's own chrome. */
  canvasPageUrl(env: string, name: string, embed = false): string {
    return `${this.baseUrl}/canvases/${encodeURIComponent(env)}/${encodeURIComponent(name)}${embed ? "?embed=1" : ""}`;
  }
}
