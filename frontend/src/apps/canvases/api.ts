// Typed bridge to fused_render/canvases.py — same transport as the shared
// helpers (thrown HttpError, X-Fused write guard). The guarded GETs (list,
// whoami, token) execute a CLI child / hand out a credential, so they carry
// the X-Fused header too (the server 403s them without it).
//
// Every canvas-scoped call names its Fused environment: a canvas's identity is
// (env, name), because a prod canvas and an unstable canvas can be open and
// syncing at the same time — the clone lives at ~/Fused/canvas/<env>/<name>
// and its watcher, CLI runs and embed all target that env. The `workbench_env`
// preference is only the DEFAULT (the catalog's initial pick); nothing here
// reads it. login / logout / token / status take an OPTIONAL env: prod and
// unstable share one `fused login` store, but each deployment has its own
// (its tenant), so a caller about one canvas names its env and
// one that means "this machine's login" (Settings, Share, sidebar) omits it.
import { getJson, httpError, postJson } from "@platform/lib/api";
import { ownerFromError, type SyncLogEvent, type SyncOwner, type SyncState } from "./sync-state";

export type { SyncLeg, SyncLogEvent, SyncOwner, SyncState } from "./sync-state";

const GUARD = { headers: { "X-Fused": "1" } };

export interface CanvasesStatus {
  cli_found: boolean;
  /** The canvas.toml view's page on disk (templates/canvas/template.html):
   *  what the canvas page frames in ghost mode while the workbench loads.
   *  OPTIONAL: an older server answers without it (then no ghost). */
  layout_view?: string;
  /** `auth_env`'s `fused login` store exists. */
  logged_in: boolean;
  /** Which env's login `logged_in` / `creds_stamp` describe: the `env` the
   *  status was asked about, else the default env. */
  auth_env: string;
  /** Credentials-file mtime, or null — changes when a (re-)login completes. */
  creds_stamp: number | null;
  login_in_flight: boolean;
  /** The sign-in page's address while that login waits (null until the server
   *  has it): the "browser did not open?" link, for WSL / ssh / a container. */
  login_url?: string | null;
  /** The DEFAULT environment (fusedcli.workbench_env): the catalog's initial
   *  pick, the `fused` wrapper's env outside a clone, share uploads' target.
   *  Canvases keep the env they were cloned from regardless. A string, not a
   *  known env: FUSED_RENDER_WORKBENCH_ENV may pin a stg/dev/PR env outside
   *  the choices, so readers check it with isKnownEnv. */
  workbench_env: string;
  /** FUSED_RENDER_WORKBENCH_ENV pins the environment: the server answers 423
   *  to any other env (a dev server points unstable at localhost, so a prod
   *  tab from there would hit real prod), and the catalog disables its
   *  environment dropdown. */
  locked: boolean;
  /** The environments turned on in Preferences (Fused Workbench), plus unstable for staff:
   *  the catalog's picker offers only these, and is not drawn for one.
   *  OPTIONAL: an older server answers without it. */
  enabled_envs?: string[];
  /** The hosted sign-in is a Fused employee's: Preferences draws the
   *  internal environments' switches only then. */
  staff?: boolean;
  /** Per environment, keyed by EVERY env the server knows: the hosted ones
   *  (unstable, staging, prod) and every `[envs.<key>]` table in
   *  `~/.fused/settings.toml` (a named deployment, valid or not). Its
   *  workbench web origin, the origin the workspace frames (the same, or —
   *  embed proxy on — the loopback proxy in front of it), its clone folder
   *  (`~/Fused/canvas/<env>`), how many clones it holds here, and whether it
   *  is usable (false for a deployment with a `problem`, and every
   *  deployment while the installed fused CLI predates named deployments). */
  envs: Record<WorkbenchEnv, EnvStatus>;
  /** The settings file (`~/.fused/settings.toml`, expanded) — what the
   *  settings editor edits. */
  settings_path: string;
  /** Every `[envs.<key>]` table in the settings file, in file order, valid or
   *  not. OPTIONAL: an older server answers without it (then none). */
  deployments?: string[];
  /** The installed fused CLI understands `fused env` (named deployments).
   *  null: not probed yet. OPTIONAL: an older server answers without it. */
  named_envs_supported?: boolean | null;
  /** The env whose browser sign-in is in flight anywhere: only one at a time
   *  (every tenant calls back on the same localhost ports). */
  login_env?: string | null;
}

/** Where an environment comes from: Fused's own (`hosted`) or an
 *  `[envs.<key>]` table (`deployment`). */
export type EnvKind = "hosted" | "deployment";

/** One environment's entry in `status.envs`. The fields after `layout` came
 *  with named deployments: OPTIONAL, an older server answers without them
 *  (`envInfo` falls back to the fixed names then). */
export interface EnvStatus {
  base_url: string;
  embed_url?: string;
  canvases_dir: string;
  cloned_count: number;
  available: boolean;
  /** The reference canvases (canvas_mirror.py): the folder they are
   *  kept under, the runner's compact status (null when the server could
   *  not read it), and the clones the move to `user/` left behind.
   *  Optional: a server from before the runner sends none of the three. */
  mirror_root?: string;
  mirror?: MirrorSummary | null;
  layout?: LayoutPending;
  label?: string;
  kind?: EnvKind;
  /** The web host ("" when none). */
  host?: string;
  /** 1–2 uppercase letters. */
  chip?: string;
  /** 0–359, stable per key. */
  hue?: number;
  /** The table's config error, or null. */
  problem?: string | null;
  embed_proxy?: boolean;
  /** The API base_url (`.../server/v1`), as the settings file names it. */
  api_url?: string;
  credentials_path?: string;
  /** That env's credentials store exists. */
  signed_in?: boolean;
  /** A deployment's sign-in fields as its table has them (Edit shows them). */
  auth?: DeploymentAuth;
}

/** canvas_mirror.STATES. `unsupported`: the installed Fused predates the
 *  mirror command. `busy`: another process's run holds the lock. */
export type MirrorState =
  | "idle"
  | "running"
  | "ok"
  | "partial"
  | "failed"
  | "unsupported"
  | "auth"
  | "no_cli"
  | "busy";

/** Why no scheduled run would start for an environment (canvas_mirror.eligible). */
export type MirrorSkipReason =
  | "no_cli"
  | "unsupported"
  | "unknown_env"
  | "env_locked"
  | "not_configured"
  | "signed_out"
  | "not_in_use";

/** canvas_mirror.summary: what /api/canvases/status carries per environment.
 *  While `state` is "running", `done`/`total` are live and every other field
 *  describes the last FINISHED run (whose state is `last_state`). */
export interface MirrorSummary {
  state: MirrorState;
  last_state: MirrorState;
  done: number;
  total: number;
  /** Epoch seconds the last run finished, or null before the first. */
  finished_at: number | null;
  /** Reference copies on disk after the last finished run. */
  mirrored: number;
  error: string | null;
  /** Whether a scheduled run would start, and why not. */
  eligible: boolean;
  skip_reason: MirrorSkipReason | null;
  /** `fused-login` while `state` is `auth` (platform/lib/fixes); older
   *  servers omit it. */
  fix?: string | null;
}

/** canvas_layout.pending: clones the move to `<env>/user/<name>` could not
 *  make. `conflicts` (name -> why) wait on the user; `deferred` (a canvas
 *  whose chat is still open) move by themselves; `blocked` / `error` say why
 *  the whole pass could not run ("" when it could). */
export interface LayoutPending {
  deferred: Record<string, string>;
  conflicts: Record<string, string>;
  blocked: string;
  error: string;
}

/** canvas_mirror.status: GET /api/canvases/mirror/status?env=. */
export interface MirrorStatus extends MirrorSummary {
  env: string;
  /** What started the run: startup | login | timer | manual | hold. */
  trigger: string | null;
  started_at: number | null;
  last_line: string | null;
  /** The last finished run's counts, per action (canvas_mirror.COUNT_KEYS). */
  counts: Record<string, number>;
  /** The last finished run's listings, per scope (user / team / public). */
  scopes: Record<
    string,
    { ok: boolean; unavailable: boolean; listed: number; error: string | null }
  >;
  live_orphans: string[];
  root: string;
  held: boolean;
  layout: LayoutPending;
}

/** Why POST /api/canvases/mirror/run started nothing (canvas_mirror.kick with
 *  `force`). `running` and `held` are not failures: a run is in flight, or
 *  one starts by itself once the clone / rename / delete holding it ends. */
export type MirrorRunReason =
  | "running"
  | "held"
  | "shutting_down"
  | "error"
  | Exclude<MirrorSkipReason, "not_in_use">;

export const getMirrorStatus = (env: WorkbenchEnv) =>
  getJson<MirrorStatus>(`/api/canvases/mirror/status?env=${env}`);

/** Refresh `env`'s reference canvases now, whatever their age. Answers at
 *  once; the run is followed through the status. */
export const runMirror = (env: WorkbenchEnv) =>
  postJson<{ started: boolean; reason: MirrorRunReason | null; status: MirrorStatus }>(
    "/api/canvases/mirror/run",
    { env },
  );

/** The settings editor's read. Creates the file EMPTY when there is none,
 *  so the reader edits a real path from the start. */
export const openFusedSettings = () =>
  postJson<{ path: string; text: string; created: boolean }>(
    "/api/canvases/settings/open",
    {},
  );

/** Write the settings file. A paste that is not TOML is refused (400,
 *  code `invalid_toml`, the parser's sentence in `error`) and the file is
 *  left as it was. */
export const saveFusedSettings = (text: string) =>
  postJson<{ ok: boolean; path: string }>("/api/canvases/settings/save", { text });

/** A deployment as the Add/Edit form holds it (and `deployments/parse`
 *  answers it): the key, its label, its URL and its sign-in settings. */
export interface DeploymentAuth {
  authorize_url?: string;
  oauth_token_url?: string;
  logout_url?: string;
  client_id?: string;
  audience?: string;
  credentials_path?: string;
}

export interface DeploymentDraft {
  key: string;
  label: string;
  url: string;
  auth?: DeploymentAuth;
  embed_proxy?: boolean | null;
  /** "link": read from a workbench's Connect Fused Render setup. */
  source?: "link";
}

/** What an address points at (`POST /api/canvases/deployments/check`):
 *  `gated` — its workbench redirects to a sign-in page, so the local proxy
 *  goes on; null when nothing answered. */
export interface DeploymentCheck {
  api_url: string;
  web_url: string;
  host: string;
  reachable: boolean;
  gated: boolean | null;
}

export const checkDeployment = (url: string) =>
  postJson<DeploymentCheck>("/api/canvases/deployments/check", { url });

/** Write one `[envs.<key>]` table (the server runs `fused env add`). A new
 *  key is turned on. 400 `{error, code}`: invalid_key, exists, invalid_url,
 *  cli_outdated, cli_failed. `replace` edits an existing table: the fields
 *  given overwrite, the rest are kept. */
export const saveDeployment = (d: DeploymentDraft & { replace?: boolean }) =>
  postJson<{ ok: boolean; key: string }>("/api/canvases/deployments/save", d);

/** Drop the `[envs.<key>]` table. Its clones stay on disk (`clones` of
 *  them), and its sign-in file is kept. */
export const removeDeployment = (key: string) =>
  postJson<{ ok: boolean; removed: boolean; clones: number }>(
    "/api/canvases/deployments/remove",
    { key },
  );

/** Parse pasted TOML (`[envs.x]` tables, or a top-level single deployment,
 *  whose key is then ""): nothing is written. 400 `{error}` when it is not
 *  TOML or names no deployment. */
export const parseDeployments = (text: string) =>
  postJson<{ deployments: DeploymentDraft[] }>("/api/canvases/deployments/parse", { text });

/** An environment's key: `prod`, `unstable`, `staging` or a named
 *  deployment's key (`[envs.<key>]` in `~/.fused/settings.toml`). Which ones
 *  exist is the server's (`status.envs`); a key alone says nothing. A named
 *  key runs with FUSED_ENV=<key>. */
export type WorkbenchEnv = string;

/** Fused's own environments, in picker order. */
export const HOSTED_ENVS: readonly WorkbenchEnv[] = ["prod", "unstable", "staging"];

/** fusedcli.USER_WORKBENCH_ENVS: the fixed environments Preferences has a
 *  switch for on every machine (named deployments come on top). */
export const USER_WORKBENCH_ENVS: readonly WorkbenchEnv[] = ["prod"];

/** fusedcli.STAFF_WORKBENCH_ENVS: Fused's internal environments. Their
 *  switches are drawn, and `workbench_envs_enabled` may name them, only for
 *  a Fused employee (`status.staff` / `prefs.workbench.staff`). */
export const STAFF_WORKBENCH_ENVS: readonly WorkbenchEnv[] = ["unstable", "staging"];

/** The fixed environments, in the order a list of them is written. */
export const FIXED_WORKBENCH_ENVS: readonly WorkbenchEnv[] = [...USER_WORKBENCH_ENVS, ...STAFF_WORKBENCH_ENVS];

/** A deployment key (fused-py `ENV_KEY_RE`, the same rule both sides). */
export const ENV_KEY_RE = /^[a-z][a-z0-9-]{1,30}$/;

/** Keys a deployment may not take (fused-py `RESERVED_ENV_KEYS`). */
export const RESERVED_ENV_KEYS: readonly string[] = ["prod", "unstable", "stg", "staging", "dev"];

/** Whether `s` has an environment key's SHAPE: what a route segment or a
 *  query value is checked against before it is used. Not whether the env
 *  exists — the server 400s an unknown one; with a status in hand, ask
 *  `isKnownEnv`. */
export const isEnvSlug = (s: unknown): s is WorkbenchEnv => typeof s === "string" && ENV_KEY_RE.test(s);

/** `env` is one the server knows (a key of `status.envs`). An older server
 *  that sends no map knows the fixed four. */
export const isKnownEnv = (status: Pick<CanvasesStatus, "envs"> | null | undefined, env: unknown): env is WorkbenchEnv =>
  typeof env === "string" &&
  (status?.envs ? Object.prototype.hasOwnProperty.call(status.envs, env) : FIXED_WORKBENCH_ENVS.includes(env));

/** Why `key` cannot name a new deployment, or null when it can. `existing`:
 *  the keys already in the file. */
export function deploymentKeyError(key: string, existing: readonly string[]): string | null {
  if (!key) return "Give it a key.";
  if (!ENV_KEY_RE.test(key)) {
    return "2–31 characters: lowercase letters, digits and dashes, starting with a letter.";
  }
  if (RESERVED_ENV_KEYS.includes(key)) return `"${key}" is reserved. Pick another key.`;
  if (existing.includes(key)) return `A deployment named "${key}" already exists.`;
  return null;
}

/** A key suggested from a deployment URL: the host's first label that is not
 *  `fused` or `www` (`fused.acme.internal` → `acme`, `globex.fused.io` →
 *  `globex`), lowercased into the key alphabet. "" when there is nothing. */
export function suggestDeploymentKey(url: string): string {
  let host = "";
  try {
    host = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    return "";
  }
  const label = host
    .toLowerCase()
    .split(".")
    .find((l) => l && l !== "fused" && l !== "www" && !/^\d+$/.test(l));
  if (!label) return "";
  let key = label.replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "");
  key = key.slice(0, 31).replace(/-+$/, "");
  return key.length >= 2 ? key : "";
}

/** A key for a deployment at `url` that is valid, not reserved and not one
 *  of `existing`, so adding never stops on the key. Tries, in order: the
 *  suggestion (`fused.acme.internal` → `acme`), two neighbouring host labels
 *  for a reserved or unusable one (`9098.dev.example.com` → `dev-9098`, as
 *  `dev` is reserved), and a number for a taken one (`acme-2`). */
export function uniqueDeploymentKey(url: string, existing: readonly string[]): string {
  const ok = (k: string) => deploymentKeyError(k, existing) === null;
  const slug = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 31).replace(/-+$/, "");
  let host = "";
  try {
    host = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    host = "";
  }
  const all = host.split(".").filter(Boolean);
  const labels = (all.length > 1 ? all.slice(0, -1) : all).filter((l) => l !== "fused" && l !== "www");
  const numbered = (base: string) => {
    const b = base.slice(0, 27).replace(/-+$/, "");
    for (let n = 2; n < 1000; n += 1) if (ok(`${b}-${n}`)) return `${b}-${n}`;
    return b;
  };
  const first = slug(suggestDeploymentKey(url));
  if (ok(first)) return first;
  // Only taken: the same name with a number (`acme-2`).
  if (ENV_KEY_RE.test(first) && !RESERVED_ENV_KEYS.includes(first)) return numbered(first);
  // Reserved or unusable: two neighbouring labels (`dev-9098`).
  const pairs: string[] = [];
  for (let i = 0; i + 1 < labels.length; i += 1) {
    pairs.push(`${labels[i + 1]}-${labels[i]}`, `${labels[i]}-${labels[i + 1]}`);
  }
  const fitting = pairs.map(slug).filter((k) => ENV_KEY_RE.test(k) && !RESERVED_ENV_KEYS.includes(k));
  return fitting.find(ok) ?? numbered(fitting[0] ?? (ENV_KEY_RE.test(first) ? first : "onprem"));
}

/** How an environment is named and marked, from `status.envs[env]`.
 *  `label` names it in full (pickers, headers, tooltips); `tag` is the short
 *  form for tight spots; `chip` its 1–2 letters; `hue` the chip's colour (a
 *  deployment's, null for the fixed ones, which keep their own look); `host`
 *  its web host ("" when none). */
export interface EnvInfo {
  label: string;
  tag: string;
  chip: string;
  hue: number | null;
  host: string;
  kind: EnvKind;
}

/** The fixed environments' names, for before any status is read (and for an
 *  older server). */
const FIXED_NAMES: Record<string, { label: string; tag: string; chip: string; kind: EnvKind }> = {
  unstable: { label: "Unstable", tag: "Unstable", chip: "U", kind: "hosted" },
  staging: { label: "Staging", tag: "Staging", chip: "S", kind: "hosted" },
  prod: { label: "Fused prod", tag: "Fused prod", chip: "F", kind: "hosted" },
};

const hostOfUrl = (url: string | undefined): string => {
  if (!url) return "";
  try {
    return new URL(url).host || "";
  } catch {
    return "";
  }
};

// THE LAST KNOWN ENVIRONMENTS: every `getCanvasesStatus` answer feeds this,
// so a label read where no status is in hand (a tab title, a + menu row, the
// S3 page) names a deployment by its label rather than its key. Subscribers
// re-render when it changes (`useWorkbenchEnvs`).
let knownEnvs: Record<string, EnvStatus> | null = null;
const envListeners = new Set<() => void>();
let envsLoading = false;

let knownEnvsSig = "";

/** What the cache's readers draw from (names, chips, which keys exist):
 *  a status read that changes none of it — a login poll's — is no news. */
const envsSignature = (envs: Record<string, EnvStatus>): string =>
  JSON.stringify(
    Object.keys(envs)
      .sort()
      .map((k) => [k, envs[k]?.label, envs[k]?.kind, envs[k]?.chip, envs[k]?.hue, envs[k]?.host, envs[k]?.base_url]),
  );

function noteEnvs(s: CanvasesStatus): void {
  if (!s || !s.envs) return;
  const sig = envsSignature(s.envs);
  if (knownEnvs && sig === knownEnvsSig) return;
  knownEnvs = s.envs;
  knownEnvsSig = sig;
  envListeners.forEach((fn) => fn());
}

/** The last status's `envs`, or null before any was read. */
export const lastKnownEnvs = (): Record<string, EnvStatus> | null => knownEnvs;

export function subscribeWorkbenchEnvs(fn: () => void): () => void {
  envListeners.add(fn);
  return () => {
    envListeners.delete(fn);
  };
}

/** Read the status once when nothing has yet, so labels for a named
 *  deployment appear even on a page that never asks for status itself. */
export function primeWorkbenchEnvs(): void {
  if (knownEnvs || envsLoading) return;
  envsLoading = true;
  void getCanvasesStatus()
    .catch(() => undefined)
    .finally(() => {
      envsLoading = false;
    });
}

/** `env`'s name and chip: from `status.envs[env]` when given, else the last
 *  status any caller read, else the fixed names (a deployment's key stands in
 *  for its label until a status says more). */
export function envInfo(env: WorkbenchEnv, status?: Pick<CanvasesStatus, "envs"> | null): EnvInfo {
  const entry = status?.envs?.[env] ?? knownEnvs?.[env];
  const fixed = FIXED_NAMES[env];
  const kind: EnvKind = entry?.kind ?? fixed?.kind ?? "deployment";
  const label = (kind !== "hosted" && entry?.label) || fixed?.label || entry?.label || env;
  const tag = kind === "hosted" || !entry?.label ? (fixed?.tag ?? label) : label;
  const chip = (entry?.chip || fixed?.chip || env.slice(0, 2)).slice(0, 2).toUpperCase();
  const hue = kind === "deployment" && typeof entry?.hue === "number" ? entry.hue : null;
  const host = entry?.host ?? hostOfUrl(entry?.base_url);
  return { label, tag, chip, hue, host, kind };
}

/** The environments the catalog's picker and Preferences list, in order:
 *  Fused prod, the internal ones, then each deployment in file order. Only
 *  those `status.envs` holds (the fixed three for an older server). */
export function orderedEnvs(status: Pick<CanvasesStatus, "envs" | "deployments"> | null | undefined): WorkbenchEnv[] {
  const fixed = ["prod", ...STAFF_WORKBENCH_ENVS];
  if (!status?.envs) return fixed;
  const named = status.deployments ?? Object.keys(status.envs).filter((k) => !FIXED_NAMES[k]);
  const seen = new Set<string>();
  return [...fixed, ...named].filter((e) => {
    if (seen.has(e) || !Object.prototype.hasOwnProperty.call(status.envs, e)) return false;
    seen.add(e);
    return true;
  });
}

/** Preferences' named deployments (Integrations › Fused Workbench): the
 *  catalog picker's "Manage deployments…". */
export const DEPLOYMENTS_PREFS_URL = "/preferences?tab=integrations&s=workbench-deployments";

/** Two envs whose sign-in is the same `fused login` store: Fused's own
 *  environments share one. */
export const sameLoginStore = (a: string, b: string): boolean =>
  a === b || (HOSTED_ENVS.includes(a) && HOSTED_ENVS.includes(b));

/** The 409 a sign-in answers while another env's is in flight: the env it
 *  waits on, else null. */
export const loginBusyEnvOf = (e: unknown): string | null => {
  if (!e || typeof e !== "object") return null;
  const { status, body } = e as { status?: unknown; body?: unknown };
  if (status !== 409 || !body || typeof body !== "object") return null;
  const b = body as { code?: unknown; env?: unknown };
  return b.code === "login_busy" && typeof b.env === "string" ? b.env : null;
};

/** The words for a sign-in that waits on `env`'s. */
export const signingInText = (env: WorkbenchEnv, status?: Pick<CanvasesStatus, "envs"> | null) =>
  `Signing in to ${envInfo(env, status).label}…`;

/** A canvas workspace route: the env is a path segment because it is one on
 *  disk (~/Fused/canvas/<env>/<name>). The one-segment `/canvases/<name>` is
 *  deliberately unrecognised (a 404, not a redirect: which env it meant is
 *  unknowable once both can be open). */
export const canvasWorkspacePath = (env: WorkbenchEnv, name: string) =>
  `/canvases/${env}/${encodeURIComponent(name)}`;

/** `/canvases/<env>/<name>` → {env, name}, else null — App.tsx's route and
 *  the inverse of canvasWorkspacePath. The name alphabet is the CLI's own, so
 *  the match is also the validation; the one-segment form never matches. */
export function canvasNameFromPath(
  pathname: string,
): { env: WorkbenchEnv; name: string } | null {
  const match = /^\/canvases\/([a-z][a-z0-9-]{1,30})\/([A-Za-z0-9_]+)$/.exec(pathname);
  if (!match || !isEnvSlug(match[1])) return null;
  return { env: match[1], name: match[2] };
}

/** The catalog listing `env`. The dropdown's state lives in the URL query —
 *  browser storage holds no facts (D1386) — so a back link lands on the
 *  environment the canvas came from. */
export const catalogPath = (env: WorkbenchEnv, tab: CanvasScope = "self") =>
  `/canvases?env=${env}${tab === "self" ? "" : `&tab=${tab}`}`;

/** Whose canvases a listing holds: the account's own, its team's, or the
 *  public catalog — the hosted workbench home's three sections. Team and
 *  public ones are read-only on the page; a click copies one in
 *  (copyCanvas). */
export type CanvasScope = "self" | "team" | "public";

export const isCanvasScope = (value: unknown): value is CanvasScope =>
  value === "self" || value === "team" || value === "public";

/** The canvas EDITOR page (`/canvases/<env>/<name>`: the workbench, sync,
 *  the edit workflow), optionally on one NODE with one CHAT named: `?node=`
 *  + `node_file=` name the node the page stands on (what CanvasWorkspace's
 *  `nodeFromUrl` reads; the stem is the UDF name) and `session_id` is the
 *  conversation a task's door names — the window's right panel shows it; the
 *  page itself draws no chat. The Tasks page's door on a canvas task is built
 *  here (tasks-lib `taskHref`), so the page's own query grammar has one
 *  author. */
/** THE VIEW ASK ON THE CANVAS PAGE'S URL (`focus=`; the place tags,
 *  shell/claude-rail `placeTags`, 2026-11-06): what the page does to the
 *  workbench on arrival, once — `node` selects the URL's node (the
 *  workbench zooms to it), `canvas` deselects everything and fits the whole
 *  canvas in view, `view` nothing at all (the place's own tag: a view
 *  move). Spent and dropped off the URL by CanvasWorkspace. Without it a URL
 *  naming a node leaves the workbench alone: opening a task no longer selects
 *  or zooms (owner, 2026-11-06: "decouple the node selection and zoom-in from
 *  task opening"). */
export type CanvasFocus = "node" | "canvas" | "view";
export const CANVAS_FOCUS_PARAM = "focus";

/** A canvas comment thread to open on arrival (`comment=<thread id>`): spent
 *  once and dropped off the URL by CanvasWorkspace, which asks the workbench
 *  to open it (`fused-embed-open-comment`). */
export const CANVAS_COMMENT_PARAM = "comment";

/** A canvas page opened right after New canvas created it (`start=1`):
 *  spent once by CanvasWorkspace, which shows the starter composer. */
export const CANVAS_START_PARAM = "start";

/** The comment thread a canvas page URL asks to open, or null. */
export function commentThreadFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get(CANVAS_COMMENT_PARAM)?.trim();
  return id ? id : null;
}

/** The node a canvas page shows after a hop onto it that names no node: a
 *  comment link (`comment` set) names a thread, not a node, so the page's
 *  node stays; any other such hop (a canvas task's door) leaves it. */
export function nodeAfterBareHop<T>(current: T | null, comment: string | null): T | null {
  return comment !== null ? current : null;
}

export function canvasPagePath(
  env: WorkbenchEnv,
  name: string,
  opts?: { file?: string; sessionId?: string; focus?: CanvasFocus; comment?: string; start?: boolean },
): string {
  const q = new URLSearchParams();
  const file = opts?.file || "";
  if (file) {
    const dot = file.lastIndexOf(".");
    q.set("node", dot > 0 ? file.slice(0, dot) : file);
    q.set("node_file", file);
  }
  if (opts?.sessionId) q.set("session_id", opts.sessionId);
  if (opts?.focus) q.set(CANVAS_FOCUS_PARAM, opts.focus);
  if (opts?.comment) q.set(CANVAS_COMMENT_PARAM, opts.comment);
  if (opts?.start) q.set(CANVAS_START_PARAM, "1");
  const search = q.toString();
  return `/canvases/${env}/${name}` + (search ? "?" + search : "");
}

const q = (env: WorkbenchEnv, name: string) =>
  `name=${encodeURIComponent(name)}&env=${env}`;

/** An id for one workbench frame this page hosts (SPEC 53.1 FP-1): minted
 *  once per mount and named on every embed call, so the server keeps a
 *  picture of THIS frame, apart from any other frame on the same canvas. */
export const newFrameId = (): string => {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

const fq = (frame?: string) => (frame ? `&frame=${encodeURIComponent(frame)}` : "");
const fb = (frame?: string) => (frame ? { frame } : {});

export interface CanvasEntry {
  name: string;
  id: string | null;
  cloned: boolean;
  /** *.py files in the local clone; null when not cloned. */
  n_udfs: number | null;
  /** Newest file mtime (epoch seconds) in the local clone; null when not cloned. */
  mtime: number | null;
  /** The workbench's own code-UDF count (nodes minus sticky notes, widgets and
   *  apps), for every canvas in the account whether cloned or not — the lite
   *  listing already carries the node list, so it costs no round trip. Null
   *  only on the external-CLI fallback path, which lists bare names. */
  n_code_udfs?: number | null;
  /** Canvas preview image URL, when it costs nothing to know: a public https
   *  URL already in the list payload. A preview held in the private image
   *  bucket arrives null here with `preview_pending` set — signing it is a
   *  control-plane round trip per canvas, kept off the listing's critical path
   *  (D364) and fetched by getCanvasPreviews once the cards are on screen. */
  preview_url: string | null;
  /** This canvas has an uploaded preview whose URL still needs signing. Older
   *  servers omit the field, so treat a missing value as false. */
  preview_pending?: boolean;
  /** Control-plane last_updated (epoch seconds); null on the external-CLI fallback. */
  updated_at: number | null;
  /** The canvas's public share token, when it has one — the card's share-link
   *  button opens `<workbench origin>/canvas/<token>`. Optional: a disk
   *  baseline written before the field existed lacks it. */
  share_token?: string | null;
  /** The canvas layout for the card's minimap (server canvas_sketch), from a
   *  live clone or the mirror's reference copy; null when neither is on disk
   *  (the lite listing carries no layout). Optional: older servers omit it. */
  sketch?: CanvasSketch | null;
}

/** u UDF · w widget · h HTML app · n note (the canvas page's node kinds). */
export type SketchKind = "u" | "w" | "h" | "n";

/** A cloned canvas's layout as the canvas page (templates/canvas) reads it
 *  (server canvas_sketch, `v` 2): canvas units, folder children already
 *  absolute, `z` the page's stacking level.
 *  node: ax, ay, w, h, kind, z, colour (a note's textBoxColor, else a
 *  widget's widgetBackgroundColor; "" = default), flags (1 hidden, 2 note
 *  gradient off), title, udfName (the hover tip's name; servers before it
 *  send nine fields).
 *  folder: ax, ay, w, h, folderColor ("" = default), z, folderName.
 *  edge: two ends, each a node index or -(folder index + 1). */
export interface CanvasSketch {
  v: 2;
  nodes: [number, number, number, number, SketchKind, number, string, number, string, string?][];
  folders: [number, number, number, number, string, number, string][];
  edges: [number, number][];
}

/** The watcher's status as sync/start and sync/pull answer it, cut to what
 *  this page reads: the clone dir (start) and a pull's verdict (pull). The
 *  live picture — legs, disk_rev, fix_active — is sync/state (SyncState). */
export interface SyncStatus {
  name: string;
  dir: string;
  /** Set on a pull answer that failed (`ok: false`). */
  pull_error?: string | null;
  /** The trash folder the pull copied the clone into before writing (a
   *  hard pull always has one); null when nothing was snapshotted. */
  trash?: string | null;
  /** The last push's error, if any. */
  error: string | null;
}

/** `logged_in` / `creds_stamp` describe `env`'s login when given (else the
 *  default env's); `auth_env` says which. */
export const getCanvasesStatus = (env?: WorkbenchEnv | null) =>
  getJson<CanvasesStatus>(env ? `/api/canvases/status?env=${env}` : "/api/canvases/status").then((s) => {
    noteEnvs(s);
    return s;
  });

/** The account handle. Handles are per environment: the canvas workspace
 *  names its canvas's env (the handle goes into the workbench URL); a caller
 *  that only needs "who is signed in" (Settings, Share) omits it and the
 *  server answers in the auth env. */
export const getWhoami = (env?: WorkbenchEnv) =>
  getJson<{ handle: string | null; email?: string | null }>(
    env ? `/api/canvases/whoami?env=${env}` : "/api/canvases/whoami",
    GUARD,
  );

export const startLogin = (env?: WorkbenchEnv | null) =>
  postJson<{ ok: boolean }>(env ? `/api/canvases/login?env=${env}` : "/api/canvases/login", {});

export const cancelLogin = () =>
  postJson<{ ok: boolean }>("/api/canvases/login/cancel", {});

/** The server kills the `fused login` child at this mark
 *  (canvases.LOGIN_CHILD_TIMEOUT); status then reads `login_in_flight: false`
 *  like any other early end, so the page tells the two apart by the clock. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** What to tell the reader when a sign-in they started ended without the
 *  credentials changing: the deadline, or the child quitting early (consent
 *  declined, tab closed). `startedAt` is when the page started it, or null. */
export function loginOutcome(startedAt: number | null, now = Date.now()): string {
  // A few seconds short of the mark: the poll sees the death up to a tick late,
  // never early, so anything this close is the watchdog.
  if (startedAt !== null && now - startedAt >= LOGIN_TIMEOUT_MS - 5_000) {
    return "Sign-in timed out after 5 minutes — try again.";
  }
  return "Sign-in was not completed — try again.";
}

/** The account's canvases. Without `fresh`, the server answers from the
 *  on-disk baseline of the last listing (when there is one) in milliseconds, flagged
 *  `stale: true` — the caller then asks again with `fresh` for the real one
 *  (a ~3s control-plane round trip on a large account). */
export const listCanvases = (env: WorkbenchEnv, fresh = false, scope: CanvasScope = "self") =>
  getJson<{ canvases: CanvasEntry[]; stale: boolean }>(
    `/api/canvases/list?env=${env}${fresh ? "&fresh=1" : ""}${
      scope === "self" ? "" : `&scope=${scope}`
    }`,
    GUARD,
  );

/** Presigned preview URLs for the given collection ids, signed in parallel
 *  server-side. A missing or null entry just means "no preview" — the card
 *  keeps its letter thumb. */
export const getCanvasPreviews = (env: WorkbenchEnv, ids: string[]) =>
  postJson<{ previews: Record<string, string | null> }>("/api/canvases/previews", {
    ids,
    env,
  });

/** The account's favourite canvas ids — the hosted workbench home's star,
 *  same control-plane list, so a canvas starred on either side is starred on
 *  both. */
export const getCanvasFavourites = (env: WorkbenchEnv) =>
  getJson<{ collection_ids: string[] }>(`/api/canvases/favourites?env=${env}`, GUARD);

export const setCanvasFavourite = (env: WorkbenchEnv, id: string, on: boolean) =>
  postJson<{ ok: boolean; id: string; on: boolean }>("/api/canvases/favourite", {
    env,
    id,
    on,
  });

/** New canvas, made IN THE BACKGROUND (POST /api/canvases/new): answers at
 *  once with `pending: true` while the server creates it, writes its
 *  starter UDF into the clone folder and pushes it. Open the canvas page
 *  right away: its sync/start answers `not_cloned` until the create is done,
 *  and the clone it then asks for waits for it — and reports its error. */
export const newCanvas = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; name: string; pending: boolean }>("/api/canvases/new", { name, env });

/** Create canvas `name` from a canvas zip (POST /api/canvases/import,
 *  multipart): unpacked, renamed to `name` and pushed, which validates it.
 *  409 when the name is taken. The caller clones and opens it. */
export async function importCanvas(env: WorkbenchEnv, name: string, file: File) {
  const form = new FormData();
  form.append("file", file, file.name || "canvas.zip");
  form.append("name", name);
  form.append("env", env);
  const res = await fetch("/api/canvases/import", {
    method: "POST",
    headers: { "X-Fused": "1" },
    body: form,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw httpError(data, res.status);
  return data as { ok: boolean; name: string };
}

/** Copy a team or public canvas (collection `id`) into the account as
 *  canvas `name` (POST /api/canvases/copy): exported fresh by id, then
 *  pushed like an upload. 409 when the name is taken. The caller clones and
 *  opens it, as after importCanvas. */
export const copyCanvas = (env: WorkbenchEnv, id: string, name: string) =>
  postJson<{ ok: boolean; name: string }>("/api/canvases/copy", { env, id, name });

/** Delete the canvas on the server AND this machine (the embed's "Delete
 *  canvas" hands the confirmed delete to the host): sync stopped, CLI
 *  delete, clone folder + `.sync` leftovers + desk row removed. 409 `owned`
 *  while another fused-render process syncs the clone; a CLI failure leaves
 *  the clone untouched. */
export const deleteCanvas = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; name: string; env: WorkbenchEnv; removed_local: boolean }>(
    "/api/canvases/delete",
    { name, env },
  );

/** Rename the canvas on the server AND this machine (POST
 *  /api/canvases/rename): sync stopped, CLI rename, clone folder + `.sync`
 *  leftovers moved, desk row and Claude sessions carried along. 409 `owned`
 *  while another fused-render syncs the clone, `exists` when the new
 *  folder is taken, `sessions_live` while Claude is running in the clone.
 *  The caller moves to the new route; its sync/start re-arms the watcher. */
export const renameCanvas = (env: WorkbenchEnv, name: string, newName: string) =>
  postJson<{ ok: boolean; env: WorkbenchEnv; name: string; old_name: string }>(
    "/api/canvases/rename",
    { env, name, new_name: newName },
  );

export const logout = (env?: WorkbenchEnv | null) =>
  postJson<{ ok: boolean }>(env ? `/api/canvases/logout?env=${env}` : "/api/canvases/logout", {});

export const cloneCanvas = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; dir: string }>("/api/canvases/clone", { name, env });

/** Embed v3: one workbench snapshot → the clone's canvas.toml
 *  (canvas_snapshot.py). Throws with `.status` 409 while a sync leg holds
 *  the clone, 400 when the snapshot is rejected. */
export const applySnapshot = (
  env: WorkbenchEnv,
  name: string,
  gen: number,
  seq: number,
  body: Record<string, unknown>,
  frame?: string,
) =>
  postJson<{
    ok: boolean;
    gen: number;
    seq: number;
    changed: boolean;
    push_seq: number;
    /** Source files this snapshot removed from the clone (a node deleted in the canvas). */
    deleted_files?: string[];
  }>("/api/canvases/snapshot", { name, env, gen, seq, body, ...fb(frame) });

/** Embed v3: the workbench's rename hint, same endpoint, same ack shape. */
export const applyRename = (
  env: WorkbenchEnv,
  name: string,
  gen: number,
  seq: number,
  rename: { from: string; to: string; file_from?: string | null; file_to?: string | null },
  frame?: string,
) =>
  postJson<{ ok: boolean; gen: number; seq: number; changed: boolean; push_seq: number }>(
    "/api/canvases/snapshot",
    { name, env, gen, seq, rename, ...fb(frame) },
  );

/** The body channel's answer (SyncManager.apply_body): written, already on
 *  disk, or `stale` with what disk holds for the frame to rebase on. */
export type BodyAck =
  | { ok: true; node: string; file: string; hash: string; changed: boolean; created: boolean }
  | { ok: false; code: "stale"; node: string; file: string; disk_text: string; disk_hash: string }
  /** A hard pull just replaced the clone; the frame holds its text and retries later. */
  | { ok: false; code: "fenced"; node: string; file: string }
  /** The node's file is gone from disk (deleted or renamed there): never
   *  recreated from the frame's text; the delta that drops or renames the
   *  node settles it. `kept`: where the posted text was saved in the
   *  canvas's trash (absent when it could not be written). */
  | { ok: false; code: "gone"; node: string; file: string; kept?: string };

/** Embed v3 body channel: one source text → the clone, compare-and-swap on
 *  the hash of what disk holds (`base_hash`). Throws with `.status` 409
 *  while a sync leg holds the clone, 400 when the post is malformed. */
export const applyBody = (
  env: WorkbenchEnv,
  name: string,
  body: { node: string; file: string; base_hash: string; text: string },
  frame?: string,
) => postJson<BodyAck>("/api/canvases/body", { name, env, ...body, ...fb(frame) });

/** One op of a canvas delta (canvas_snapshot.diff_views): the frame applies
 *  them in order. Opaque to this page beyond `op`. */
export interface DeltaOp {
  op: "upsert" | "rename" | "delete" | "edges" | "canvas";
  [key: string]: unknown;
}

export interface CanvasDelta {
  /** The disk revision this delta brings the frame to. */
  rev: number;
  /** The revision the frame is assumed to hold; null for a full state. */
  base_rev?: number | null;
  ops?: DeltaOp[];
  full?: boolean;
  /** Set (instead of ops) while the clone is mid-write; ask again shortly. */
  held?: string;
  /** The embed generation and the highest snapshot seq the host had applied
   *  in it when it cut this delta (null when none). The frame skips ops on
   *  nodes its own later, unacked snapshots touched: the user's change wins. */
  gen?: number | null;
  seq?: number | null;
}

/** Embed v3: diff(disk, what the frame holds), for `fused-embed-delta`.
 *  `full` asks for the whole state (the frame just hydrated). Throws with
 *  `.status` 409 while a sync leg holds the clone. */
export const getDelta = (env: WorkbenchEnv, name: string, full: boolean, frame?: string) =>
  getJson<CanvasDelta>(`/api/canvases/delta?${q(env, name)}&full=${full ? 1 : 0}${fq(frame)}`);

/** The frame applied (`ok`) or refused a delta: the host's picture of the
 *  frame moves to that revision, or is dropped so the next delta is full. */
export const ackDelta = (
  env: WorkbenchEnv,
  name: string,
  rev: number,
  ok: boolean,
  reason?: string,
  skipped?: string[],
  frame?: string,
) =>
  postJson<{ ok: boolean; rev: number }>("/api/canvases/delta/ack", {
    name,
    env,
    ...fb(frame),
    rev,
    ok,
    // The frame's own words for a refusal ("not hydrated yet" during boot),
    // so the server can tell a frame still booting from a real refusal.
    ...(reason !== undefined ? { reason } : {}),
    // Nodes the frame kept its own newer change for (it did not take this
    // delta's version of them): the server re-sends them once it has the
    // frame's snapshot.
    ...(skipped && skipped.length ? { skipped } : {}),
  });

/** Pull the server's canvas into the clone now (the "Server changes · Pull"
 *  chip). Clean clone: force pull; dirty: three-way merge, canvas.toml per
 *  node, local edits kept. Answers the status with `ok`; the page reads only
 *  the verdict (the new state follows on sync/events). `hard` (the sync
 *  drawer's Hard pull) skips the merge: the clone's local files are
 *  discarded (kept in the canvas trash) and the server's copy taken whole. */
export const pullCanvas = (env: WorkbenchEnv, name: string, hard = false) =>
  postJson<SyncStatus & { ok: boolean; error?: string | null }>(
    "/api/canvases/sync/pull",
    hard ? { name, env, hard: true } : { name, env },
  );

/** Publish the clone NOW, through the watcher's own push (sync/push): the
 *  sync strip's "Publish now" while the publish waits on a Claude session's
 *  turn. Answers the status with `ok` (the push landed). */
export const publishCanvas = (env: WorkbenchEnv, name: string) =>
  postJson<SyncStatus & { ok: boolean; error?: string | null }>("/api/canvases/sync/push", { name, env });

/** Ask the watcher to probe the server for changes now (the window or tab
 *  just came into focus) instead of on its next timed poll. Detect-only;
 *  a stale verdict arrives as the usual sync state (the Pull button). */
export const checkRemote = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; watching: boolean }>("/api/canvases/sync/check", { name, env });

/** Thrown by `startSync` when another fused-render process holds this
 *  clone's `.sync/<name>.lock` (409 `owned`). Keeps HttpError's `status` and
 *  `body` for callers that only read those. */
export class CanvasOwnedError extends Error {
  status = 409;
  owner: SyncOwner;
  body: unknown;
  constructor(owner: SyncOwner, body: unknown, message: string) {
    super(message);
    this.name = "CanvasOwnedError";
    this.owner = owner;
    this.body = body;
  }
}

/** Arm the clone watcher. A 409 `owned` (another process is this clone's one
 *  writer) is rethrown as `CanvasOwnedError` carrying `{pid, port, since}`;
 *  any other failure is the plain HttpError. */
export const startSync = async (env: WorkbenchEnv, name: string): Promise<SyncStatus> => {
  try {
    return await postJson<SyncStatus>("/api/canvases/sync/start", { name, env });
  } catch (e) {
    const owner = ownerFromError(e);
    if (owner) throw new CanvasOwnedError(owner, (e as { body?: unknown }).body, (e as Error).message);
    throw e;
  }
};

/** Take the clone over from the fused-render that owns it (the page's
 *  "Take over here" under the owned notice): the server asks that process
 *  to release its lock, then arms the watcher here. Success is sync/start's
 *  answer; a refusal is a `CanvasOwnedError` whose `message` says why
 *  (`code` `owner_too_old`: a build without the release route — close it
 *  there; `busy`: it is mid-publish — try again). */
export const takeoverSync = async (env: WorkbenchEnv, name: string): Promise<SyncStatus> => {
  try {
    return await postJson<SyncStatus>("/api/canvases/sync/takeover", { name, env });
  } catch (e) {
    const owner = ownerFromError(e);
    if (owner) throw new CanvasOwnedError(owner, (e as { body?: unknown }).body, (e as Error).message);
    throw e;
  }
};

/** The takeover's `owner_unreachable` refusal: the holder cannot be asked
 *  (its port is now this Fused's own after a restart, or nothing answers
 *  there). `canForceQuit` is the server's verdict that the pid is a live
 *  Fused process of this app — the page then offers "Force quit". Null for
 *  any other refusal. */
export const unreachableOwnerFromError = (e: unknown): { pid: number; canForceQuit: boolean } | null => {
  if (!e || typeof e !== "object") return null;
  const { status, body } = e as { status?: unknown; body?: unknown };
  if (status !== 409 || !body || typeof body !== "object") return null;
  const b = body as { code?: unknown; owner?: { pid?: unknown }; can_force_quit?: unknown };
  if (b.code !== "owner_unreachable") return null;
  return {
    pid: typeof b.owner?.pid === "number" ? b.owner.pid : 0,
    canForceQuit: b.can_force_quit === true,
  };
};

/** USER-PRESSED "Force quit": SIGTERM the Fused process holding this clone's
 *  lock when it can no longer be asked to hand over (see
 *  `unreachableOwnerFromError`). The server re-checks every guard (the pid is
 *  a Fused process, its port does not answer) before signalling. `freed`
 *  says the lock came off within the server's wait; the page re-arms through
 *  sync/start either way. */
export const forceQuitOwner = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; freed: boolean; pid: number | null; signalled: boolean }>(
    "/api/canvases/sync/force_quit_owner",
    { name, env },
  );

/** The four sync legs (embed_to_disk is the page's own: it fills that leg
 *  from its relay queue), disk_rev / watcher_epoch, and the lock owner. */
export const getSyncState = (env: WorkbenchEnv, name: string, frame?: string) =>
  getJson<SyncState>(`/api/canvases/sync/state?${q(env, name)}${fq(frame)}`);

/** The sync log ring (200 per canvas) after `after` (a seq; 0 = all held).
 *  `next` is the seq to pass on the following call. */
export const getSyncLog = (env: WorkbenchEnv, name: string, after: number) =>
  getJson<{ events: SyncLogEvent[]; next: number }>(
    `/api/canvases/sync/log?${q(env, name)}&after=${after}`,
  );

/** Same-origin URL of WS /api/canvases/sync/events (state / log / ping). */
export const syncEventsUrl = (env: WorkbenchEnv, name: string, frame?: string) =>
  (location.protocol === "https:" ? "wss://" : "ws://") +
  location.host +
  `/api/canvases/sync/events?${q(env, name)}${fq(frame)}`;

/** Spawn a Claude session on the canvas clone primed with the failing
 *  push's errors; attach the chat iframe with the returned run_id. */
export const fixWithClaude = (env: WorkbenchEnv, name: string) =>
  postJson<{ ok: boolean; run_id: string }>("/api/canvases/fix", { name, env });

/** Start Claude on a new canvas's clone with the starter composer's prompt
 *  (CanvasStarter); the run's chat opens in the window's panel. */
export const startCanvasWithClaude = (
  env: WorkbenchEnv,
  name: string,
  picks: { prompt: string; model: string; effort: string },
) => postJson<{ ok: boolean; run_id: string; dir: string }>("/api/canvases/start", { name, env, ...picks });

/** The token for `env`'s workbench — the CANVAS's env, so a deployment's canvas
 *  gets its own deployment's login, never the hosted one. */
export const getAccessToken = (env: WorkbenchEnv) =>
  getJson<{ access_token: string }>(`/api/canvases/token?env=${env}`, GUARD);

/** The D632 result frame `/api/ai` closes a text completion with. */
export interface AiTextResult {
  text: string;
  provider: string;
  finishReason: string;
  warnings: unknown[];
  usage: unknown;
  response: { id: string; modelId: string; timestamp: string };
  providerMetadata: Record<string, unknown>;
}

/** What `streamAiText` throws: `/api/ai`'s error type rides `type`. */
export interface AiStreamError extends Error {
  type?: string;
  status?: number;
}

function aiStreamError(status: number | undefined, error: unknown, fallback: string): AiStreamError {
  const said = error && typeof error === "object" ? (error as { type?: unknown; message?: unknown }) : {};
  const err = new Error(typeof said.message === "string" && said.message ? said.message : fallback) as AiStreamError;
  err.type = typeof said.type === "string" ? said.type : status === 409 ? "ai_unavailable" : "ai_error";
  err.status = status;
  return err;
}

/** One streamed text completion through the shell's own `/api/ai` relay
 *  (D1433): the AI gateway leg the canvas host runs for the embedded
 *  workbench. NDJSON `{type:"chunk",text}` lines, then `{type:"done"}`
 *  carrying the result frame — same reader as the AI Models playground's
 *  (apps/ai_models/playground/client.ts). `signal` aborting mid-stream
 *  closes the response, which cancels the turn on the server. */
/** A tool the model may call natively (D1460): the AI SDK's definition
 *  shape, as the embedded workbench's hooks hold it. */
export interface AiToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/** A frame of the stream that is not text: `turn` (the id tool results are
 *  posted under, first frame of a tools run) or `tool_call` (one call the
 *  model made; the caller answers it with `postAiToolResult`). */
export type AiStreamFrame =
  | { type: "turn"; id: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> };

export async function streamAiText(
  body: {
    provider: string;
    model: string;
    systemPrompt: string;
    prompt: string;
    effort?: string;
    tools?: AiToolDefinition[];
  },
  signal: AbortSignal,
  onChunk: (text: string) => void,
  onFrame?: (frame: AiStreamFrame) => void,
): Promise<AiTextResult> {
  const res = await fetch("/api/ai", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Fused": "1",
      // The Activity row's link: the canvas page that relayed the call.
      "X-Fused-Page": encodeURIComponent(window.location.pathname),
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!res.ok) {
    // Validation, a disabled agent and a missing binary all answer BEFORE
    // any stream exists, so the body here is one JSON object, not NDJSON.
    const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw aiStreamError(res.status, data?.error, `AI request failed (HTTP ${res.status})`);
  }
  if (!res.body) throw aiStreamError(res.status, null, "no response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: AiTextResult | null = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const frame = JSON.parse(line) as {
        type: string;
        text?: string;
        ok?: boolean;
        result?: AiTextResult;
        error?: unknown;
      };
      if (frame.type === "chunk") onChunk(frame.text || "");
      else if (frame.type === "turn" || frame.type === "tool_call") onFrame?.(frame as unknown as AiStreamFrame);
      else if (frame.type === "done") {
        // Errors after the first byte are demoted to an ok:false done frame
        // on a 200 (AI-1b) — this is the one place they surface.
        if (!frame.ok) throw aiStreamError(undefined, frame.error, "generation failed");
        result = frame.result ?? null;
      }
    }
  }
  if (!result) throw aiStreamError(undefined, null, "the stream ended without a result frame");
  return result;
}

/** Answer one `tool_call` frame of a tools run: the caller ran the tool,
 *  this unblocks the bridge the CLI is waiting on. 404 once the turn ended. */
export async function postAiToolResult(
  turnId: string,
  result: { id: string; content: string; isError?: boolean },
): Promise<void> {
  const res = await fetch(`/api/ai/turns/${encodeURIComponent(turnId)}/results`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fused": "1" },
    body: JSON.stringify(result),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw aiStreamError(res.status, data?.error, `tool result refused (HTTP ${res.status})`);
  }
}
