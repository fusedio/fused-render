// Server API wrappers. Non-ok responses throw with the server's error message.
import { canonFsPath } from "./path-url";
import { noteFsMutation, noteIndexLifecycle } from "@platform/lib/index-freshness";
import { outcomeFrom } from "@platform/lib/index-query";
import type { IndexQueryOutcome } from "@platform/lib/index-query";
import { currentPresencePage } from "@platform/lib/presence";
import type { PackedExperts } from "@platform/lib/experts";

export interface FdaState {
  // What THIS server process can read. Final for the process's lifetime.
  granted: boolean;
  // The two-stage verdict (shell/fda.py): this process cannot read, but a
  // fresh child of the app can — the grant landed, only a relaunch remains.
  pending_relaunch: boolean;
  // An fs route was refused and nobody has dismissed it yet.
  denied: boolean;
}

export interface Config {
  start_dir: string;
  home: string;
  // The Fused workspace dir (~/Fused) — the sidebar's "Fused" entry.
  fused_dir: string;
  version: string;
  // Version installed on disk (bundle Info.plist), null when unpackaged.
  // Drifts from `version` after a DMG install replaces the bundle under a
  // still-running process — ServerStatusBanner then asks for an app restart.
  installed_version: string | null;
  // Where shell code may write scratch files — bytes the app made and can
  // remake (`~/.fused-render/cache`), never the user's own folders. Path only:
  // the writer mkdirs it, and /api/fs/mkdir makes ONE level at a time.
  cache_dir: string;
  // Whether this machine can raise the OS file/folder dialog from the server
  // process (server/dirpicker.py) — false on a hosted deploy with no GUI
  // session, where `pickFile`/pick-folder answer 501 and a caller needs its own
  // fallback. One backend set raises both dialogs, hence the one flag.
  native_dir_picker: boolean;
  // Whether this server runs bots at all (server/routers/config.py) — false on
  // Windows, where the bot process manager is POSIX-only and every /api/bots
  // call answers 503. Absent from an older server: treated as available.
  bots_available?: boolean;
  // Whether this process can show the launcher panel (POST /api/launcher/show).
  launcher_available?: boolean;
  // Whether the status-bar terminal can start here (server/routers/config.py):
  // always true off Windows, and on Windows only with pywinpty installed (the
  // `[cli]` extra). Absent from an older server: treated as available.
  terminal_available?: boolean;
  // Do web links open as browser tabs (`browser_tabs_enabled`, SPEC §58)? Here,
  // not only in Prefs, because the shell decides before its first render.
  // Absent (older server) reads as off.
  browser_tabs_enabled?: boolean;
  // Self-update state (fused_render/update/mac.py) — present only when the
  // packaged mac app started the update manager; absent on dev servers and
  // the Linux package (it updates through its supervisor).
  update?: UpdateStatus;
  // Full Disk Access state (fused_render/shell/fda.py) — present only on the
  // packaged mac app when the probe is conclusive. Read through the one store
  // in platform/lib/fda.ts (FdaStrip + the onboarding FdaStep); absent means
  // render nothing and stop watching. `pending_relaunch`: a fresh child of
  // the app can read but this process cannot — the grant landed, relaunch to
  // apply. `denied` flips when this session hits a PermissionError on an fs
  // route — the moment the warning is worth showing; dismissing clears it
  // server-side until the next one.
  fda?: FdaState;
  // First-run wizard flag (fused_render/shell/onboarding.py). The shell
  // auto-shows the wizard while BOTH timestamps are null; `complete` and
  // `dismiss` are distinct writes (reached the end vs "skip for now").
  // Server-side, not localStorage: a port drift is a new origin.
  onboarding?: OnboardingState;
  /** The deep-link scheme the running app answers: `fused-render`
   *  (fused_render/_flavor.py). Read through platform/lib/flavor.ts, seeded
   *  before the first render. */
  scheme?: string;
  /** "Fused Render" — the brand as copy shows it. */
  display_name?: string;
  /** The .app folder's name as Finder and System Settings list it: "Fused
   *  Render", or "FusedRender" for an install from before the rename that no
   *  update has moved yet. */
  bundle_name?: string;
  // No claude_config gate here any more: the Claude Config app stopped being a
  // mounted html+py app and became native React over its own server bridge
  // (the Claude Code group of Preferences), so its availability is
  // GET /api/claude-config/status (useClaudeConfigStatus in
  // apps/claude_config), not a mount record.
}

export interface FsEntry {
  name: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
  ignored?: boolean; // matched by .gitignore inside a git repo (dimmed in the UI)
  // What git says about this entry, when the folder is inside a repo and git
  // has something to say — the name is tinted with it (styles/explorer.css).
  // A folder carries the most urgent state anywhere BENEATH it, so a collapsed
  // subtree can't hide a change; see fused_render/server/git_status.py for the
  // ranking. Absent means clean, not-in-a-repo, or a server that predates the
  // field — all three render undecorated, which is the same true statement:
  // there is nothing to point at.
  git?: GitEntryStatus;
  // Number of local commits not yet on the branch's upstream that touched this
  // entry (for a folder: anything beneath it). Independent of `git`. Absent
  // when zero, no upstream, or not in a repo.
  git_ahead?: number;
}

export type GitEntryStatus = "conflicted" | "modified" | "untracked" | "staged";

export interface ListResult {
  path: string;
  entries: FsEntry[];
  // The listing is a partial page: the directory has more entries than the
  // server's LIST_MAX_ENTRIES cap (or the remote listing was capped). Older
  // servers omit these two fields, so both are optional.
  truncated?: boolean;
  // Opaque continuation token for the next page — non-null only on the
  // resumable route (a local scandir can't resume). Pass
  // it back to listDir to fetch the next page.
  cursor?: string | null;
}

// One entry from GET /api/fs/walk. `rel` is a posix path relative to the
// walked directory; dir entries carry size null (same convention as FsEntry).
export interface WalkEntry {
  rel: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
  // No `ignored` flag here (unlike FsEntry): the walk does not consult
  // .gitignore at all, so there is no verdict to carry.
}

export interface WalkResult {
  path: string;
  entries: WalkEntry[];
  truncated: boolean; // hit the server's entry cap
}

// One entry per resolved template mode (SPEC PT-8), in order; the default is
// the first entry WITHOUT `conditional` (a gated template is never the default
// while normal ones exist). path is null for a sentinel mode (PT-12, e.g.
// "_render") — no template folder backs it, the shell knows what to do from
// the mode name alone. `conditional` marks a template whose condition.py gate
// has NOT been run yet (CT-12): stat no longer evaluates gates (they may do
// remote I/O), so the shell resolves them in the background via
// resolveConditions and shows the entry as pending until the verdict lands.
export interface TemplateEntry {
  mode: string;
  path: string | null;
  icon: string | null;
  conditional?: boolean;
  /** A native template (PT-6 amendment): the shell draws it, there is no
   *  page to frame. Set by the server on the stat entry. */
  native?: boolean;
  /** A canvas node template's entry (SPEC §53.2): offered only on its gate's
   *  explicit yes, and never under a git snapshot (lib/mode-visibility). */
  node?: boolean;
  /** The file's DEFAULT CANDIDATE although it is conditional (SPEC PT-8's one
   *  exception): set by the server on a `node` entry of a path shaped like a
   *  canvas node file, with Canvases on. The default only on the gate's
   *  explicit yes (lib/mode-visibility `defaultMode`). */
  prefer?: boolean;
}

export interface StatResult {
  path: string;
  name: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
  // False for a file on a read-only mount (or any path the user can't write).
  writable?: boolean;
  // /api/fs/write only: whether that write ADDED this path rather than
  // replacing one. The index stores names, so it is only re-scanned for the
  // first kind, and the search box's "indexing…" caption follows the same
  // rule rather than guessing (lib/index-freshness).
  created?: boolean;
  templates: TemplateEntry[];
  template_error?: string;
}

// Error thrown by the shared fetch helpers, carrying the HTTP status alongside
// the server's message. `.message` is exactly what it was before (the server's
// `error` string, else `HTTP <status>`), so callers that only read `.message`
// are unaffected; the extra `.status` lets client-side humanizers (lib/
// fs-actions friendlyFsError) branch on e.g. 404 without re-parsing the text.
//
// `.body` is the parsed response itself, for the caller whose server sends a
// STRUCTURED error — `/api/claude/agent`'s 500/504 `{error: {type, message,
// traceback}}` (apps/claude/protocol/agent.ts). An object `error` would
// otherwise reach `.message` as "[object Object]" with its fields gone.
export interface HttpError extends Error {
  status?: number;
  body?: unknown;
}
export function httpError(data: { error?: unknown } | null, status: number): HttpError {
  const said = data && typeof data.error === "string" ? data.error : "";
  const err = new Error(said || `HTTP ${status}`) as HttpError;
  err.status = status;
  err.body = data;
  return err;
}

// A caller's error message, for a catch block that must tell "the server
// answered and here is why" apart from "the request never reached it at
// all" — without it, `ModelsDock.tsx`'s unload/conflict rows and
// `useModelConflictNotify.ts`'s toast would say "check your connection and
// retry" unconditionally, discarding the server's own reason (a held
// conflict naming who holds it, an ownership refusal) even when the request
// plainly did reach the server and come back with one. An `HttpError` (any
// response the server answered, success or not — `.status` is set either
// way `getJson`/`postJson` throw) always has a real message; only a request
// that never got that far (a network failure, `fetch` itself rejecting) gets
// the connection text.
export function actionErrorMessage(err: unknown, connectionText: string): string {
  if (err && typeof err === "object" && "status" in err && typeof (err as HttpError).status === "number") {
    const message = (err as HttpError).message;
    if (message) return message;
  }
  return connectionText;
}

// `X-Fused-Source` (Job.source): who
// RAISED a job row, for presence suppression. Attached here — automatically,
// on every request this module's own two transports send — rather than left
// for each producer to opt into, because opting in is exactly what has been
// forgotten twice in live testing (image/video initially, then text
// generation): a producer that mints a job row without remembering to send
// this header just notifies forever, silently, and no test catches a missing
// opt-in. A caller's own explicit header (an `opts.headers` entry, spread
// AFTER this one below) still wins — this is only the ambient default, the
// same "explicit beats ambient" rule the server half of this fix applies in
// `fused_render/jobs.py`'s `upsert`. An empty presence page (no window has
// stamped one yet, e.g. a very first paint) sends no header at all rather
// than an empty one, so the server's own "empty source never suppresses"
// rule never has to special-case an empty-but-present header.
function ambientSourceHeaders(): Record<string, string> {
  const page = currentPresencePage();
  return page ? { "X-Fused-Source": encodeURIComponent(page) } : {};
}

// Exported for the rare caller that cannot route a request through
// `getJson`/`postJson` at all — today only the Playground's streamed
// `/api/ai` and `/api/ai/embed` calls (`apps/ai_models/playground/client.ts`),
// which need a raw `fetch` for the response body (`postJson` cannot stream,
// per that module's own header comment). Anything that CAN go through
// `getJson`/`postJson` gets this automatically and should not call it
// directly — see `ambientSourceHeaders`'s own comment above.
export function sourceHeader(): Record<string, string> {
  return ambientSourceHeaders();
}

// `signal` is what a folder change uses to abandon an in-flight index fetch,
// the same way it abandons a walk stream.
// getJson/postJson are exported so a feature that keeps its own typed wrappers
// in its own module (the Claude-config bridge, apps/claude_config/api.ts) speaks
// this exact transport rather than a second hand-rolled fetch: same thrown
// HttpError contract, and — the part that actually bites — the same X-Fused
// write guard, without which those endpoints answer 403.
export async function getJson<T>(
  url: string,
  opts?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<T> {
  const res = await fetch(url, {
    ...opts,
    headers: { ...ambientSourceHeaders(), ...(opts?.headers ?? {}) },
  });
  const data = await res.json();
  if (!res.ok) throw httpError(data, res.status);
  return data as T;
}

// One mutating-request helper for PUT, POST and DELETE — they differ only in
// the method and (DELETE) in having no request body. X-Fused forces a CORS
// preflight so a foreign page can't write blind (the D3 guard the
// reveal/write/clone endpoints require). `body` is optional so a bodyless
// DELETE shares this instead of duplicating the fetch/header/HttpError
// plumbing in its own function — `Content-Type` is only sent when there
// actually is a JSON body.
export async function mutateJson<T>(
  method: "PUT" | "POST" | "PATCH" | "DELETE",
  url: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string> },
): Promise<T> {
  const res = await fetch(url, {
    method,
    // Extra headers go AFTER the ambient default and the two fixed ones but
    // cannot replace the fixed two: the caller's are attribution (which may
    // deliberately override the ambient `X-Fused-Source`, e.g. a render's own
    // `sourceHeaders()`), and `X-Fused` is the CSRF-ish marker every mutation
    // carries.
    headers: {
      ...ambientSourceHeaders(),
      ...(opts?.headers ?? {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      "X-Fused": "1",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: opts?.signal,
  });
  const data = await res.json();
  if (!res.ok) throw httpError(data, res.status);
  return data as T;
}

const putJson = <T>(url: string, body: unknown) => {
  // See getPrefsShared: a write orphans the shared pre-write read.
  if (url !== "/api/prefs") return mutateJson<T>("PUT", url, body);
  prefsInFlight = null;
  // …and the answer is told to every OTHER tab and window (announcePrefs).
  return mutateJson<T>("PUT", url, body).then((next) => {
    announcePrefs(next as unknown as Prefs);
    return next;
  });
};
export const postJson = <T>(
  url: string,
  body: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string> },
) => mutateJson<T>("POST", url, body, opts);

// `home` / `fused_dir` are raw expanduser values and arrive with backslashes on
// Windows. Folded to the shell's canonical forward-slash form HERE, once, so no
// consumer has to remember to (drive-letter paths only: see canonFsPath).
export function getConfig(opts?: { signal?: AbortSignal }): Promise<Config> {
  return getJson<Config>("/api/config", opts).then((c) => ({
    ...c,
    home: typeof c.home === "string" ? canonFsPath(c.home) : c.home,
    fused_dir: typeof c.fused_dir === "string" ? canonFsPath(c.fused_dir) : c.fused_dir,
  }));
}

// -- Diagnostics bundle (SPEC §50; Preferences → Diagnostics) ----------------
/** What a bundle WOULD contain, without building it — cheap. */
export interface DiagnosticsPlan {
  files: number;
  bytes: number;
  /** Epoch seconds: the oldest log/sample the bundle reaches back to. */
  window_start: number;
  crash_reports: number;
}

/** The zip that was written (to the Desktop). */
export interface DiagnosticsResult {
  path: string;
  bytes: number;
}

/** `sinceS` is ABSOLUTE epoch seconds (not a duration); omitted = the
 *  server's default window (the larger of a day and since it booted). */
export function fetchDiagnosticsPlan(sinceS?: number): Promise<DiagnosticsPlan> {
  const q = sinceS ? `?since_s=${encodeURIComponent(sinceS)}` : "";
  return getJson<DiagnosticsPlan>(`/api/diagnostics/plan${q}`);
}

/** fused-render's saved UDF results on disk (SPEC §54.3). */
export interface UdfSavedStats {
  entries: number;
  bytes: number;
}

export function fetchUdfSavedStats(): Promise<UdfSavedStats> {
  return getJson<UdfSavedStats>("/api/udf/saved");
}

/** Deletes every saved UDF result; the next open of each UDF runs it fresh. */
export function clearUdfSaved(): Promise<{ cleared: UdfSavedStats }> {
  return mutateJson<{ cleared: UdfSavedStats }>("DELETE", "/api/udf/saved");
}

export interface DiagnosticsOptions {
  /** Absolute epoch seconds; omitted = server default window. */
  since_s?: number;
  /** Include the macOS unified log (`log show`): memory kills and App Nap,
   *  but it is the ONE slow step — 15-45 s. Off unless the user ticks it. */
  system_log?: boolean;
}

/** Builds the bundle. Sub-second without `system_log`, 15-45 s with it.
 *  postJson carries the `X-Fused: 1` write guard the endpoint requires. */
export function buildDiagnostics(opts: DiagnosticsOptions = {}): Promise<DiagnosticsResult> {
  return postJson<DiagnosticsResult>("/api/diagnostics", opts);
}

/** The Preferences build in flight, or the last one's outcome — held by the
 *  server so a page reopened mid-build re-attaches instead of offering a
 *  second (a POST while one runs is a 409). */
export interface DiagnosticsStatus {
  running: boolean;
  system_log: boolean;
  result: DiagnosticsResult | null;
  error: string | null;
}

export function fetchDiagnosticsStatus(): Promise<DiagnosticsStatus> {
  return getJson<DiagnosticsStatus>("/api/diagnostics/status");
}

/** `GET /api/health` (SPEC §50): the running server's identity. `started_at`
 *  is what the Diagnostics "since app started" window preset reads. */
export interface ServerHealth {
  boot_id: string;
  pid: number;
  started_at: number;
  uptime_s: number;
  version: string;
}

export function fetchServerHealth(): Promise<ServerHealth> {
  return getJson<ServerHealth>("/api/health");
}

// -- Full Disk Access nudge (fused_render/shell/fda.py) ----------------------
// Both are packaged-mac-only mutations: X-Fused via postJson, 404 elsewhere.
export function openFdaSettings(): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/fda/settings", {});
}

export function dismissFdaNudge(): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/fda/dismiss", {});
}

// -- Screen Recording (fused_render/capture, the canvas page's fast shot) ----
/** Open System Settings on the Screen Recording pane (409 off macOS). */
export function openScreenRecordingSettings(): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/capture/settings", {});
}

// -- First-run wizard flag (fused_render/shell/onboarding.py) ----------------
export interface OnboardingState {
  completed_at: number | null;
  dismissed_at: number | null;
  // When the wizard was first on screen (stamped by the first step write).
  // Third leg of the auto-show rule (shell/onboarding/state): a wizard that
  // has been opened is never auto-shown again. Optional: older server.
  opened_at?: number | null;
  // Which first run this is — the answer to "Do you already use Fused Workbench?" (server TRACKS).
  // Null until it is answered; a state from before the question reads
  // `local`. Optional: an older server does not send it (treated as local).
  track?: OnboardingTrack | null;
  // Per-step progress (the meter): what each step last reported about itself,
  // overruled server-side where the truth is cheap to see. Optional: an older
  // server does not send it. Rules live in shell/onboarding/progress.ts.
  stages?: Record<string, OnboardingStage>;
  // The optional Updates step (newsletter). Not a stage — never in the meter.
  // Optional: an older server does not send it.
  newsletter?: OnboardingNewsletter;
  version: number;
}

/** `local`: apps and AI on this machine. `workbench`: the desktop editor
 *  for Fused Workbench. Both end on the Home step. */
export type OnboardingTrack = "local" | "workbench";

export interface OnboardingNewsletter {
  email: string | null;
  subscribed_at: number | null;
  /** False = recorded locally only (no provider wired yet, server-side). */
  forwarded: boolean;
}

/** `n/a` = this machine has no such step; it leaves the denominator. */
export type OnboardingStageStatus = "pending" | "partial" | "complete" | "n/a";

export interface OnboardingStage {
  status: OnboardingStageStatus;
  /** Free-form notes the step left for reference (version found, account,
      model ids started). Merged on write; never read by a rule. */
  meta: Record<string, unknown>;
  updated_at: number | null;
}

export function getOnboarding(): Promise<OnboardingState> {
  return getJson<OnboardingState>("/api/onboarding");
}

export function completeOnboarding(): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/complete", {});
}

export function dismissOnboarding(): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/dismiss", {});
}

/** The wizard is on screen — stamps `opened_at` (the auto-show's third leg)
    without saying anything else. */
export function openedOnboarding(): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/opened", {});
}

/** The Git step's Install button (shell/git_tools.start_install): asks macOS
    for the Command Line Tools — Apple's dialog opens, the install happens
    outside the app. `install` is the verdict; the rest is a fresh snapshot. */
export interface GitInstallResult {
  ok: boolean;
  already: boolean;
  message: string;
}

export function installGit(): Promise<OnboardingState & { install: GitInstallResult }> {
  return postJson<OnboardingState & { install: GitInstallResult }>("/api/onboarding/git/install", {});
}

/** The Updates step: what is stored, plus `suggested` — a prefill guess (the
    global git `user.email`), or null. */
export function getNewsletter(): Promise<OnboardingNewsletter & { suggested: string | null }> {
  return getJson<OnboardingNewsletter & { suggested: string | null }>("/api/onboarding/newsletter");
}

/** Subscribe an address. Throws with the server's message on a bad address
    (400) or an unreachable provider (502); replies with the full snapshot. */
export function subscribeNewsletter(email: string): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/newsletter", { email });
}

/** The onboarding question's answer. Replies with the whole snapshot. */
export function setOnboardingTrack(track: OnboardingTrack): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/track", { track });
}

export function setOnboardingStage(
  stage: string,
  status: OnboardingStageStatus,
  meta?: Record<string, unknown>,
): Promise<OnboardingState> {
  return postJson<OnboardingState>("/api/onboarding/stage", { stage, status, meta: meta ?? {} });
}

// -- Is Claude Code usable (fused_render/claude_health.py) -------------------
//
// The proactive counterpart to the TroubleCard's reactive classification: these
// are the facts a first run can be TOLD, before a prompt has been spent finding
// them out. NOT on Config — /api/config is read on every page load, and each
// field here is backed by a process spawn behind a disk cache.

export interface ClaudeHealth {
  /** Whether the resolved binary is one we could actually run. A stale
      FUSED_RENDER_CLAUDE_BIN reports a `path` and `found: false`. */
  found: boolean;
  path: string | null;
  /** How it was found, and the reason this field exists rather than just a
      boolean. "path" means the app can see it unaided — nothing to say. "shell"
      means ONLY the user's login shell can, so the app's own PATH is the
      problem and the fix is the override, not another install. */
  source: "override" | "path" | "candidate" | "shell" | null;
  /** What `claude --version` said, or null when it would not tell us. */
  version: string | null;
  /** The lowest version this app's spawn line is known to work with. */
  min_version: string;
  /** Only ever true for a version we actually READ and that is below the
      floor — an unreadable version is never reported as outdated. */
  outdated: boolean;
  /** true / false / null-for-unknown, from `claude auth status` — the only
      party that actually knows, on every platform. null means it could not be
      asked (no runnable CLI, or one predating the subcommand), NOT that it said
      no: the UI may only offer a sign-in fix on an explicit `false`. */
  signed_in: boolean | null;
  /** Who, when signed in: the CLI's own `authMethod` ("claude.ai", "console",
      "apiKey", …) plus the claude.ai account's email / org / plan when it has
      one. An env token with no CLI answer reports as an API key. null when
      there is nothing to say. Read by the setup wizard's "Signed in" row.

      The COPILOT snapshot (`/api/copilot/health`, D10) says one of three:
      "copilot" (its own `copilot login`), "gh" (a `gh auth login` token the
      app hands it) or "token" (a token already in the environment) — worded
      by `agentAccountLine` in platform/lib/claude-health. The CODEX snapshot
      (`/api/codex/health`, docs/CODEX_BACKEND.md D10) says "chatgpt" or
      "api_key", with the ChatGPT plan in `plan` (or `planType`, Codex's own
      key, from a server that passes it through). The GEMINI snapshot
      (`/api/gemini/health`, docs/GEMINI_BACKEND.md D10) says "google",
      "api_key", "vertex" or "gateway", with the Google account's email when
      the CLI cached one. The OPENCODE snapshot (`/api/opencode/health`,
      docs/OPENCODE_BACKEND.md D10) says "local" (the default model is a
      `fused/…` local row — no account at all) or "providers" (at least one
      provider OpenCode reports as connected). The CURSOR snapshot
      (`/api/cursor/health`, docs/CURSOR_BACKEND.md D10) says "cursor" (a
      stored `cursor-agent login`, with its email and team as `org`) or
      "api_key" (`CURSOR_API_KEY`). */
  account: {
    method: string | null;
    email: string | null;
    org: string | null;
    plan: string | null;
    planType?: string | null;
    /** The COPILOT snapshot's user, from the CLI's own `account.getCurrentAuth`
     *  (login and GitHub host); absent or null when it could not say. */
    login?: string | null;
    host?: string | null;
  } | null;
  config_dir: string;
  /** `sys.platform`. Here so the UI never guesses which install line to show. */
  platform: string;
  /** The native install line for THIS platform, stated by the server rather
      than reconstructed here. */
  install_command: string;
  /** Found, and runnable-looking, but it would not report its own version.
      Silent before this existed; `doctor` is what makes it sayable. */
  broken: boolean;
  /** Why `--version` came back empty, as a clause ("it was still running
      after 10 seconds", "it exited with code 1 and said: …"). Copilot's
      snapshot only so far; absent or null everywhere else. */
  version_error?: string | null;
  /** "native" | "npm" | "brew" | "system" | … , or null when we
      could not tell. Only ever set from `claude doctor` or, failing that, the
      shape of the resolved path. */
  install_method: string | null;
  /** Whether `claude update` would actually change anything.
      `false` means it is a documented no-op here — a package manager owns the
      binary, or updates are switched off — and the UI must NOT offer to run it.
      `null` means we could not tell, which is not evidence against it. */
  updatable: boolean | null;
  /** What to actually run: `claude update`, or the owning manager's own upgrade
      line. null when we know the CLI cannot update itself and cannot name the
      command that would. */
  update_command: string | null;
  update_manager: string | null;
  /** Why an update would not work, in a sentence, when `updatable` is false. */
  update_blocked_reason: string | null;
  /** `claude doctor`'s own report, when it was run. Only measured while
      something already looks wrong — a healthy machine never pays for it. */
  doctor: ClaudeDoctor | null;
  /** Whether a TERMINAL can find `claude`, as opposed to this app. The native
      installer never edits an rc file, so the app can be fully working while
      `claude` in a terminal says "command not found". Only an explicit `false`
      — a login-shell probe that came back empty — may show the fix; `null`
      means unknown or not ours to say (an override). */
  on_shell_path: boolean | null;
  /** The exact rc-append line the one-click fix runs, shown before it runs.
      null when there is nothing safe to offer (fish, a binary outside the
      home directory). */
  path_fix_command: string | null;
  checked_at: number;
}

/** What `claude doctor` said about its own installation. */
export interface ClaudeDoctor {
  install_method: string | null;
  /** The CLI's own problem/fix pairs, verbatim. Better than anything we could
      infer, and the reason the broken-install card has something to show. */
  warnings: { problem: string; fix: string }[];
  text: string;
}

/** One run of the installer or of `claude update`, as the server holds it. */
export interface ClaudeInstallStatus {
  action: "install" | "update" | null;
  state: "idle" | "running" | "done" | "error";
  detail: string;
  /** The child's own output, verbatim — a 403 from downloads.claude.ai and a
      proxy eating the TLS handshake are different problems with different
      fixes, and a reworded message throws both away. */
  output: string;
  error: string | null;
  command: string | null;
  started_at: number | null;
  finished_at: number | null;
}

export function getClaudeHealth(): Promise<ClaudeHealth> {
  return getJson<ClaudeHealth>("/api/claude/health");
}

/** Re-probe, ignoring the cache — what "Check again" means after the user has
    gone and installed or signed into something. */
export function refreshClaudeHealth(): Promise<ClaudeHealth> {
  return postJson<ClaudeHealth>("/api/claude/health/refresh", {});
}

/** Run the native installer, or `claude update`, on this machine.
    Rejects with the server's own sentence when it refuses — an update that
    would no-op comes back as a 409 naming the command that would work. */
export function startClaudeInstall(
  action: "install" | "update" = "install",
): Promise<ClaudeInstallStatus> {
  return postJson<ClaudeInstallStatus>("/api/claude/install", { action });
}

export function getClaudeInstall(): Promise<ClaudeInstallStatus> {
  return getJson<ClaudeInstallStatus>("/api/claude/install");
}

/** Append the PATH line to the user's shell profile — the fix for a CLI the
    app can see and the terminal cannot. Rejects with the server's sentence
    when it refuses (a shell it cannot safely edit, an unwritable rc file). */
export function linkClaudePath(): Promise<{
  ok: boolean;
  rc_file?: string;
  line?: string;
  already?: boolean;
  error?: string;
}> {
  return linkAgentPath("claude");
}

/** A browser sign-in, as the server holds it.

    There is no `output` here, unlike the install record. The child's lines carry
    the authorize URL's `state` and `code_challenge`, so the server keeps its
    tail in memory and surfaces only the one derived sentence in `error` — and,
    while the sign-in is open, the fallback address in `url`. */
export interface ClaudeLoginStatus {
  in_flight: boolean;
  started_at: number | null;
  /** The child's own diagnosis when a sign-in ended without signing in. */
  error: string | null;
  /** A DEVICE-CODE sign-in's two facts (Copilot and Codex, D10 of both contracts):
   *  the code to type and the page to type it on. Meaningful ONLY while
   *  `in_flight` — the record keeps the last flow's after it ends, so a reader
   *  must never show it otherwise. Absent for Claude, whose browser sign-in
   *  needs no code. */
  detail?: { code: string; url: string } | null;
  /** Claude only, and only while `in_flight`: the sign-in address the CLI
   *  printed for a browser it could not open (WSL, ssh). That page hands out a
   *  code, which goes back through `submitAgentLoginCode`. */
  url?: string | null;
  /** Copilot only: "plaintext" when GitHub accepted the sign-in and the CLI had
   *  no system keychain to save it in (WSL, a headless Linux box). The page
   *  then offers the person the choice of a plain file:
   *  `startAgentLogin(backend, { plaintext: true })`. */
  needs?: "plaintext" | null;
}

/** Start a browser sign-in. The CLI opens the page and completes on its own
    loopback callback — normally no code is pasted (the fallback for a browser
    that did not open is `submitAgentLoginCode`). Rejects with the server's
    sentence when one is already waiting. */
export function startClaudeLogin(): Promise<ClaudeLoginStatus> {
  return postJson<ClaudeLoginStatus>("/api/claude/login", {});
}

export function getClaudeLogin(): Promise<ClaudeLoginStatus> {
  return getJson<ClaudeLoginStatus>("/api/claude/login");
}

export function cancelClaudeLogin(): Promise<ClaudeLoginStatus & { canceled: boolean }> {
  return postJson<ClaudeLoginStatus & { canceled: boolean }>(
    "/api/claude/login/cancel", {});
}

// -- The same doors, PER AGENT (docs/COPILOT_BACKEND.md D10) ----------------
//
// `/api/copilot/*`, `/api/codex/*` (docs/CODEX_BACKEND.md D10),
// `/api/gemini/*` (docs/GEMINI_BACKEND.md D10), `/api/opencode/*`
// (docs/OPENCODE_BACKEND.md D10) and `/api/cursor/*` (docs/CURSOR_BACKEND.md
// D10) — `health,
// health/refresh, install, login, login/cancel, link-path` — answer the same
// bodies as the Claude ones above, so one set of functions keyed on the
// backend id serves every agent — `useAgentSetup(backend)` in claude-setup.ts
// is the caller. The Claude-named functions stay for every reader that
// predates the second agent. `doctor` is Claude-only (no twin in either
// contract) and is not generalised.

/** Each agent's route segment; an id not here (or none) is Claude's. */
const AGENT_ROUTES: Record<string, string> = { claude: "claude", copilot: "copilot", codex: "codex", gemini: "gemini", opencode: "opencode", cursor: "cursor" };

function agentRoute(backend: string, tail: string): string {
  return `/api/${AGENT_ROUTES[backend] ?? "claude"}/${tail}`;
}

/** `linkClaudePath`, for any agent's CLI. */
export function linkAgentPath(backend: string): Promise<{
  ok: boolean;
  rc_file?: string;
  line?: string;
  already?: boolean;
  error?: string;
}> {
  return postJson(agentRoute(backend, "link-path"), {});
}

export function getAgentHealth(backend: string): Promise<ClaudeHealth> {
  return getJson<ClaudeHealth>(agentRoute(backend, "health"));
}

/** `evenIfOff`: the first-run Agent step's opt-in past the D17 switch
 *  (`{"even_if_off": true}`), accepted by refresh, install and login on the
 *  non-Claude agents' routes; Claude's routes have no switch to skip and
 *  ignore it. Every other caller leaves it off and gets today's 400. */
export interface AgentSetupOpts {
  evenIfOff?: boolean;
}

const offFlag = (opts?: AgentSetupOpts) => (opts?.evenIfOff ? { even_if_off: true } : {});

export function refreshAgentHealth(backend: string, opts?: AgentSetupOpts): Promise<ClaudeHealth> {
  return postJson<ClaudeHealth>(agentRoute(backend, "health/refresh"), offFlag(opts));
}

export function startAgentInstall(
  backend: string,
  action: "install" | "update" = "install",
  opts?: AgentSetupOpts,
): Promise<ClaudeInstallStatus> {
  return postJson<ClaudeInstallStatus>(agentRoute(backend, "install"), { action, ...offFlag(opts) });
}

export function getAgentInstall(backend: string): Promise<ClaudeInstallStatus> {
  return getJson<ClaudeInstallStatus>(agentRoute(backend, "install"));
}

export function startAgentLogin(
  backend: string,
  opts?: { plaintext?: boolean } & AgentSetupOpts,
): Promise<ClaudeLoginStatus> {
  return postJson<ClaudeLoginStatus>(
    agentRoute(backend, "login"), { ...(opts?.plaintext ? { plaintext: true } : {}), ...offFlag(opts) });
}

export function getAgentLogin(backend: string): Promise<ClaudeLoginStatus> {
  return getJson<ClaudeLoginStatus>(agentRoute(backend, "login"));
}

export function cancelAgentLogin(backend: string): Promise<ClaudeLoginStatus & { canceled: boolean }> {
  return postJson<ClaudeLoginStatus & { canceled: boolean }>(
    agentRoute(backend, "login/cancel"), {});
}

/** The paste fallback of a Claude sign-in: the code its sign-in page showed. */
export function submitAgentLoginCode(backend: string, code: string): Promise<ClaudeLoginStatus> {
  return postJson<ClaudeLoginStatus>(agentRoute(backend, "login/code"), { code });
}

// -- The agent catalog (GET /api/agent-backends, D11) -------------------------
//
// What each agent CAN do and which models/efforts/modes it offers, stated by
// the server's registry rather than hand-synced here. `backends` holds only
// the ENABLED ones (D17), in order; `all` every one, disabled included, for the
// Preferences switches. Read through platform/lib/agent-backends, which caches
// and subscribes; nothing else should call this directly.

export interface AgentCaps {
  plan_mode: boolean;
  live_model_switch: boolean;
  live_mode_switch: boolean;
  snapshots: boolean;
  artifacts: boolean;
  worktrees: boolean;
  bg_tasks: boolean;
  ask_user: boolean;
  terminal_mirror: boolean;
  mid_turn_messages: boolean;
}

export interface AgentBackendRow {
  id: string;
  /** "Claude" / "Copilot" / "Codex" / "Gemini" / "OpenCode" / "Cursor" — the word every surface names the agent by. */
  label: string;
  enabled: boolean;
  /** `reasoning: false` marks a model its CLI takes no effort for (the spawn
   *  drops a chosen effort rather than fail); absent reads as true. `efforts`
   *  is the list THIS model takes when the server knows it per model
   *  (Copilot's `models.list`, carried in its health snapshot): `[]` means
   *  none — the effort pill is hidden — and absent means the row's
   *  `efforts`. `default_effort` is the CLI's own default for the model when
   *  it said. `category` / `vendor` / `multiplier` are facts the CLI
   *  published beside the id (Copilot's picker category and billing
   *  multiplier), carried, not acted on. */
  models: {
    id: string;
    label: string;
    reasoning?: boolean;
    efforts?: string[];
    default_effort?: string;
    category?: string | null;
    vendor?: string | null;
    multiplier?: number | null;
  }[];
  default_model: string;
  efforts: string[];
  modes: string[];
  caps: AgentCaps;
  /** The agent's health snapshot, same keys as `/api/<agent>/health`; null
   *  when the catalog was built without one. */
  health: ClaudeHealth | null;
}

export interface AgentCatalog {
  backends: AgentBackendRow[];
  default: string;
  all: AgentBackendRow[];
}

export function getAgentBackends(): Promise<AgentCatalog> {
  return getJson<AgentCatalog>("/api/agent-backends");
}

/** `claude doctor` on demand — what the CLI thinks of its own installation. */
export function runClaudeDoctor(): Promise<{
  ok: boolean;
  doctor: ClaudeDoctor | null;
  path?: string;
  error?: string;
}> {
  return postJson("/api/claude/doctor", {});
}

// -- Self-update (fused_render/server/routers/update.py) ---------------------

export interface UpdateStatus {
  // idle | checking | available | installing | installed | error
  state: string;
  // INFORMATIONAL ONLY — every method takes the same install path (D767): the
  // app downloads the signed DMG and swaps its own bundle. brew: that bundle
  // happens to be Homebrew-managed (the app still never runs brew); dmg: it
  // is not; none: not updatable. Nothing in the UI branches on this.
  method: string;
  latest_version: string | null;
  // Bytes downloaded so far (dmg method only).
  progress: number | null;
  // Total bytes to download, from the download response's Content-Length —
  // the manifest itself carries no size field. Null when the CDN omits that
  // header, in which case the UI falls back to showing MB downloaded.
  progress_total: number | null;
  // Which half of an install is running: "downloading" while the DMG streams,
  // "installing" from the mount to the swap; null outside state "installing".
  phase?: "downloading" | "installing" | null;
  error: string | null;
  // Null for every packaged install (D767: one install path, no terminal
  // command). Set only by the CLI/PyPI check-only manager, whose update IS a
  // terminal command; the Updates dock shows it copyable.
  manual_command: string | null;
  // True only for the dev-run manager (mac.DEV_MANAGER_ENV): it looks but never
  // swaps, so the badge draws "Update available" without its Update button.
  // Absent on a packaged app's older server; treat missing as false.
  check_only?: boolean;
  // Why the LAST CHECK could not answer (offline, a manifest that did not
  // verify), or null. Distinct from `error`, which belongs to an install. The
  // manual check reads it to say "Couldn't check" instead of "Up to date".
  check_error?: string | null;
  // The older version a rollback staged or is installing (Settings › General
  // › Roll back), until the restart runs it. Absent on an older server.
  rollback?: string | null;
  // Why the last rollback did not finish, or null.
  rollback_error?: string | null;
  // After a rollback: updates are held through this version, until a newer
  // release ships or the user resumes them.
  hold?: string | null;
}

export interface RollbackOption {
  version: string;
  date: string | null;
  notes: string | null;
  // The data changes this release predates, in the user's words. Non-empty
  // means rolling back is not recommended.
  crossed: string[];
}

export interface RollbackOptions {
  running: string;
  options: RollbackOption[];
  error: string | null;
  supported: boolean;
}

export function getRollbackOptions(): Promise<RollbackOptions> {
  return getJson<RollbackOptions>("/api/update/rollback");
}

export function startRollback(version: string): Promise<UpdateStatus> {
  return postJson<UpdateStatus>("/api/update/rollback", { version });
}

export function resumeUpdates(): Promise<UpdateStatus> {
  return postJson<UpdateStatus>("/api/update/resume", {});
}

export function updateCheck(): Promise<UpdateStatus> {
  return postJson<UpdateStatus>("/api/update/check", {});
}

// `expectedVersion`: the `latest_version` the caller had on screen — the
// server compares it against what its own pre-install recheck confirms is
// actually current and defers instead of installing on a mismatch, so a
// stale button can never land a different version than the one the user
// saw and clicked (fused_render/update/mac.py's UpdateManager.install).
export function updateInstall(expectedVersion?: string | null): Promise<UpdateStatus> {
  return postJson<UpdateStatus>("/api/update/install", {
    expected_version: expectedVersion ?? null,
  });
}

export function listDir(fsPath: string, cursor?: string | null): Promise<ListResult> {
  let url = "/api/fs/list?path=" + encodeURIComponent(fsPath);
  if (cursor) url += "&cursor=" + encodeURIComponent(cursor);
  return getJson<ListResult>(url);
}

// Brief cross-mount dedupe for a directory's FIRST listing page. On navigation
// the app paints a listing scaffold whose Listing kicks off /api/fs/list in
// parallel with the slow /api/fs/stat; when stat resolves, the real preview
// mounts a fresh Listing for the SAME path. Without this cache that second
// mount would re-issue the identical request and throw the parallel fetch away.
// So the initial (non-cursor, un-refreshed) listing goes through here: a call
// within the short TTL of an earlier one for the same path reuses its promise.
// A rejected promise evicts at once (errors never stick); the TTL keeps the
// window small so a later navigation back to the same dir always re-reads,
// matching stat's freshness posture (the dir-watch socket refresh bypasses this
// entirely — it must see live data).
//
// ANY SUCCESSFUL FS MUTATION EMPTIES THIS MAP (clearListPrefetch, called from
// noteAfter below — add nothing that mutates the filesystem outside it). Without
// that it was a five-second window in which a moved file could still be painted
// in the folder it had left, and the report was "dragging a file onto a
// breadcrumb COPIES it": the spring-load navigates to the crumb (caching that
// listing) and unmounts the source listing with its dir-watch, the drop moves
// the file for real, and navigating back to the source within the TTL is a FRESH
// mount — refresh === 0, so useDirListing reads through here and repaints the
// pre-move listing. One file in two folders, self-healing after 5s.
//
// The WHOLE map goes, never one path: a rename touches two directories, a
// recursive delete a subtree, and a compress writes a sibling — path arithmetic
// over that buys nothing and can be wrong. The cache only exists to dedupe a
// double-fetch inside a single navigation, so its useful lifetime is about a
// second; over-evicting costs one extra /api/fs/list on the next navigation.
const LIST_PREFETCH_TTL_MS = 5000;
const listPrefetch = new Map<string, { promise: Promise<ListResult>; ts: number }>();

// Forget every cached listing. Three callers, each covering what the others
// cannot — the split is the point, so keep it accurate:
//
//   noteAfter, below           every mutation THIS module performs.
//   the dir-watch socket       a change made by anything else to the ONE folder a
//   (listing/useDirListing)    mounted listing is watching: an editor, Claude, a
//                              git checkout. Not a general backstop — it covers
//                              only that folder, only while it is mounted, and
//                              never (say) a crumb drop's destination.
//   window._fusedFsChanged     a write from inside a preview iframe — its own JS
//   (installed in main.tsx)    realm with its own copy of this module, so nothing
//                              here sees its fetches. static/runtime.js reports
//                              writeFile / uploadFile / mkdir / runPython up the
//                              same-origin ancestor chain. This is the only cover
//                              for a template view of a FILE, which mounts no
//                              listing and so has no watcher at all.
//
// This map only protects a listing that mounts (or re-fetches) AFTER the
// clear — it says nothing to a listing already sitting on screen, which is
// why window._fusedFsChanged also calls listing/fsChangeBus.ts's
// `notifyFsChanged` right alongside `clearListPrefetch`: that is the half
// that reaches an ALREADY-MOUNTED useDirListing (e.g. an Explorer pane open
// on a repo while the git template's stage/unstage runs in another pane,
// which rewrites `.git/index` and so moves no watched directory's mtime).
export function clearListPrefetch(): void {
  listPrefetch.clear();
}

export function prefetchListDir(fsPath: string): Promise<ListResult> {
  const hit = listPrefetch.get(fsPath);
  if (hit && Date.now() - hit.ts < LIST_PREFETCH_TTL_MS) return hit.promise;
  const promise = listDir(fsPath);
  listPrefetch.set(fsPath, { promise, ts: Date.now() });
  promise.catch(() => {
    // Evict only if still the same entry (a newer prefetch may have replaced it).
    if (listPrefetch.get(fsPath)?.promise === promise) listPrefetch.delete(fsPath);
  });
  return promise;
}

export function walkDir(fsPath: string, opts?: { hidden?: boolean }): Promise<WalkResult> {
  let url = "/api/fs/walk?path=" + encodeURIComponent(fsPath);
  if (opts?.hidden) url += "&hidden=1";
  return getJson<WalkResult>(url);
}

// GET /api/index/search (`fmt=columns`) has no client here any more.
//
// It served the in-folder search's whole-folder corpus, which the browser then
// ranked; both the home box and the in-folder box ask `/api/index/rank` per
// query now, and there is no browser-side ranker left to feed a corpus to.
// The SERVER route stays regardless: it is the `fused.fileIndex.search`
// bridge contract that user pages are written against.

// GET /api/index/rank — filters AND ranks server-side, and answers with the
// top rows. Both search boxes in the app call this, and only this: the home
// box, and the in-folder box (listing/useListingSearch).
//
// The corpus route above is the other shape of the same index, and the
// difference is the whole point: `indexSearch` hands the browser every entry
// under the root (19.8 MB on a 164k-entry home, capped so most of a big home
// was unfindable) and ranks locally; this is a few KB per query and can see
// the whole index.
//
// `positions` are NOT on the wire: the caller re-runs `fuzzyMatch(q, rel)`
// over the rows it got back, so platform/lib/fuzzy.ts stays the single source
// of truth for what highlights. A miss is a normal 200 with covered:false,
// same as the corpus.
//
// `score`/`tier`/`depth`/`longest_run` are also NOT on the wire: they drove
// `_rank_sql`'s ORDER BY server-side, but nothing here re-sorts an already-
// ranked row (`listing/ranked-hits.ts` returns hits in the order the server
// sent them), so the server stops at computing them and never returns them.
export interface IndexRankHit {
  rel: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
}

// Why a ranked answer is what it is. `""` is a real answer; the rest are the
// five ways the index cannot give one, and they are NOT interchangeable —
// `uncovered` is fixed by scanning the folder, `scanning` by waiting, and the
// other three never. Two places switch on this: listing/index-source picks the
// in-folder box's next STEP from it, and explorer/lib/home-search's
// `indexGap` turns it into what either box tells the user. `mount` /
// `package` / `ignored` / `disabled` / `fda` are all permanently uncoverable
// from here — none of them is fixed by scanning, so both boxes just report
// the gap and wait for a real boundary rather than polling for one. `disabled`
// is nominally fixable (turning the indexing preference back on), but there is
// no server signal to poll for "the user flipped a switch in Preferences", so
// it is treated the same as the rest.
// `fda` is `disabled`'s sibling: the packaged mac app has no Full Disk Access,
// so no scan may start (shell/index_gate.py — a home walk would prompt per
// protected folder). Fixable by the user, but only through a grant plus a
// relaunch, so the client offers THAT and never a scan.
export type RankReason =
  | ""
  | "mount"
  | "package"
  | "ignored"
  | "disabled"
  | "fda"
  | "uncovered"
  | "scanning";

export interface IndexRankResult {
  covered: boolean;
  // WHY this answer is what it is — "" when the index answered outright, else
  // "mount" | "package" | "ignored" | "disabled" | "uncovered" | "scanning".
  // The in-folder search picks its source from this (listing/index-source);
  // the client deliberately holds no copy of the rules behind it, because the
  // mount policy is MountGuard's and the ignore list is the scan config's.
  reason: RankReason;
  hits: IndexRankHit[];
  // More matched than were returned: more than `limit` survived ranking.
  // Index-backed search scores every matched row in one SQL statement with
  // no candidate cap to hit — this is the only way `truncated` can be true.
  truncated: boolean;
  total: number;
  // The directory `hits` are relative to — the box's own root for a plain
  // query, or wherever `resolve_query` (fused_render/index/query.py) walked a
  // `~`/`/`-leading query out to. Not the box's root in general: a caller
  // that joins `rel` onto a path (`answerFrom`, home-search.ts) must join it
  // onto THIS, not onto whatever it asked with.
  base: string;
  // Which matcher actually ran: "substring" (today's `LIKE`-style pass,
  // scored and ordered by `_rank_sql`) or "glob" (a `*`/`**` pattern,
  // full-matched with no scoring at all — `_glob_sql`). Callers that
  // recompute highlight positions client-side (`answerFrom`/`narrowAnswer`,
  // `listing/ranked-hits.ts`) need this: a glob hit is not necessarily a
  // substring of the query text at all (`*.csv` matching `report.csv` has no
  // literal `"*.csv"` anywhere in the path), so re-running a substring test
  // over it and dropping what fails would silently discard real hits.
  mode: "substring" | "glob";
  // What `resolve_query` (fused_render/index/query.py) actually matched
  // against, after peeling off any leading base and expanding whitespace
  // into wildcards — always populated,
  // in BOTH modes, but only meaningful for highlighting when `mode ===
  // "glob"`: that is the one case a hit's `rel` is not promised to be a
  // literal substring of `pattern`, so recomputing highlight positions needs
  // the exact pattern text, not the raw query. The browser cannot recompute
  // this itself: the base walk is filesystem-dependent (`os.path.isdir`
  // against the server's own disk), so the server that just walked it is the
  // only place that can produce it. `globMatch` (platform/lib/fuzzy.ts)
  // matches `pattern` against `h.rel`, never the raw typed query.
  pattern: string;
  // No `fresh`/`age_s`/`updated`/`root`: those are `search_under`'s wire
  // fields (`IndexCorpus`/the walk-search path), load-bearing there for the
  // in-folder corpus box's "indexing…" caveat. `search_ranked` used to
  // compute and return the same three by copy-paste from `search_under`
  // directly above it, but nothing here ever read them — no caller
  // destructured `fresh`/`age_s`/`updated`/`root` off an `indexRank()`
  // response. See DECISIONS.md.
  //
  // Server-side breakdown of `api_index_rank`'s own handler time — the same
  // three numbers its DEBUG/WARNING log line computes. Optional: an older
  // server (or any response predating this field) simply omits it, and
  // callers must not assume its presence (FilesHome's slow-search warning is
  // the only reader today).
  timing?: {
    total_ms: number;
    lane_wait_ms: number;
    worker_ms: number;
  };
}

export function indexRank(
  fsPath: string,
  query: string,
  opts: { signal?: AbortSignal; limit?: number; ranked?: boolean } = {},
): Promise<IndexRankResult> {
  const params = new URLSearchParams({ root: fsPath, q: query });
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  // Omitted entirely when unset — the route defaults to `ranked=true`
  // (D720), so a caller that never passes it (the warm-up/source-selection
  // probes) gets exactly the same answer it always did.
  if (opts.ranked !== undefined) params.set("ranked", String(opts.ranked));
  return getJson<IndexRankResult>("/api/index/rank?" + params.toString(), {
    signal: opts.signal,
  });
}

// GET /api/index/status with no run id — the state of the most recent scan,
// which is what a page that just loaded can ask about (it has no run id, but
// the startup scan may well be running).
export interface IndexStatus {
  // A scan is in flight. Independent of has_index: a rescan keeps serving the
  // last completed generation, so this means "say indexing…", not "stop using
  // the index".
  scanning: boolean;
  has_index: boolean;
  files_indexed: number; // rows in the last COMPLETED index
  last_completed_at: number | null;
  running: boolean; // the polled run specifically (== scanning with no run_id)
  run_id: string | null;
  root: string | null;
  phase: string;
  dirs: number;
  files: number; // this run's NEWLY-walked count — a reused (unchanged) dir's
  // files are NOT in here, they're in `reused` below (index/store.py's `Sink`
  // keeps the two separate: `files` credits a dir this run actually re-stat'd,
  // `reused` credits one it skipped via cache). A live "N files so far" line
  // has to add the two together to mean the same thing `files_indexed` means
  // once the scan finishes — `files` alone undercounts by however much of the
  // tree was unchanged, which is usually most of it on a rescan.
  reused: number;
  error: string | null;
}

export function indexStatus(signal?: AbortSignal): Promise<IndexStatus> {
  return getJson<IndexStatus>("/api/index/status", { signal });
}

// Preferences > Indexing. `roots` is what the scheduler scans (defaulted to
// the home dir server-side); `ignore` is the prune list; `defaults` is what
// "Restore defaults" restores to.
export interface IndexConfig {
  roots: string[];
  configured_roots: string[];
  ignore: string[];
  defaults: string[];
  location: string;
  // Set by a write: the saved rules no longer match the ones the index was
  // built under, so a reconciling scan was started (rescan_run_id).
  needs_rescan?: boolean;
  rescan_run_id?: string | null;
}

export function getIndexConfig(): Promise<IndexConfig> {
  return getJson<IndexConfig>("/api/index/config");
}

export function putIndexConfig(body: {
  roots?: string[];
  ignore?: string[];
}): Promise<IndexConfig> {
  return mutateJson<IndexConfig>("POST", "/api/index/config", body);
}

// With no `root` this scans EVERY configured root, so the answer is a list.
// `run_id`/`root` are the first run's, kept for callers that want just one.
export function startIndexScan(opts: { root?: string; full?: boolean } = {}): Promise<{
  run_id: string;
  root: string;
  runs: { run_id: string; root: string }[];
}> {
  return mutateJson("POST", "/api/index/scan", opts);
}

// POST /api/index/scan-folder — "cover this folder, someone is searching it".
//
// The in-folder search's answer to a folder the index has never visited, which
// used to be answered by a live streamed walk. Never an error and every "no"
// is durable (`why`: refused / debounced), because the caller is a search box:
// a refusal it could read as transient would be retried at keystroke rate.
export interface FolderScanRequest {
  started: boolean;
  why: "started" | "joined" | "debounced" | "refused";
  run_id: string | null;
  root: string;
}

// Deliberately not abortable: aborting the FETCH would not stop the scan it
// asked for, so a caller that dropped the reply would only lose the `why`.
export function requestFolderScan(fsPath: string): Promise<FolderScanRequest> {
  return mutateJson("POST", "/api/index/scan-folder", { path: fsPath });
}

// POST /api/index/query and /api/index/ask — read-only SQL over the index, and
// the same thing from a question in English (index/specs/query.md §5).
//
// NOT through mutateJson, for two reasons: it throws on a non-2xx, and a
// refused `ask` returns a 400 whose body carries the compiled `sql` the user
// needs to see — throwing would drop it. And deliberately NOT through
// noteAfter/noteFsMutation: a query changes nothing, so marking a folder dirty
// would drop it to a live walk for the rest of the session for no reason.
// The X-Fused header is still required (both routes execute a caller-shaped
// statement, so both are guarded).
export async function runIndexQuery(
  body: { sql: string; limit?: number },
): Promise<IndexQueryOutcome> {
  return indexQueryPost("/api/index/query", body);
}

export async function askIndex(
  body: { prompt: string; limit?: number },
): Promise<IndexQueryOutcome> {
  return indexQueryPost("/api/index/ask", body);
}

async function indexQueryPost(url: string, body: unknown): Promise<IndexQueryOutcome> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fused": "1" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, sql: null, error: (e as Error).message };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // outcomeFrom turns a null body into `HTTP <status>`, which is the honest
    // message when the server did not answer JSON at all.
  }
  return outcomeFrom(res.status, data);
}

export function deleteIndex(): Promise<{ deleted: boolean }> {
  // The corpus any open search fetched predates the delete; without this
  // signal nothing refetches it — the filesystem didn't change, so no
  // dir-watch refresh ever arrives (lib/index-freshness).
  return mutateJson<{ deleted: boolean }>("POST", "/api/index/delete", {}).then((r) => {
    noteIndexLifecycle();
    return r;
  });
}

// One hit from POST /api/search/files (the AI search's execution engine — one
// SQL query against the app's file index, the only engine). `path` is absolute.
export interface SearchFileEntry {
  path: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
}

export interface SearchFilesResult {
  entries: SearchFileEntry[];
  truncated: boolean;
}

// File search from a filter spec (see apps/explorer/lib/ai-search), scoped to
// whatever the index has scanned — home by default. Takes a signal because a new
// search must be able to abandon the previous one mid-flight. A missing or
// unreadable index is an ERROR here (503/502), never an empty result: see the
// server's search.py.
export async function searchFiles(
  spec: unknown,
  signal?: AbortSignal,
): Promise<SearchFilesResult> {
  const res = await fetch("/api/search/files", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fused": "1" },
    body: JSON.stringify(spec),
    signal,
  });
  const data = await res.json();
  if (!res.ok) throw httpError(data, res.status);
  return data as SearchFilesResult;
}

// ---- the app page's API tab (routers/app_api.py) ----------------------------
//
// One .py described the way the `api` template describes it (inspector.py's
// shape, plus `rel`/`path`): the module docstring, the project's declared
// dependencies (fused engine only), and the entrypoint the ACTIVE engine would
// call — `@fused.udf` or `main()` under fused, `main()` alone under builtin. A
// file with no function but a top-level `result = …` is a parameterless run
// under the fused engine (`static_result`).
export interface PyParam {
  name: string;
  annotation: string | null;
  has_default: boolean;
  default: unknown;
  /** Source of a non-literal default (a call, a name) — shown, never evaluated. */
  default_repr: string | null;
}

export interface PyEndpoint {
  rel: string;
  path: string;
  /** The file's fault: a syntax error, a null byte. */
  parse_error: string | null;
  /** The filesystem's fault: permissions, a vanished file. Not a syntax error. */
  read_error?: string | null;
  /** Which rule picked the entrypoint — a `@fused.udf` may itself be named
   *  `main`, so the function's name cannot say. null = nothing to run. */
  entrypoint?: "udf" | "main" | "result" | null;
  module_docstring?: string | null;
  dependencies?: string[];
  project?: string | null;
  ignored_manifests?: string[];
  function?: { name: string; docstring: string | null; params: PyParam[] } | null;
  static_result?: boolean;
}

export interface AppPyResult {
  engine: "fused" | "builtin";
  endpoints: PyEndpoint[];
  truncated: boolean;
}

export function getAppPy(dir: string): Promise<AppPyResult> {
  return getJson<AppPyResult>(`/api/apps/py?path=${encodeURIComponent(dir)}`);
}

// POST /api/run's wire shape (D69/§20): the same for both engines. A failed run
// is a 200 with `ok:false` — the traceback is the payload, not an HTTP error.
export interface RunResult {
  ok: boolean;
  result?: unknown;
  error?: { type?: string; message?: string; traceback?: string };
  stdout?: string;
  stderr?: string;
  duration_ms?: number;
  resolved_py?: string;
  // Pre-flight answer for a project whose venv is not built yet (PY-18 /
  // D173, engine.py _needs_install_dict). `error` is populated alongside it.
  needs_install?: NeedsInstall;
}

// engine.py `_needs_install_dict`: what the loader needs to title a progress
// row and drive /api/env/install. Additive fields beyond these are ignored.
export interface NeedsInstall {
  key: string;
  requirements: string[];
  py: string;
  project: string;
  name: string;
  pyproject: string;
  // Only when the interpreter itself is the first round (D214).
  python?: string;
  // Only when the consent prompt has something to name.
  nonstandard?: string[];
}

/**
 * WHO IS MAKING THIS CALL, for the call log (`fused_render/calls.py`, SPEC
 * CL-5). `runtime.js`'s `callHeaders` (R:1434-1448) sends the same four off an
 * embedded page's own URL; a native app has no such URL, so it says so itself.
 *
 * `page` is what makes a request an "app call" at all — without it `calls.py`
 * records nothing — and the two PATH values arrive percent-encoded, which is
 * `_header_path`'s contract on the other side.
 */
export interface RunAttribution {
  /** `X-Fused-Page`: the page this call belongs to, as a filesystem path. */
  page: string;
  /** `X-Fused-Target`: what the page is open ON (`_file`). */
  target?: string | null;
  /** `X-Fused-Call`: this call's correlation id. */
  callId?: string;
}

/** The three headers, built from an attribution. Exported for the test that pins
 *  the exact set — the names are a contract with `calls.py`, which reads them
 *  lower-cased. */
export function runHeaders(attr: RunAttribution | undefined): Record<string, string> {
  if (!attr || !attr.page) return {};
  const out: Record<string, string> = { "X-Fused-Page": encodeURIComponent(attr.page) };
  if (attr.target) out["X-Fused-Target"] = encodeURIComponent(attr.target);
  if (attr.callId) out["X-Fused-Call"] = attr.callId;
  return out;
}

export function runPy(
  py: string,
  params: Record<string, unknown>,
  opts?: { signal?: AbortSignal; attribution?: RunAttribution },
): Promise<RunResult> {
  return postJson<RunResult>("/api/run", { py, params }, {
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.attribution ? { headers: runHeaders(opts.attribution) } : {}),
  });
}

// `signal` matters for callers that stat on a user's behalf and then navigate:
// a stat on a slow mount can resolve after the user has moved on, and acting on
// it would move them back. See FilesHome's path shortcut.
export function statPath(fsPath: string, signal?: AbortSignal): Promise<StatResult> {
  return getJson<StatResult>("/api/fs/stat?path=" + encodeURIComponent(fsPath), { signal });
}

// Deferred condition.py verdicts (CT-12): {mode: allowed} for every entry
// stat marked `conditional`. `error` carries the first broken gate's reason
// (that gate reports false — fail closed), mirroring stat's template_error.
export interface ConditionsResult {
  path: string;
  conditions: Record<string, boolean>;
  error?: string;
}

// Gates can be slow (remote I/O) and both the preview and the pane menu ask
// for the same path at the same time, so in-flight calls are shared: one
// request per path, dropped from the map once settled (a later call — e.g.
// after a nav back — re-evaluates, matching stat's freshness posture).
const inflightConditions = new Map<string, Promise<ConditionsResult>>();

export function resolveConditions(fsPath: string): Promise<ConditionsResult> {
  let p = inflightConditions.get(fsPath);
  if (!p) {
    p = getJson<ConditionsResult>(
      "/api/fs/conditions?path=" + encodeURIComponent(fsPath)
    ).finally(() => inflightConditions.delete(fsPath));
    inflightConditions.set(fsPath, p);
  }
  return p;
}

// One task attachment in, its stored path out (POST /api/schedule/shot). The
// path is what scheduleMessage's `images` carries; the bytes live under the
// server's task-shots dir, where the scheduled run is pre-allowed to Read.
//
// MULTIPART, not the data-URL JSON this was until 2026-08-28 (D618): the card
// takes ANY file at ANY size now, and base64 is a 33% tax paid twice on a 40 MB
// log. The browser sets the multipart boundary Content-Type, so we must NOT set
// it ourselves; X-Fused still forces the write guard (see importTemplates).
//
// `kind` is the server's answer and may DISAGREE with what the client guessed:
// a `.tif` goes up as bytes no browser draws and comes back as a PNG the chip
// can show, at the converted path.
export interface TaskShotUpload {
  path: string;
  kind: "image" | "file";
  width?: number;
  height?: number;
}

export async function uploadTaskShot(file: File): Promise<TaskShotUpload> {
  const form = new FormData();
  form.append("file", file, file.name || "attachment");
  const res = await fetch("/api/schedule/shot", {
    method: "POST",
    headers: { "X-Fused": "1" },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as TaskShotUpload;
}

export function rawUrl(fsPath: string): string {
  return "/api/fs/raw?path=" + encodeURIComponent(fsPath);
}

/** A small JPEG of a picture on this disk (`/api/fs/thumb`) — what an `<img>`
 *  needs for a file the browser cannot decode itself, an iPhone's HEIC above
 *  all. `size` snaps to the route's ladder (64/160/320/640). */
export function thumbUrl(fsPath: string, size = 160): string {
  return "/api/fs/thumb?path=" + encodeURIComponent(fsPath) + "&size=" + size;
}

// Bookmark store (server-side, ~/.fused-render/bookmarks.json). The tree shape
// is BookmarkItem[] (lib/bookmarks.ts); kept as unknown[] here so api.ts has no
// dependency on the bookmark data layer. `exists` is false only until the file
// is first written (D104 deleted the localStorage import that once keyed on
// it; nothing reads it for that now). `missing`
// is a side-channel, recomputed fresh on every GET: bookmark ids whose target
// is confirmed gone from disk — display-only, never written back through PUT.
export interface BookmarksResult {
  exists: boolean;
  bookmarks: unknown[];
  missing: string[];
}

export function getBookmarks(): Promise<BookmarksResult> {
  return getJson<BookmarksResult>("/api/bookmarks");
}

export function putBookmarks(bookmarks: unknown[]): Promise<void> {
  return putJson<unknown>("/api/bookmarks", bookmarks).then(() => undefined);
}

// Home's widget-grid layout (fused_render/shell/home_layout.py). The layout is
// typed in shell/home/layout.ts; unknown here so api.ts stays a leaf. `exists`
// is false until the first save — the caller falls back to its default layout.
export interface HomeLayoutResult {
  exists: boolean;
  layout: unknown | null;
}

export function getHomeLayout(): Promise<HomeLayoutResult> {
  return getJson<HomeLayoutResult>("/api/home/layout");
}

export function putHomeLayout(layout: unknown): Promise<void> {
  return putJson<unknown>("/api/home/layout", layout).then(() => undefined);
}

// Recently opened files (fused_render/shell/recents.py). `url` is the shell
// /view/ url verbatim including its query string (D20 posture); entries whose
// file has since been deleted are already filtered out server-side.
export interface RecentEntry {
  url: string;
  openedAt: string;
  // The page's own <title>, when one was known at record time — preferred
  // over the file's basename for the sidebar row (see Sidebar.tsx).
  title?: string;
}

export interface RecentsResult {
  collapsed: boolean;
  entries: RecentEntry[];
}

export function getRecents(): Promise<RecentsResult> {
  return getJson<RecentsResult>("/api/recents");
}

// Server no-ops (recorded: false) for directory/sentinel/missing-file urls,
// so callers need not pre-classify the target.
export function postRecentOpen(url: string, title?: string | null): Promise<{ recorded: boolean }> {
  return postJson<{ recorded: boolean }>(
    "/api/recents/open",
    title ? { url, title } : { url }
  );
}

export function putRecentsCollapsed(collapsed: boolean): Promise<void> {
  return putJson<unknown>("/api/recents/collapsed", { collapsed }).then(() => undefined);
}

// -- Preferences (shell/prefs.py; SPEC §20) -----------------------------------

export interface EnginePrefs {
  selected: "builtin" | "fused";
  effective: "builtin" | "fused";
  // The raw FUSED_RENDER_ENGINE value when set — the process-level override
  // that beats the pref (the page shows the switch locked).
  forced_by: string | null;
  fused_available: boolean;
}

/** The contribution loop's switches as stored (`Prefs.contrib`): the loop,
 *  and Remix (effective only with the loop on). */
export interface ContribPrefs {
  enabled: boolean;
  remix: boolean;
}

export interface Prefs {
  /** Grows with every prefs write (server `_REVISION`): of two PUT answers
   *  heard out of order on the prefs channel, the larger one wins. */
  revision?: number;
  engine: EnginePrefs;
  // Whether the Reader (listen-to-files) accessibility mode is offered (opt-in,
  // default off).
  reader: { enabled: boolean };
  // Whether the Canvases feature is OFFERED (opt-in, default off — D427). Gates
  // the shell's entry points to it (the sidebar row and the Settings menu
  // entry), not the /canvases routes, which keep answering a deep link.
  canvases: { enabled: boolean };
  // Whether the unified Share sheet (public link + .fused file) is OFFERED in
  // place of the plain Export / Download action (opt-in, default off). Gates
  // the five share surfaces, not the /api/share routes.
  app_sharing: { enabled: boolean };
  // Whether card thumbnails may render the LIVE app in a scaled iframe
  // (opt-in, default off — shell/prefs.py `live_previews_enabled`). Off, the
  // /apps cards and the explorer's bookmark/recent/folder cards show a still
  // or a placeholder mark and nothing boots on scroll or hover. OPTIONAL: an
  // older server answers without it, and the reader (live-previews-flag.ts)
  // treats absence as off.
  live_previews?: { enabled: boolean };
  // Legacy, read by nobody: "Tasks on the left" and "Inbox on the left bar"
  // are always on since D1686 (platform/lib/tasks-left-flag,
  // tasks-inbox-flag). The server still answers `true` for older readers.
  tasks_left_enabled?: boolean;
  tasks_inbox_enabled?: boolean;
  // Whether the process Monitor is OFFERED (opt-in, default off —
  // shell/prefs.py `monitor_enabled`): the status bar's System chip and the
  // /monitor page. Gates the entry points, not /api/system/activity. OPTIONAL:
  // an older server answers without it, and the reader (monitor-flag.ts)
  // treats absence as off.
  monitor?: { enabled: boolean };
  // The Community is always offered since 2026-10-29 (it was the opt-in
  // `marketplace_enabled` switch); the server still sends the key, always
  // true. Nothing reads it any more.
  marketplace?: { enabled: boolean };
  // The GitHub contribution loop's switches, RAW as set (shell/prefs.py —
  // docs/CONTRIB_LOOP.md §1). `enabled` is always true since 2026-10-29;
  // `remix` (`contrib_remix_enabled`) is opt-in, default off. Readers want
  // the per-phase values: contrib-flags.ts. OPTIONAL: an older server
  // answers without it, and absence means Remix off.
  contrib?: ContribPrefs;
  // ONE TASK IN PROGRESS PER FOLDER (`project_queue_enabled`, shell/prefs.py).
  // Everything that wants to run in a folder somebody else's task is already
  // running in waits its turn in the scheduler's pending list instead — chat
  // sends, Run now and scheduled entries alike — and the row that is waiting
  // reads `queued`.
  //
  // OPTIONAL for the reason `chat` is: the readers ask `p.queue?.enabled ===
  // true`, and a server that predates the field answers without it. Off is
  // both the pref's own default and what every server did before this existed,
  // so "not sent" and "off" are honestly the same answer here.
  queue?: { enabled: boolean };
  // The in-chat recap fold (`chat_recap_enabled`, shell/prefs.py; DEFAULT ON).
  // Optional: absent (an older server) reads as on, like the server's default.
  chat_recap?: { enabled: boolean };
  // Blocked tasks retry themselves (`auto_retry_blocked`, shell/prefs.py;
  // DEFAULT ON, D1717). Optional: absent (an older server) reads as on.
  auto_retry?: { enabled: boolean };
  // The Santa hat and header snow, Dec 1 – Jan 7 (`holiday_decorations_enabled`,
  // shell/prefs.py; DEFAULT ON, D1683). Optional: absent (an older server) reads as on.
  holiday_decorations?: { enabled: boolean };
  // The slow in-canvas screenshot fallback on a Mac
  // (`canvas_shot_slow_fallback_enabled`, shell/prefs.py; off by default).
  // Optional: absent (older server) reads as off.
  canvas_shot?: { slow_fallback: boolean };
  // Web links as browser tabs (`browser_tabs_enabled`, shell/prefs.py; off by
  // default). Optional: absent (older server) reads as off.
  browser_tabs?: { enabled: boolean; linux?: boolean };
  // The Browser expert learns from the person's browsing (`browser_learn_enabled`, D1747; on by default).
  browser_learn?: { enabled: boolean };
  // Suggestion pills above the panel chat's composer (`browser_pills_enabled`, D1780; on by default).
  browser_pills?: { enabled: boolean };
  // Claude may listen to a browser tab's call (`browser_listen_enabled`, D1781; off by default).
  browser_listen?: { enabled: boolean };
  // Listen remembers voices across calls (`browser_listen_voices_enabled`, D1799; off by default).
  browser_listen_voices?: { enabled: boolean };
  // Suggestion pills from a call while listening (`browser_live_pills_enabled`, D1782; on by default).
  browser_live_pills?: { enabled: boolean };
  // Answers to questions on calls (`browser_call_answers_enabled`, D1791; on by default).
  browser_call_answers?: { enabled: boolean };
  // Call lookups (D1798): the model tier, connected tools, the wake word, the shared screen.
  browser_call_lookup?: { model: "fast" | "smarter"; tools: boolean; wake: boolean; screen: boolean };
  // Meeting notes when a call ends (`browser_call_notes_enabled`, D1792; on by default).
  browser_call_notes?: { enabled: boolean };
  // Stable AI titles: Tasks rows titled only by the stable `title` (`task_summary_titles_enabled`,
  // shell/prefs.py; off by default). Optional: absent reads as off.
  task_summary_titles?: { enabled: boolean };
  // Lean Claude sessions (`claude_strict_mcp_enabled`, shell/prefs.py; OFF by
  // default). Optional: absent (older server) reads as off.
  claude_strict_mcp?: { enabled: boolean };
  // The Approvals mode a new Claude chat starts in (`claude_default_permission`,
  // shell/prefs.py): plan | prompt | acceptEdits | auto, "auto" when unset.
  claude_default_permission?: string;
  // Concurrent Claude session cap (`claude_max_concurrent_sessions`; default
  // 10, 0 = unlimited). Optional: absent (older server) reads as 10.
  claude_sessions?: { max_concurrent: number };
  /** Page-wide Bots switches (shell/prefs.py `bots_autostage`, `bots_sounds`,
   *  `bots_clear_enabled`). Server-side since 2026-10-18 (D1386): they used to
   *  be per-browser localStorage flags, which the desktop app's port walk
   *  (a new origin per launch) silently reset. Optional because a server that
   *  predates them sends nothing — the client applies the defaults (on, on, off). */
  bots?: { autostage: boolean; sounds: boolean; clear_enabled: boolean };
  /** The Tasks switcher's own row of view tabs (shell/prefs.py
   *  `tasks_view_tabs`; the four defaults when absent or empty). Validated
   *  server-side as short identifiers only — the client still filters against
   *  tasks-lib.TASK_VIEWS, the one place a view NAME is decided. */
  tasks_view_tabs?: string[];
  /** The workspace's pinned tabs, ONE list for every window, in strip order
   *  after Home (shell/prefs.py `pinned_tabs`; SPEC §56 WS-58). Each a page's
   *  same-origin path+query; Home is never listed. */
  pinned_tabs?: string[];
  /** Whether a finished-task notification fires for a session that entered
   *  from an interactive terminal, rather than only one started through
   *  fused-render's own Claude template (shell/prefs.py
   *  `task_notify_terminal_sessions`, default off). Optional: a server that
   *  predates the switch sends nothing, and nothing reads as off — the default this branch fixed a bug by
   *  choosing. See `Task.entrypoint`'s own doc comment for why this can only
   *  ever be a best-effort filter, never an exact one. */
  task_notify?: { terminal_sessions: boolean };
  // Local-network sharing (lan.py, opt-in, default off): the stored switch
  // plus the live https listener — `url` once it is serving
  // (https://<hostname>.local:1889/), `error` when the bind or the
  // certificate failed. `hostname` is the OS-advertised local name the code
  // carries (null when the OS has none; the address stands in), `fingerprint`
  // the SHA-256 the app pins. `warnings` is what the computer itself can see
  // that would keep a phone from reaching it (lan_doctor.py).
  lan: {
    enabled: boolean;
    running: boolean;
    url: string | null;
    hostname: string | null;
    ip: string | null;
    port: number | null;
    error: string | null;
    fingerprint: string | null;
    // Devices paired by scanning the QR code (lan.py): what the Preferences
    // list shows and can revoke.
    devices: LanDevice[];
    warnings: LanWarning[];
    // Away access: the switch and the live state.
    remote_enabled?: boolean;
    remote?: LanRemoteStatus;
  };
  // The app call log (fused_render/calls.py): capture state, how much of a
  // run's params is kept, retention window, and where the store lives.
  calls: CallsPrefs;
  // Which local-model backend serves each capability (D302). A DIFFERENT thing
  // from `engine` above, however similar the word: that one is /api/run's
  // executor, this one is the inference runner behind fused.ai's local models.
  engines: EnginesPrefs;
  // How long an idle resident local model stays loaded before the reaper
  // unloads it (SPEC AI-13). Same stored/effective/forced_by shape as `calls`.
  ai_idle: AiIdlePrefs;
  // Whether background file-index scanning may run at all (default ON only in
  // the native desktop app, OFF for browser/CLI installs and dev runs; a
  // stored choice wins either way). Turning it off does not
  // delete the on-disk index or stop search from answering it; only new
  // scans are refused (fused_render/shell/prefs.py's `indexing_enabled`).
  // `ranked` (D720, also default ON) is a separate, sibling preference:
  // whether index-backed search ORDERS its hits by relevance score at all —
  // off means `/api/index/rank?ranked=false`'s shallowest-then-alphabetical
  // order instead (`ranked_search_enabled` server-side).
  // `low_impact` (default OFF) is the quiet-on-a-busy-Mac mode
  // (`index_low_impact_enabled` server-side).
  indexing: { enabled: boolean; ranked: boolean; low_impact?: boolean };
  // App git auto-sync (default ON; fused_render/shell/prefs.py's
  // `git_auto_sync_enabled`). OPTIONAL: an older server answers without it.
  git?: { auto_sync: boolean };
  // Download a found app update without a click (default OFF; shell/prefs.py's
  // `auto_download_updates`). Restart stays manual. OPTIONAL: older servers omit it.
  update?: { auto_download: boolean };
  // The macOS launcher's shortcut (fused_render/launcher.py): the ⌥Space
  // panel hotkey. `available` is false off macOS, where the section is not
  // rendered; `bound` says whether the running app could register it (null
  // until something tried). OPTIONAL like `chat`:
  // an older server answers without it.
  launcher?: LauncherPrefs;
  // The in-app search's shortcut (SPEC §57; shell/prefs.py `search_hotkey`):
  // a `hotkey.py` spec, `cmd+k` by default, where `cmd` is Ctrl off a Mac.
  // Every platform, unlike `launcher`. OPTIONAL: an older server omits it.
  search?: { hotkey: string };
  // macOS native windows (fused_render/mac_window.py): the shell in the
  // app's own windows instead of browser tabs. On by default, opt-out.
  // `available` is false off macOS and under `fused-render serve`, where the
  // section is not rendered. OPTIONAL like `launcher`.
  native_windows?: { enabled: boolean; available: boolean };
  /** Launcher bundles for macOS Spotlight (spotlight_apps.py); `available`
   *  only in the packaged release Mac app. */
  spotlight_apps?: { enabled: boolean; available: boolean };
  // Device features this machine lacks, each with the one-line reason
  // (fused_render/shell/prefs.py `_unavailable_features`). Absent key =
  // available. The Preferences rows tagged `needs` stay visible but disabled.
  unavailable?: Record<string, string>;
  // Chromium (CEF) engine for app windows (fused_render/shell/prefs.py's
  // `chromium_windows_enabled`): on by default, the app ships the engine
  // (D1415). `available` is false unless this is the macOS app with native
  // windows, where the row is not rendered. OPTIONAL: an older server answers
  // without it.
  chromium_windows?: ChromiumWindowsState;
  // The DEFAULT Fused environment (fusedcli.workbench_env): the canvas
  // catalog's initial pick, the `fused` wrapper's env outside a canvas clone,
  // share uploads' target, the environment S3 lists buckets from. Canvases
  // carry their own env, so this is a plain pref: written by PUT /api/prefs
  // `{workbench_env}` (putWorkbenchEnv) from ONE place, Preferences >
  // Integrations > Default environment; the catalog's picker no longer
  // writes it.
  // `locked` = FUSED_RENDER_WORKBENCH_ENV pins it (the PUT answers 423).
  // OPTIONAL: an older server answers without it.
  workbench?: { env: string; locked: boolean; choices: string[]; enabled?: string[]; staff?: boolean };
  // WHICH AGENTS MAY RUN CHATS AND TASKS (docs/COPILOT_BACKEND.md D17):
  // `claude_enabled` (default on) / `copilot_enabled` / `codex_enabled` /
  // `gemini_enabled` / `opencode_enabled` / `cursor_enabled` (default off,
  // docs/CODEX_BACKEND.md D17, docs/GEMINI_BACKEND.md D17,
  // docs/OPENCODE_BACKEND.md D17, docs/CURSOR_BACKEND.md D17), and the one
  // new chats and tasks open on. The server refuses a PUT that would turn
  // the last one off (400 "turn on another agent first"). OPTIONAL: an older
  // server answers without it, and the reader treats absence as Claude only.
  agents?: { claude: boolean; copilot: boolean; codex: boolean; gemini?: boolean; opencode?: boolean; cursor?: boolean; default: string };
}

export type ChromiumEngineState = "unsupported" | "missing" | "ready";

export interface ChromiumEngineStatus {
  /** "ready": this build ships the engine; "missing": it does not (an Intel
   *  build, a dev checkout); "unsupported": not macOS. */
  state: ChromiumEngineState;
  cef_version: string | null;
  path: string | null;
}

export interface ChromiumWindowsState {
  enabled: boolean;
  available: boolean;
  engine: ChromiumEngineStatus;
  // Open windows born on the other engine (they keep theirs): the row
  // offers "Reopen windows" while this is > 0. OPTIONAL: older server.
  stale_windows?: number;
}

export interface LauncherPrefs {
  available: boolean;
  hotkey: string;
  display: string;
  bound: boolean | null;
}

export interface AiIdlePrefs {
  // As STORED. 0 = never unload; the reaper is on by default at 10.
  minutes: number;
  // What the reaper is ACTUALLY using right now — differs from `minutes`
  // whenever `forced_by` is not null.
  effective_minutes: number;
  // The raw FUSED_RENDER_AI_IDLE_MINUTES value when it is genuinely in force
  // (never merely set — an unparsable value leaves the stored pref deciding
  // and reports null here, same rule as the call log's retention window).
  forced_by: string | null;
}

export interface EnginesPrefs {
  // One row per capability the registry knows, servable here or not — a
  // preference the user cannot see is one they cannot fix.
  capabilities: CapabilityEngine[];
  // One row per DOWNLOADED model with a known capability (D1456): its own pin
  // and what actually serves it. Optional so an older server's payload, which
  // has no such block, still reads as "no model rows".
  models?: ModelEngine[];
  // The literal the server means by "let the registry decide". Shipped with
  // the value rather than hardcoded here, for the same reason `model.choices`
  // is: the page must not be able to send a value a PUT would reject.
  auto: string;
  // The models an engine PUT actually evicted, and ONLY on such a PUT — absent
  // from a GET, which describes state rather than reporting what a request
  // did. Residency is not otherwise in this payload, so the page cannot know:
  // switching engines with nothing loaded (the usual case on a fresh app)
  // unloads nothing, and the confirmation used to claim it had.
  unloaded?: string[];
}

export interface CapabilityEngine {
  // The Hub's own tag ("automatic-speech-recognition"), which is the vocabulary
  // the whole feature speaks.
  capability: string;
  // As STORED — `auto` or a runner code. Never rewritten to match reality: a
  // preference silently corrected on read is one the user cannot see or undo.
  selected: string;
  // What is actually resolving. Null when nothing can serve the capability
  // here. Differs from `selected` whenever a preference could not be honoured.
  effective: string | null;
  /** The FULL name, qualifier and all — for anything that has to match the
   *  engine picker's options word for word. */
  effectiveLabel: string | null;
  /** The same backend without the platform qualifier ("MLX LM"), for the
   *  summary line under the picker: it sits directly beneath options that
   *  already carry the qualifier, so repeating it there says nothing. */
  effectiveShortLabel: string | null;
  // Why the selection is not in force, in the registry's own words — null when
  // it is (including "auto", which is honoured by definition). A control whose
  // value does nothing, with nothing saying why, is what this field prevents.
  ignoredReason: string | null;
  /** The display name for `selected` when it matches none of `choices` — the
   *  STRANDED case (`lib/engines.ts`'s `strandedSelection`) — else null.
   *
   *  Computed server-side (`registry.py`'s `_stranded_label`) because only the
   *  registry can tell a WITHDRAWN code (no runner left to name — null) from
   *  one that is merely registered for a different capability (a real label).
   *  It is the runner's SHORT label, the exact string `resolve()` already
   *  wrote into `ignoredReason` for that shape ("MLX Whisper does not do
   *  text-generation") — so `ignoredWarning`'s substring de-duplication can
   *  find its own name inside the reason instead of comparing it against the
   *  raw stored code, which never matches. */
  strandedLabel: string | null;
  choices: EngineChoice[];
}

// A capability row keyed by repo id — `selected` is the model's own pin
// (`auto` when none), so the capability row's helpers read it unchanged.
export interface ModelEngine extends CapabilityEngine {
  id: string;
}

export interface EngineChoice {
  code: string;
  label: string;
  /** What using this backend is LIKE, when there is something worth saying. */
  note: string | null;
  available: boolean;
  /** Why not — "needs Apple Silicon (this is windows/amd64)". The page
   *  renders this beside a disabled control rather than writing its own copy,
   *  which it could not: this is a fact about the machine and the backend,
   *  and only the server knows it. */
  reason: string | null;
}

// Short model names, matching shell/prefs.py's VALID_DEFAULT_MODELS. "" is the
// unset member, not an absence — it is what the "Automatic" option writes.
export type DefaultModel = "" | "haiku" | "sonnet" | "opus" | "fable";

export type CallsParamsMode = "full" | "keys" | "off";

export interface CallsPrefs {
  // On by default: a diagnostic you have to switch on before the thing you
  // wanted to diagnose is worthless — the interesting call already happened.
  enabled: boolean;
  params: CallsParamsMode;
  retention_days: number;
  dir: string;
  // False until the first call is recorded: the writer creates the store
  // lazily, so `dir` names a path that may not exist yet. Browsing it before
  // then lands the explorer on a stat error, so the affordance waits.
  dir_exists: boolean;
  // What capture and retention are ACTUALLY doing (from the resolvers the
  // writer calls) versus the stored prefs above, which differ whenever a
  // process env var wins. `*_forced_by` is that raw env value when the variable
  // is genuinely in force, else null — a set-but-ignored value (an empty or
  // non-numeric retention window) reports null, because the writer keeps using
  // the pref and a control locked against a variable setting nothing is a dead
  // end. Only these two are overridable; the param mode has no env var.
  effective_enabled: boolean;
  enabled_forced_by: string | null;
  effective_retention_days: number;
  retention_forced_by: string | null;
}

// -- Hugging Face sign-in (server/routers/hf_auth.py; D402) -------------------

// No token ever crosses this boundary in either direction. The button starts
// huggingface_hub's own device-code login, hf stores what comes back, and this
// payload reports who the machine is signed in as — never the credential, and
// not even the value of an environment variable that may be overriding it.
export interface HfAuth {
  signedIn: boolean;
  /** The account, when it can be named without a network call: the username
   *  from a login this process performed, else hf's stored token name. Null
   *  while `signedIn` is true means "signed in, and nothing here can name it". */
  account: string | null;
  /** What is actually answering — an environment variable (which beats hf's
   *  store, in hf's own resolution) or hf's stored login. */
  source: "environment" | "login" | null;
  /** Which variable is overriding, by NAME. Never its value: that is a
   *  credential, and the name is all the page needs to say what to unset. */
  forcedByVar: string | null;
  /** The login in flight: where to authorize, the short code to confirm there,
   *  and how long the code has left. */
  pending: { userCode: string; url: string; secondsLeft: number } | null;
  /** Why the last attempt failed — denied, expired, or the network. */
  error: string | null;
}

export function getHfAuth(): Promise<HfAuth> {
  return getJson<HfAuth>("/api/hf/auth");
}

// Starts the flow, or JOINS one already running (`joined: true`) — a second
// device code would be a second code on the Hub's page with only one of them
// being polled.
export function startHfLogin(): Promise<HfAuth & { joined: boolean }> {
  return postJson<HfAuth & { joined: boolean }>("/api/hf/login", {});
}

export function cancelHfLogin(): Promise<HfAuth> {
  return postJson<HfAuth>("/api/hf/login/cancel", {});
}

// Signs the machine out by removing the ACTIVE token's entry from hf's store —
// not every token on the machine, which is what hf's own `logout()` would do.
export function hfLogout(): Promise<HfAuth> {
  return postJson<HfAuth>("/api/hf/logout", {});
}

export function getPrefs(): Promise<Prefs> {
  return getJson<Prefs>("/api/prefs");
}

// Single-flight prefs GET for the feature-flag modules' first reads. Each
// flag module (canvases, claude queue, share, live previews, monitor,
// task peek, …) does its own one read on first subscribe, and they all
// subscribe in the same mount commit — five-plus identical GETs per window
// open. Every native window shares WebKit's 6-connection HTTP/1.1 pool per
// host:port (measured 2026-10-08), so those duplicates queued real calls.
// Callers that start while a GET is IN FLIGHT share it; once it settles the
// next call fetches afresh — no resolved value is ever held, so a later
// explicit re-read (claude's rereadFlags on visibility) still sees the
// server. A prefs PUT drops the in-flight GET so a read begun after a write
// can never be answered by a request sent before it (the modules' own
// generation counters already cover the reverse race).
let prefsInFlight: Promise<Prefs> | null = null;

/** Forget the shared in-flight GET, so the next `getPrefsShared` asks the
 *  server afresh. A deliberate re-read (claude's `rereadFlags`) needs this: it
 *  must not join a read that may never settle, or "a re-read outranks the one it
 *  replaces" is false. Tests use it too — a stubbed `fetch` that never settles
 *  would otherwise pin `prefsInFlight` for the rest of the bun process. */
export function dropSharedPrefsRead() {
  prefsInFlight = null;
}

export function getPrefsShared(): Promise<Prefs> {
  if (prefsInFlight) return prefsInFlight;
  const p = getPrefs();
  prefsInFlight = p;
  const clear = () => {
    if (prefsInFlight === p) prefsInFlight = null;
  };
  p.then(clear, clear);
  return p;
}

// PREFS WRITTEN IN ANOTHER TAB OR WINDOW. A flag module caches its one read and
// moves only on this page's own publish (or a re-read on focus, prefs-reread),
// so a switch flipped in a second tab left the first one's star, section and
// card up until a reload. Every successful prefs PUT posts the payload the
// server answered with on one BroadcastChannel; a module that wants it applies
// it as its own publish. The writing page hears its own post too (a fresh
// channel per post) — the same value its Settings row already published, so a
// no-op. No BroadcastChannel (an old WebView) and the focus re-read is all
// there is.
const PREFS_CHANNEL = "fused-render:prefs";
let prefsListen: BroadcastChannel | null = null;
const prefsElsewhere = new Set<(p: Prefs) => void>();
// The newest `revision` this page has seen — its own PUT answers and the
// channel's. A slow PUT answered BEFORE a later one but heard after it would
// otherwise put the older switch back here (CodeRabbit, PR #2100).
let prefsRevision = -Infinity;

/** Note `p`'s revision; false = it is older than one already seen, so not
 *  an answer any more. A payload without one (an old server) always lands. */
function prefsFresh(p: Prefs): boolean {
  const rev = p.revision;
  if (typeof rev !== "number") return true;
  if (rev < prefsRevision) return false;
  prefsRevision = rev;
  return true;
}

function announcePrefs(next: Prefs) {
  if (typeof BroadcastChannel !== "function" || !next || typeof next !== "object") return;
  // Already superseded here: every other page has heard the newer one too.
  if (!prefsFresh(next)) return;
  try {
    // Posted on a throwaway channel: a post is queued for every other channel
    // at once, so closing straight after loses nothing — and nothing here is
    // left open to hold a test process alive.
    const ch = new BroadcastChannel(PREFS_CHANNEL);
    ch.postMessage({ prefs: next });
    ch.close();
  } catch {
    // Unclonable or refused: the focus re-read still catches the other tab up.
  }
}

/** Follow prefs PUTs made by OTHER tabs and windows: `handler` gets the full
 *  payload the server answered that PUT with. Returns the unsubscribe. */
export function onPrefsWrittenElsewhere(handler: (p: Prefs) => void): () => void {
  prefsElsewhere.add(handler);
  if (!prefsListen && typeof BroadcastChannel === "function") {
    let ch: BroadcastChannel;
    try {
      ch = new BroadcastChannel(PREFS_CHANNEL);
    } catch {
      // Refused (a sandboxed frame, a locked-down WebView): nothing is armed
      // and the focus re-read is all there is, as with no channel at all. A
      // later subscriber tries again.
      return () => {
        prefsElsewhere.delete(handler);
      };
    }
    prefsListen = ch;
    // Never the thing that keeps a (bun) process alive.
    (ch as unknown as { unref?: () => void }).unref?.();
    ch.onmessage = (ev: MessageEvent) => {
      const p = (ev.data as { prefs?: Prefs } | null)?.prefs;
      if (!p || typeof p !== "object" || !prefsFresh(p)) return;
      for (const h of prefsElsewhere) h(p);
    };
  }
  return () => {
    prefsElsewhere.delete(handler);
  };
}

/** Is `p` older than a prefs answer this page has already seen (its own PUT
 *  answers, the channel's)? A PUT answered late, after another tab or window's
 *  newer write was heard, must not be published over it. A payload without a
 *  revision (an old server) is never superseded. */
export function prefsSuperseded(p: Prefs): boolean {
  return typeof p.revision === "number" && p.revision < prefsRevision;
}

/** Tests only: drop every prefs-channel handler and close the listening
 *  channel, so one suite's posts never land in another's module state (a
 *  flag module's import-time handler). A module that follows the channel
 *  again subscribes again. */
export function resetPrefsChannelForTests(): void {
  prefsElsewhere.clear();
  prefsListen?.close();
  prefsListen = null;
  prefsRevision = -Infinity;
}

export function putReaderEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { reader_enabled: enabled });
}

export function putCanvasesEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { canvases_enabled: enabled });
}

/** The default Fused environment (`prefs.workbench.env`), set by its one
 *  writer: the Default environment row (shell/settings/accounts.tsx). 400
 *  outside `workbench.choices`, 423 while FUSED_RENDER_WORKBENCH_ENV pins it. The server re-exports the `fused` wrapper so its default follows,
 *  and starts the new environment's S3 bucket sync. */
export function putWorkbenchEnv(env: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { workbench_env: env });
}

/** Which Fused environments are turned on (`prefs.workbench.enabled`): the
 *  canvas catalog's picker offers these. 400 for an empty list or a name
 *  outside the choices (the internal ones are choices only for a Fused
 *  employee), 423 under a FUSED_RENDER_WORKBENCH_ENV pin. */
export function putWorkbenchEnvsEnabled(envs: string[]): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { workbench_envs_enabled: envs });
}

/** The launcher's panel shortcut, as a `hotkey.py` spec (`"alt+space"`,
 *  `"cmd+shift+KeyK"` — modifiers then a `KeyboardEvent.code`). The server
 *  canonicalises it and rebinds; a spec with no modifier is a 400. */
export function putLauncherHotkey(spec: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { launcher_hotkey: spec });
}

/** The in-app search's shortcut (SPEC §57), as a `hotkey.py` spec. The
 *  server canonicalises it; a spec with no modifier but ⇧ is a 400. */
export function putSearchHotkey(spec: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { search_hotkey: spec });
}

/** While Preferences records a new shortcut the app unbinds the live launcher
 *  and row shortcuts (`on`), so the keys pressed reach the recorder instead of
 *  opening the panel; `off` binds them back. A no-op where no panel exists.
 *  `holder` names a hold of its own (an in-app search, SPEC §57): the
 *  shortcuts come back only when the last hold goes, and a named hold expires
 *  unless re-asserted (launcher.py `suspend_hold`). */
export function postLauncherSuspend(on: boolean, holder?: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/launcher/suspend", holder ? { on, holder } : { on });
}

/** Show the launcher panel — the Claude rail's Search door, the ⌥Space
 *  shortcut's twin. With `anchor` (CSS px in this window: the rail's left
 *  edge and the door's top) the panel stands beside the rail like a window A
 *  card instead of mid-screen. 404 where this process has no panel
 *  (`launcherAvailable`). */
export function showLauncher(anchor?: { left: number; top: number }): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/launcher/show", anchor ? { anchor } : {});
}

/** Whether the launcher panel stands now (the rail's Search door's open
 *  state). */
export function getLauncherShown(): Promise<{ shown: boolean }> {
  return getJson<{ shown: boolean }>("/api/launcher/shown");
}


export function putNativeWindowsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { native_windows_enabled: enabled });
}

export function putSpotlightAppsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { spotlight_apps_enabled: enabled });
}

export function putChromiumWindowsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { chromium_windows_enabled: enabled });
}

/** Close every app window and open one Home window on the current engine. */
export function reopenChromiumWindows(): Promise<ChromiumWindowsState> {
  return postJson<ChromiumWindowsState>("/api/prefs/chromium/reopen-windows", {});
}

export function putAppSharingEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { app_sharing_enabled: enabled });
}

export function putLivePreviewsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { live_previews_enabled: enabled });
}

export function putMonitorEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { monitor_enabled: enabled });
}

/** The Remix switch (`contrib_remix_enabled`). */
export function putContribRemixEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { contrib_remix_enabled: enabled });
}

/** Whether a finished-task notification fires for an interactive-terminal
 *  session too (shell/prefs.py `task_notify_terminal_sessions`, default
 *  off). See `Prefs.task_notify`'s own doc comment. */
export function putTaskNotifyTerminalSessionsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { task_notify_terminal_sessions: enabled });
}

export function putProjectQueueEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { project_queue_enabled: enabled });
}

export function putTaskSummaryTitlesEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { task_summary_titles_enabled: enabled });
}

export function putClaudeDefaultPermission(mode: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { claude_default_permission: mode });
}

export function putClaudeStrictMcpEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { claude_strict_mcp_enabled: enabled });
}

export function putClaudeMaxConcurrentSessions(max: number): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { claude_max_concurrent_sessions: max });
}

export function putChatRecapEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { chat_recap_enabled: enabled });
}

export function putAutoRetryBlocked(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { auto_retry_blocked: enabled });
}

export function putHolidayDecorationsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { holiday_decorations_enabled: enabled });
}

export function putCanvasShotSlowFallbackEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { canvas_shot_slow_fallback_enabled: enabled });
}

export function putBrowserTabsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_tabs_enabled: enabled });
}

/** "Learn from my browsing" (`browser_learn_enabled`, D1747). */
export function putBrowserLearnEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_learn_enabled: enabled });
}

/** "Suggestion pills" (`browser_pills_enabled`, D1780). */
export function putBrowserPillsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_pills_enabled: enabled });
}

/** "Listen to calls in browser tabs" (`browser_listen_enabled`, D1781). */
export function putBrowserListenEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_listen_enabled: enabled });
}

/** "Suggestions from calls" (`browser_live_pills_enabled`, D1782). */
export function putBrowserLivePillsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_live_pills_enabled: enabled });
}

/** "Answer questions on calls" (`browser_call_answers_enabled`, D1791). */
export function putBrowserCallAnswersEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_answers_enabled: enabled });
}

/** "Call lookups use" (`browser_call_lookup_model`, D1798): Fast (Haiku) or Smarter (Sonnet). */
export function putBrowserCallLookupModel(model: "fast" | "smarter"): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_lookup_model: model });
}

/** "Let call lookups use my connected tools" (`browser_call_lookup_tools_enabled`, D1798). */
export function putBrowserCallLookupToolsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_lookup_tools_enabled: enabled });
}

/** "Answer when I say 'Claude, …' on a call" (`browser_call_wake_enabled`, D1798). */
export function putBrowserCallWakeEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_wake_enabled: enabled });
}

/** "Look at what's shared on calls" (`browser_call_screen_enabled`, D1798). */
export function putBrowserCallScreenEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_screen_enabled: enabled });
}

/** "Meeting notes after calls" (`browser_call_notes_enabled`, D1792). */
export function putBrowserCallNotesEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_call_notes_enabled: enabled });
}

/** "Remember voices across calls" (`browser_listen_voices_enabled`, D1799). */
export function putBrowserListenVoicesEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { browser_listen_voices_enabled: enabled });
}

/** One remembered voice (D1799): a name and when it was last heard, never the signature. */
export interface ListenVoice {
  profile: string;
  profile_name: string;
  name: string;
  last: number;
  site: string;
}

/** The remembered voices of every profile; empty while remembering is off. */
export function fetchListenVoices(): Promise<{ voices: ListenVoice[] }> {
  return getJson<{ voices: ListenVoice[] }>("/api/browser/listen/voices");
}

/** "Forget all voices", or one person's (`profile` + `name`), D1799. */
export function forgetListenVoices(one?: { profile: string; name: string }): Promise<{ forgotten: number }> {
  return postJson<{ forgotten: number }>("/api/browser/listen/voices/forget", one ?? {});
}

/** "Summarise now" for an ended call whose summary is pending (D1792). */
export function summariseCallNow(path: string): Promise<{ started: boolean }> {
  return postJson("/api/browser/listen/notes", { path });
}

/** One PUT per Bots page-wide switch (`Prefs.bots`). */
export function putBotsPref(
  key: "bots_autostage" | "bots_sounds" | "bots_clear_enabled",
  on: boolean,
): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { [key]: on });
}

/** The Tasks switcher's tab row (`Prefs.tasks_view_tabs`). */
export function putTasksViewTabs(tabs: string[]): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { tasks_view_tabs: tabs });
}

/** ONE CHANGE of the workspace's shared pins (`Prefs.pinned_tabs`, WS-58),
 *  applied atomically to the stored list (shell/prefs.py `apply_pin_op`): a
 *  window sends what it changed, never its copy of the list, so two windows
 *  changing it at once never undo each other. Answers the whole prefs
 *  payload, told to every other tab and window as a PUT's is. */
export type PinOp =
  | { op: "add"; url: string; index: number }
  | { op: "remove" | "order" | "merge"; urls: string[] };
export function postPinOp(op: PinOp): Promise<Prefs> {
  prefsInFlight = null;
  return mutateJson<Prefs>("POST", "/api/prefs/pinned-tabs", op).then((next) => {
    announcePrefs(next);
    return next;
  });
}

// ---- recently closed (shell/recently_closed.py; SPEC §56 WS-60) --------------

/** An entry of the recently closed list: a tab (its page, its strip index,
 *  whether it was pinned, the window it came from) or a window (its host
 *  path, its whole strip). Paths only, never an origin. */
export type ClosedEntry =
  | { kind: "tab"; at: number; url: string; index: number; pinned: boolean; window?: string }
  | { kind: "window"; at: number; path: string };

/** A tab closed in the strip goes on the list (newest first). */
export function pushClosedTab(tab: { url: string; index: number; pinned: boolean; window?: string }): Promise<{ entry: ClosedEntry }> {
  return postJson<{ entry: ClosedEntry }>("/api/workspace/closed", { kind: "tab", ...tab });
}

/** Take the newest entry (of `kind`) off the list; null with none. */
export function popClosed(kind?: "tab" | "window"): Promise<ClosedEntry | null> {
  return postJson<{ entry: ClosedEntry | null }>("/api/workspace/closed/pop", kind ? { kind } : {}).then((r) => r.entry ?? null);
}

// ---- UI layout (shell/ui_layout.py, ~/.fused-render/ui_layout.json) ---------
// The per-machine layout the shell used to keep in a dozen localStorage keys
// (D1386): sidebar width and fold, the explorer
// companion pane's shut/width/full-screen, per-folder listing sort, the Tasks
// page's view / calendar range / board lanes / group folds, and the New task
// form's recent folders. Whole-document, last-write-wins (home_layout.py's
// posture). `exists` false = never written: the client then seeds from its
// defaults (and, once, from whatever the old localStorage keys still hold).
export interface UiLayoutDoc {
  v: 1;
  sidebar?: { width: number; collapsed: boolean };
  /** The workspace's right panel width (shell/workspace/panel-width.ts). */
  workspace?: { rightWidth: number };
  /** canonical fs path → "?sort=..&order=.." (platform/lib/viewstate.ts). */
  viewState?: Record<string, string>;
  tasks?: {
    view?: string;
    calRange?: string;
  };
  recentPaths?: string[];
  /** New task opens on the last folder used instead of the workspace. */
  rememberLastFolder?: boolean;
  /** The size the reader dragged the canvas rail's PINNED preview card to
   *  (RailPeek's corner grips); a hover card ignores it. */
  canvasRailPeek?: { width: number; height: number };
  /** …and the favourite's card (FavouritePeek), dragged from its top and
   *  left edges; unset = its default 380×520. */
  canvasRailFav?: { width: number; height: number };
  /** …and the workspace panel chat's window once dragged out of the panel
   *  (shell/workspace panel-width `getDetachedSize`): the last one's size. */
  wsDetachedChat?: { width: number; height: number };
  /** The chat text zoom, 1 = 100 % (platform/lib/chat-zoom.ts): one factor for
   *  every chat, always one of `CHAT_TEXT_SCALES` (ui-layout.ts). */
  chatTextScale?: number;
  /** The task chat's "seen" mark (apps/claude/ui/chatSeen.ts): session id →
   *  where the reader last sat at the end of it (`k:d:r`, a log position). Oldest
   *  first; capped at `CHAT_SEEN_MAX` (ui-layout.ts). */
  chatSeen?: Record<string, string>;
}

export function getUiLayout(): Promise<{ exists: boolean; layout: UiLayoutDoc | null }> {
  return getJson<{ exists: boolean; layout: UiLayoutDoc | null }>("/api/ui-layout");
}

export function putUiLayout(layout: UiLayoutDoc): Promise<{ ok: boolean }> {
  return putJson<{ ok: boolean }>("/api/ui-layout", layout);
}

// ---- Notifications panel state (shell/notifications.py) ---------------------
// Seen keys + first-seen clock (shell/notifications-seen-store.ts) and the two
// dismissal maps (repo rows, waiting-task rows) that RepoUpdatesDock kept in
// localStorage until D1386. GET is the whole record; POST is a MERGE: `seen`
// unions, `firstSeenAt` keeps the earlier stamp, the dismissal maps take the
// posted value per id. The server prunes to 30 days / 500 keys on every write.
export interface NotificationsState {
  seen: string[];
  firstSeenAt: Record<string, number>;
  repoDismissed: Record<string, string>;
  attentionDismissed: Record<string, string>;
}

export function getNotificationsState(): Promise<NotificationsState> {
  return getJson<NotificationsState>("/api/notifications/state");
}

export function mergeNotificationsState(
  patch: Partial<NotificationsState>,
): Promise<NotificationsState> {
  return postJson<NotificationsState>("/api/notifications/state", patch);
}

// ---- Marketplace "Before you install" acknowledgements ----------------------
// Slugs whose Python warning the user accepted (apps/marketplace/install-flow).
// `~/.fused-render/marketplace/acks.json` since D1386.
export function getMarketplaceAcks(): Promise<{ slugs: string[] }> {
  return getJson<{ slugs: string[] }>("/api/marketplace/acks");
}

export function ackMarketplacePython(slug: string): Promise<{ ok: boolean; slugs: string[] }> {
  return postJson<{ ok: boolean; slugs: string[] }>("/api/marketplace/ack", { slug });
}

export interface LanDevice {
  id: string;
  name: string; // the name the app declared at pairing ("Vas iPhone"), else a plain kind
  paired_at: number; // epoch seconds
  last_seen: number;
  // How it last came in (lan.py `_via`): the Wi-Fi or the tailnet.
  last_via?: "lan" | "tailscale";
  // May it come in away from the Wi-Fi (the tailnet)? On unless turned off.
  remote?: boolean;
}

// Away access (tunnel/host.py, docs/REMOTE_ACCESS.md): the switch and the
// tailnet, when there is one.
export interface LanRemoteStatus {
  enabled: boolean;
  tailscale: { host: string | null; ips: string[] } | null;
  // Why there is (not) a tailnet (tunnel/tailscale.py `state`): not installed,
  // installed but not running or signed out, or running. Null while away
  // access is off.
  tailscale_state?: "missing" | "off" | "running" | null;
  // What phones are told to dial, and how this computer's own try at it went
  // (tunnel/host.py `_reachable`): the name answered, only the address did
  // (the name does not resolve here), or neither did. Null with no tailnet.
  tailscale_route?: string | null;
  tailscale_probe?: "ok" | "address" | "failed" | null;
  // Only when reading the state itself failed (lan.py `_remote_status`).
  error?: string | null;
}

// One thing the computer can see that would keep a phone from reaching it
// (lan_doctor.py): `code` is stable (no_lan, vpn, firewall, hostname,
// listener, renamed), `message` is what Preferences shows.
export interface LanWarning {
  code: string;
  message: string;
}

// A one-time pairing URL for the QR code (five minutes, single use), naming
// the computer's local name (or its address), the certificate fingerprint
// the app pins and the address it falls back to.
export function getLanPairToken(): Promise<{
  url: string;
  ttl_s: number;
  fingerprint: string;
  hostname: string | null;
  ip: string | null;
}> {
  return getJson("/api/lan/pair-token");
}

export function getLanDevices(): Promise<{ devices: LanDevice[] }> {
  return getJson("/api/lan/devices");
}

async function lanDelete(path: string): Promise<{ devices: LanDevice[] }> {
  const r = await fetch(path, { method: "DELETE", headers: { "X-Fused": "1" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export function revokeLanDevice(id: string): Promise<{ devices: LanDevice[] }> {
  return lanDelete(`/api/lan/devices/${encodeURIComponent(id)}`);
}

export function revokeAllLanDevices(): Promise<{ devices: LanDevice[] }> {
  return lanDelete("/api/lan/devices");
}

export function putLanEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { lan_enabled: enabled });
}

export function putLanRemote(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { lan_remote_enabled: enabled });
}

// Limit one phone to the Wi-Fi (remote=false) or let it in from anywhere.
export async function setLanDeviceRemote(id: string, remote: boolean): Promise<{ devices: LanDevice[] }> {
  const r = await fetch(`/api/lan/devices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "X-Fused": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ remote }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export function putIndexingEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { indexing_enabled: enabled });
}

export function putAutoDownloadUpdates(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { auto_download_updates: enabled });
}

export function putGitAutoSyncEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { git_auto_sync_enabled: enabled });
}

export function putRankedSearchEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { ranked_search_enabled: enabled });
}

export function putIndexLowImpactEnabled(value: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { index_low_impact_enabled: value });
}

/** One agent's switch (D17). The server answers 400 with its own sentence
 *  when this would turn the last enabled agent off; the caller shows it. */
export function putAgentEnabled(backend: string, enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { [`${backend}_enabled`]: enabled });
}

export function putDefaultBackend(backend: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { default_backend: backend });
}

// One capability's inference engine. A MAP rather than a pair, because the
// server applies it key by key onto what is stored — so this changes one
// capability without echoing the others, and two open tabs cannot undo each
// other's choice.
export function putEngineForCapability(capability: string, code: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { engines: { [capability]: code } });
}

// One model's pin; `auto` removes it. Same key-by-key server rule as above.
export function putEngineForModel(modelId: string, code: string): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { model_engines: { [modelId]: code } });
}

export function putCallsEnabled(enabled: boolean): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { calls_enabled: enabled });
}

export function putCallsParamsMode(mode: CallsParamsMode): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { calls_params: mode });
}

export function putCallsRetentionDays(days: number): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { calls_retention_days: days });
}

export function putAiIdleUnloadMinutes(minutes: number): Promise<Prefs> {
  return putJson<Prefs>("/api/prefs", { ai_idle_unload_minutes: minutes });
}

// Reveal a path in the OS file manager (same POST the breadcrumb button uses).
// `select`: show a folder selected in its parent rather than open it.
export function revealPath(fsPath: string, opts?: { select?: boolean }): Promise<void> {
  return postJson<unknown>("/api/fs/reveal", { path: fsPath, ...(opts?.select ? { select: true } : {}) }).then(
    () => undefined,
  );
}

// -- Filesystem mutations (fused_render/server.py; X-Fused write-guard) -------
// Create / delete / rename / copy entries, driven by the explorer's context
// menu. All share /api/fs/write's error contract, surfaced as the thrown
// Error's message: 400 (bad/relative path), 403 ("readonly" target), 404
// (missing src), 409 ("conflict" — destination exists, or a non-empty dir
// deleted without recursive).

// Every mutation below marks the paths it touched, so in-folder search stops
// answering from the index snapshot for that folder and walks it live — there
// is no filesystem watcher, so the corpus would otherwise keep offering the
// old name and never the new one (lib/index-freshness). It also empties the
// listing prefetch cache, whose whole hazard is repainting a directory as it
// stood BEFORE the mutation (see clearListPrefetch above).
//
// Both are recorded only on SUCCESS: a refused mutation changed nothing, so
// pessimising a folder over a 409 would drop it to the slow path for the rest
// of the session, and dropping the prefetch would throw away a listing that is
// still accurate.
//
// This is the one choke point for the mutations in this module — going through
// it is what stops a NEW wrapper from silently skipping either bookkeeping.
// `rescans` is asked of the RESULT, because whether the index will be
// rebuilt for a mutation is the server's decision and not always predictable
// from the request: a write creates a file or replaces one, and only the
// server knows which (see `created` in the /api/fs/write response).
function noteAfter<T>(
  paths: string | string[],
  p: Promise<T>,
  rescans: (out: T) => boolean = () => true,
): Promise<T> {
  return p.then((out) => {
    clearListPrefetch();
    const indexed = rescans(out);
    for (const path of Array.isArray(paths) ? paths : [paths]) {
      if (path) noteFsMutation(path, { rescans: indexed });
    }
    return out;
  });
}

// Create (or overwrite) a plain file. Used for "New File…" with empty content;
// the parent directory must already exist (the server does not mkdir -p).
// With create=true the write refuses (409 "conflict") when the path already
// exists, so "New File" can't silently clobber an existing file.
export function writeFile(path: string, content = "", create = false): Promise<StatResult> {
  return noteAfter(
    path,
    postJson<StatResult>("/api/fs/write", { path, content, create }),
    // An overwrite is not re-indexed (the index stores names), so the box must
    // not claim it is. An older server that does not answer `created` is
    // treated as having created something, which errs toward the caption.
    (out) => out.created !== false,
  );
}

// Write BYTES to a path — the shell-side twin of runtime.js's `fused.uploadFile`
// (R:3182-3190), mirrored down to the transport so a page and the shell cannot
// disagree about what an upload is:
//
//   * MULTIPART, and the Content-Type header is deliberately NOT set — the
//     browser generates `multipart/form-data; boundary=…`, and setting the
//     header by hand drops the boundary and makes the body unparseable;
//   * X-Fused forces the CORS preflight the write guard requires (D3);
//   * a read-only refusal (403 `{"error":"readonly"}`) reaches the caller as an
//     ordinary thrown HttpError carrying `status` — there is no optimistic lock
//     and no `create`, since a freshly serialized blob has no prior version to
//     conflict with.
//
// It goes through `noteAfter` like every other mutation here, which is the
// shell-side half of runtime.js's `noteFsChanged()` (R:849-865): that walks the
// same-origin ancestor chain calling `_fusedFsChanged`, which main.tsx wires to
// `clearListPrefetch` — a listing prefetched before this write must not repaint
// the folder as it stood before it.
//
// First caller: the chat's app-state DOM outline, moved out to a JSON file in
// the shots dir (apps/claude/pane/appState.ts, T:5177-5218).
export function uploadFile(path: string, blob: Blob, filename = "upload"): Promise<StatResult> {
  const form = new FormData();
  form.append("path", path);
  form.append("file", blob, filename);
  return noteAfter(
    path,
    fetch("/api/fs/upload", { method: "POST", headers: { "X-Fused": "1" }, body: form })
      .then((res) => res.json().then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (!res.ok) throw httpError(data, res.status);
        return data as StatResult;
      }),
    (out) => out.created !== false,
  );
}

// Create a single directory (no mkdir -p — a missing parent is a 400).
/** Raise the user's OWN file dialog, in the server process, and get back the
 *  absolute path they chose — `null` on a cancel, which is an answer and must
 *  not be re-asked.
 *
 *  The one way for shell code to learn a path: a browser's `<input type=file>`
 *  hands over BYTES and strips the path on purpose, so an endpoint that takes a
 *  path (`/api/ai/image`'s `image`) is otherwise only reachable by uploading a
 *  copy of a file this machine already has. Throws on 409 (a dialog is already
 *  up), 501 (this machine has no dialog — `Config.native_dir_picker` says so up
 *  front) and 500.
 *
 *  `types` narrows the dialog to those extensions (bare, no dot) — a caller that
 *  can read three formats should not be offered a fourth. It is the dialog's
 *  half of the job and NOT the check: a drag-drop never sees the dialog, and the
 *  Linux backends can only suggest, so a caller still refuses what it cannot
 *  read in its own words. */
export function pickFile(
  opts: { start?: string; title?: string; types?: string[] } = {},
): Promise<string | null> {
  return postJson<{ path: string | null }>("/api/fs/pick-file", opts).then((r) => r.path);
}

/** `pickFile` with the dialog's multi-select on: a non-empty list of paths,
 *  or null on a cancel. On macOS the user shift/cmd-clicks several; the Linux
 *  dialog picks one per click and the server answers a one-item list, so a caller never branches on the platform — it only gets fewer per
 *  click there. Same 409/501/500 as `pickFile`. */
export function pickFiles(
  opts: { start?: string; title?: string; types?: string[] } = {},
): Promise<string[] | null> {
  return postJson<{ paths: string[] | null }>("/api/fs/pick-files", opts).then((r) => r.paths);
}

export function mkdir(path: string): Promise<StatResult> {
  return noteAfter(path, postJson<StatResult>("/api/fs/mkdir", { path }));
}

// Remove a file or directory. A non-empty directory needs recursive=true (the
// context menu passes it only after the confirm dialog spells that out).
// With trash=true the entry is moved to the OS bin instead — ~/.Trash on macOS,
// the freedesktop XDG trash on Linux. Where THIS PATH
// cannot use the bin (a Linux cross-device move, a remote mount, a platform with
// no backend) the server replies 501 "trash unsupported" and the caller falls
// back to the irreversible hard delete.
//
// `trashed_to` is WHERE a trash move landed — present only when the server
// chose that path itself (its own os.rename into ~/.Trash), absent when Finder
// did the move and therefore picked the location. It is what makes a trash
// delete undoable: with it the delete is a rename pair like any other
// relocation (explorer/lib/fs-undo). Never present on a hard delete.
export function deleteEntry(
  path: string,
  recursive = false,
  trash = false
): Promise<{ deleted: string; trashed?: boolean; trashed_to?: string }> {
  return noteAfter(
    path,
    postJson<{ deleted: string; trashed?: boolean; trashed_to?: string }>("/api/fs/delete", {
      path,
      recursive,
      trash,
    })
  );
}

// Move/rename src -> dst (also the paste-of-a-cut move). An existing dst is a
// 409 unless overwrite=true.
export function renameEntry(src: string, dst: string, overwrite = false): Promise<StatResult> {
  return noteAfter([src, dst], postJson<StatResult>("/api/fs/rename", { src, dst, overwrite }));
}

// Move an entry INTO or OUT OF the OS bin. Same guards and same error contract
// as renameEntry (it delegates to the very same handler server-side), plus one
// thing a plain rename cannot do: it keeps the bin's own bookkeeping straight —
// on Linux the freedesktop `.trashinfo` sidecar is written when the entry moves
// into the trash and removed when it moves back out.
//
// This is the primitive undo/redo uses for a `"delete"` op, and the only reason
// it is separate from renameEntry: the sidecar is server-side knowledge, so the
// undo stack stays a list of plain path pairs and picks a primitive by kind
// (explorer/lib/fs-undo's applyFsOp) rather than learning what a trash is.
export function trashMove(from: string, to: string): Promise<StatResult> {
  return noteAfter([from, to], postJson<StatResult>("/api/fs/trash-move", { from, to }));
}

// Copy src -> dst (paste-of-a-copy, and Duplicate). Same 409-on-existing-dst
// rule as rename; a directory copied into itself/a descendant is a 400.
export function copyEntry(src: string, dst: string, overwrite = false): Promise<StatResult> {
  return noteAfter(dst, postJson<StatResult>("/api/fs/copy", { src, dst, overwrite }));
}

// The archive formats /api/fs/compress accepts. Kept as a union so a typo
// can't reach the server, which answers an unknown format with a 400.
export type ArchiveFormat = "zip" | "git-bundle" | "git-archive";

// Compress a FOLDER into `dest` (a sibling archive, named by the caller so a
// clash can be resolved against the listing first). Same 409-on-existing-dest
// and "readonly" contract as rename/copy. The git formats require `path` to be
// a repository root — see gitRepoInfo.
export function compressEntry(
  path: string,
  format: ArchiveFormat,
  dest: string
): Promise<StatResult> {
  return noteAfter(dest, postJson<StatResult>("/api/fs/compress", { path, format, dest }));
}

// Whether `path` is the work-tree ROOT of a git repository — the gate for the
// two git entries in the Compress submenu. It shells out to git, so it is
// fetched lazily on submenu hover, never as part of rendering a row.
export function gitRepoInfo(path: string): Promise<{ path: string; is_repo_root: boolean }> {
  return getJson("/api/fs/git-repo?path=" + encodeURIComponent(path));
}

// -- OS clipboard bridge (server/routers/clipboard.py) -----------------
// The webview can't read or write the native file flavors Finder/Explorer/
// Nautilus use, so the local backend does it for us and we trade in absolute
// paths. `token` is a content fingerprint of the ordered path list — the
// caller keeps the last one it SAW so an untouched clipboard never clobbers a
// pending in-app cut. `supported: false` means this machine has no bridge
// (no pyobjc, no xclip, a sandbox); it is a normal 200, not an error.
export interface OsClipboard {
  paths: string[];
  token: string;
  supported: boolean;
}

export function readOsClipboard(): Promise<OsClipboard> {
  return getJson<OsClipboard>("/api/clipboard/files");
}

export function writeOsClipboard(
  paths: string[]
): Promise<{ token: string; supported: boolean }> {
  return postJson<{ token: string; supported: boolean }>("/api/clipboard/files", { paths });
}

// -- Template management (fused_render/templates_api.py; TEMPLATE_MGMT_SPEC) --
//
// Two template dirs, modelled as an ordered list of "sources" (core is
// read-only/version-gated, user is editable). The registry maps a dot-key
// (extension pattern) to an ordered list of template names, first = default.

// A template dir. TODAY exactly two (core, user); modelled as a list so a
// third (org/project) can be appended later with no UI rework.
export interface TemplateSource {
  id: string; // "core" | "user"
  label: string;
  editable: boolean;
  precedence: number; // higher wins
  dir: string; // absolute path of this source's templates directory
}

// The four registry key shapes (grammar in server.py _key_segments).
export type KeyKind = "simple" | "compound" | "wildcard" | "directory";

// -- Inventory (GET /api/templates/inventory) --------------------------------

// One resolved template folder. If a user folder shadows a core folder of the
// same name, ONE entry is emitted with source="user" and shadowsCore=true.
export interface InventoryTemplate {
  name: string;
  source: string; // source id
  editable: boolean;
  hasIcon: boolean;
  hasCondition: boolean; // folder has a condition.py gate (SPEC CT-12)
  usedBy: string[]; // registry keys whose effective list contains this name
  shadowsCore: boolean;
  path: string; // absolute path of this template's folder on disk (core or user)
}

export interface TemplateInventory {
  sources: TemplateSource[];
  templates: InventoryTemplate[];
}

export function getTemplateInventory(): Promise<TemplateInventory> {
  return getJson<TemplateInventory>("/api/templates/inventory");
}

// -- Registry (GET/PUT /api/templates/registry) ------------------------------

// One name in an entry's effective ordered list, resolved to a folder. A name
// the registry references but that no folder backs has exists:false (broken).
export interface RegistryTemplateRef {
  name: string;
  source: string; // source id the folder comes from
  exists: boolean;
  hasIcon: boolean;
}

export interface RegistryEntry {
  key: string;
  keyKind: KeyKind;
  templates: RegistryTemplateRef[]; // effective ordered list, first = default
  resolvedSource: string; // which source supplied the effective value
  overridesCore: boolean; // the user registry defines this key
  disabled: boolean; // effective value is null (previews disabled)
  coreTemplates: string[] | null; // builtin registry's names for this key, or null
  userValue?: string[] | null; // raw user-registry value, present only if a user key exists
  error?: string | null; // set when this key's registry value is invalid (fails to resolve)
}

export interface RegistryResult {
  sources: TemplateSource[];
  entries: RegistryEntry[];
  builtin_registry: string; // path (back-compat)
  user_registry: string; // path (back-compat)
  error?: string | null;
  // `error` split by file: only the user's registry.json has an in-app fix
  // (repairTemplateRegistry); the packaged one heals on restart.
  user_error?: string | null;
  core_error?: string | null;
}

export function getTemplateRegistry(): Promise<RegistryResult> {
  return getJson<RegistryResult>("/api/templates/registry");
}

// Upsert one USER-registry key. value = ordered names, or null to disable.
// Returns the recomputed entry.
export function putRegistryBinding(key: string, value: string[] | null): Promise<RegistryEntry> {
  return putJson<RegistryEntry>("/api/templates/registry", { key, value });
}

// Remove a user override (revert to core). Returns the recomputed entry, or a
// tombstone when no such key exists at all any more.
export interface RegistryRemoved {
  key: string;
  removed: true;
}

export function resetRegistryBinding(key: string): Promise<RegistryEntry | RegistryRemoved> {
  return postJson<RegistryEntry | RegistryRemoved>("/api/templates/registry/reset", { key });
}

// Which registry key (if any) governs previews for one path — the seam
// FallbackPreview uses to offer "restore default previews" instead of sending
// someone off to hand-edit registry.json. `{key: null}` means neither registry
// has a matching key at all (nothing to fix from here). Either error field can
// be set even alongside a resolved `key`: a registry FILE that fails to parse
// can hide a key that would otherwise have matched — a distinct problem from
// one key's own `error`. The two error fields are NEVER merged: `registryError`
// (the user's registry.json) is the one `repairTemplateRegistry` can act on;
// `coreRegistryError` (the packaged core registry) has no in-app fix — it's
// immutable package data, healed only by the app's own startup check — so a
// caller must not offer the repair action for it.
type RegistryFileErrors = { registryError?: string | null; coreRegistryError?: string | null };
export type RegistryEntryForPath = (RegistryEntry & RegistryFileErrors) | ({ key: null } & RegistryFileErrors);

export function getRegistryEntryForPath(path: string, isDir: boolean): Promise<RegistryEntryForPath> {
  const params = new URLSearchParams({ path, is_dir: isDir ? "true" : "false" });
  return getJson<RegistryEntryForPath>("/api/templates/registry/for-path?" + params.toString());
}

// Repair a USER registry.json that fails to parse: the unreadable file is
// backed up alongside itself (never deleted) and replaced with a fresh empty
// one. A no-op (`repaired: false`) when the file already parses or is absent.
export interface RegistryRepairResult {
  repaired: boolean;
  backupPath?: string;
}

export function repairTemplateRegistry(): Promise<RegistryRepairResult> {
  return postJson<RegistryRepairResult>("/api/templates/registry/repair", {});
}

// -- Export / import ---------------------------------------------------------
// Export works for ANY template (core or user); import always lands in the user
// source. Zips are folders only (no registry.json).

// GET url for the export zip (folders only, no registry.json). Names go out as
// repeated `names=` params (not comma-joined) so a folder name containing a
// comma round-trips intact.
export function exportTemplatesUrl(names: string[]): string {
  const qs = names.map((n) => "names=" + encodeURIComponent(n)).join("&");
  return "/api/templates/export?" + qs;
}

// Download the export zip via fetch + blob rather than a bare <a download>, so a
// non-2xx JSON error (unknown name, missing names) is surfaced to the caller
// instead of being silently saved as a corrupt `.zip`. Throws on failure.
export async function downloadTemplatesExport(names: string[]): Promise<void> {
  const res = await fetch(exportTemplatesUrl(names));
  if (!res.ok) {
    let message = `export failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      /* non-JSON error body — keep the status-based message */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = "fused-render-templates.zip";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Give the click a tick to start the download before releasing the blob.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

// The exported card's thumbnail: the preview.png INSIDE the .fused at `path`,
// served as bytes by a single-member zip read (never an extraction). 404s when
// the file ships without one — the card's onError fallback owns that case.
export function appfilePreviewUrl(path: string): string {
  return "/api/appfile/preview?path=" + encodeURIComponent(path);
}

/** The payload's icon.svg / icon.png (404 without one). */
export function appfileIconUrl(path: string): string {
  return "/api/appfile/icon?path=" + encodeURIComponent(path);
}

// -- Installing a `.fused` (SPEC §43 AF-14) ------------------------------------
// The install page's two calls: the read-only probe (what installing would
// do) and the X-Fused install POST. Server: fused_render/server/routers/
// appfile.py over appfile.install_target / install_app_file.

/** What installing would do. `new` installs; `update` replaces an unchanged
 *  copy; the WARN states (`needs_force`) — `diverged` (copy edited since),
 *  `same`, `downgrade`, `unknown` (no install record) — need a confirmed
 *  second click; `clash` (another app holds the folder) cannot install.
 *  A GitHub-link build (`git` set, DL-9) adds `local` (the copy has changes
 *  of its own — update it with git) and `replace` (a file-installed copy the
 *  clone replaces; `needs_force`). */
export type AppFileState =
  | "new"
  | "update"
  | "diverged"
  | "same"
  | "downgrade"
  | "unknown"
  | "clash"
  | "local"
  | "replace"
  // stage B (§18.4): a GitHub link opened for an app installed from the
  // Marketplace — following it directly is the user's explicit switch.
  | "switch-link";

/** The payload's `metadata.json`, type-checked field by field (display only). */
export interface AppFileMetadata {
  name: string | null;
  description: string | null;
  version: string | null;
  category: string | null;
  requires_python: boolean | null;
  author: { name: string; github: string | null } | null;
  tags: string[];
}

export interface AppFileProbe {
  name: string;
  slug: string;
  app_id: string | null;
  /** Where the copy is, or would be (absolute, forward slashes). */
  path: string;
  installed: boolean;
  found_by: "id" | "slug" | "git" | null;
  /** A keep-data uninstall left this app's `.fused/` there. */
  husk: boolean;
  state: AppFileState;
  needs_force: boolean;
  /** A GitHub-link build (`open?git=`): installs as a clone of `url`. */
  git?: {
    url: string;
    commit: string;
    /** Installed GitHub-link copy only (contrib §16.8): whose latest it gets. */
    who?: string | null;
    /** Installed GitHub-link copy only: the user has changes of their own.
     *  Present (either way) exactly when this is such a copy. */
    changes?: boolean;
    /** Installed GitHub-link copy only: the user's own files the author's
     *  latest would land on (up to 12). */
    collision?: string[];
    /** Installed GitHub-link copy only: its app page has the Source panel to
     *  act on (the A1 switch) — only then does the page point at it. */
    app_page?: boolean;
    /** Stage B, state `switch-link`: the copy is a Marketplace copy (`kind`)
     *  and `switch` is the server's question ("Follow alice directly? …"). */
    kind?: string | null;
    switch?: string | null;
  } | null;
  /** The file sits in the deep-link downloads cache, not a folder of the user's. */
  downloaded?: boolean;
  exported_at: string | null;
  installed_exported_at: string | null;
  installed_at: string | null;
  /** `diverged`: the installed files that differ from the install. */
  changed: string[];
  other_name: string | null;
  /** The entry page, relative to the app folder. */
  entry: string;
  /** The installed copy's entry page (absolute), when installed. */
  entry_path: string | null;
  files: { path: string; size: number }[];
  bytes: number;
  format: number | null;
  has_icon: boolean;
  has_preview: boolean;
  readme?: string | null;
  metadata?: AppFileMetadata | null;
  /** The experts the app brings (its packed `expert-*.fusedexpert` files, probed): a row that could not be read
   *  carries only `error`, and never blocks the install. */
  experts?: AppFileExpert[];
}

export interface AppFileExpert {
  /** The id the app's page declares. */
  id?: string;
  name?: string;
  about?: string;
  skills?: number;
  /** What installing does with it here (appfile.packed_experts): new | update | same | source | removed |
   *  elsewhere (another copy of this app on this Mac is its home) | off. */
  state?: string;
  /** For `elsewhere`: the name of the app folder that provides it. */
  provider?: string;
  error?: string;
}

export interface AppFileInstallResult extends AppFileProbe {
  /** `switched`: a Marketplace copy now follows the author directly. */
  action: "installed" | "updated" | "switched";
  /** The engine's own sentence for a switch. */
  message?: string | null;
  /** The installed entry page (absolute). */
  entry: string;
  entry_view: string;
  entry_embed: string;
}

export function getAppFileProbe(path: string, opts?: { signal?: AbortSignal }): Promise<AppFileProbe> {
  return getJson<AppFileProbe>("/api/appfile/install?path=" + encodeURIComponent(path), opts);
}

export interface AppFileCopyResult {
  action: "copied";
  name: string;
  /** The new app's folder, `app/<slug(name)>` (absolute). */
  path: string;
  app_id: string | null;
  entry: string;
  entry_view: string;
  entry_embed: string;
}

/** Install the `.fused` at `file` as a NEW, independent app called `name`
 *  beside the installed copy: its own app id and title, no install record,
 *  so it never takes this file's updates. Throws (409) when the name's
 *  folder exists. */
export function installAppFileCopy(file: string, name: string): Promise<AppFileCopyResult> {
  return postJson<AppFileCopyResult>("/api/appfile/install/copy", { file, name });
}

/** Install (or update) the `.fused` at `file`. A warn state answers 409 with
 *  the fresh probe until `force` — that comes back as `{needsConfirm}` rather
 *  than a throw, so the page can re-render the state the copy is really in. */
export async function installAppFile(
  file: string,
  force: boolean,
  opts: { switch?: boolean } = {},
): Promise<{ ok: AppFileInstallResult } | { needsConfirm: AppFileProbe }> {
  try {
    // `switch`: the `switch-link` state's yes — a Marketplace copy starts
    // following the author directly (§18.4 `switch_to_link`).
    const body = opts.switch ? { file, force, switch: true } : { file, force };
    return { ok: await postJson<AppFileInstallResult>("/api/appfile/install", body) };
  } catch (e) {
    const err = e as HttpError;
    const target = (err.body as { target?: AppFileProbe } | undefined)?.target;
    if (err.status === 409 && target) return { needsConfirm: target };
    throw e;
  }
}

// The `.fused` app file export (SPEC §43, D385). Once a browser blob download
// (`downloadAppFile`, GET /api/appfile/export); every caller now goes through
// the share sheet, and the sheet needs the real path back, so the server-side
// save below is the one client of the export route left.
//
// Writes the `.fused` straight to the platform Downloads folder — server
// side, not a browser blob download — and answers the real absolute path it
// landed at. This is what makes the export immediately searchable: the
// server queues its own destination folder for reindexing on the same
// request, which a browser-owned save can never do because the server never
// learns where the browser put the file.
export async function saveAppFileToDisk(
  path: string,
  // The caller's own display name for the file (no extension) — a version
  // export computes one carrying its version label so a v7 export sitting
  // beside a live export in Downloads is never ambiguous. Falls back to the
  // app folder's own name server-side when omitted or blank.
  name?: string,
): Promise<string> {
  return (await exportAppFileToDisk(path, name)).path;
}

/** `saveAppFileToDisk`, plus what the export packed of the app's own experts
 *  (`experts`, experts/owned.py `pack`; absent from a server without them). */
export async function exportAppFileToDisk(
  path: string,
  name?: string,
): Promise<{ path: string; experts: PackedExperts | null }> {
  const form = new FormData();
  form.set("path", path);
  if (name) form.set("name", name);
  const res = await fetch("/api/appfile/export/save", {
    method: "POST",
    headers: { "X-Fused": "1" },
    body: form,
  });
  if (!res.ok) {
    let message = `export failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      /* non-JSON error body — keep the status-based message */
    }
    throw new Error(message);
  }
  const data = await res.json();
  return { path: data.path as string, experts: (data.experts as PackedExperts | undefined) ?? null };
}

// Download the `.fused` at an http(s) `url` into ~/.fused-render/downloads
// (keyed on the app id, so a re-click updates one file) and answer the saved
// absolute path (DL-8). Caller opens it like any other .fused: on its install
// page (AF-14) — the download has no confirm, the install page is one.
/** `{url}`: download a hosted `.fused`; `{git}`: build one from the single
 *  app in a public GitHub repo. Either answers the saved file's path. */
export function fetchAppFile(src: { url: string } | { git: string }): Promise<{ file: string }> {
  return postJson<{ file: string }>("/api/appfile/fetch", src);
}

// Delete one USER template folder (core templates are read-only, 404 here).
// With cleanRegistry the USER registry is also swept of bindings referencing
// the name (a user key whose value is emptied by the sweep is removed — revert
// to core, never left as [] which means disabled, D109); without it bindings
// are left untouched and resolve broken until rebound.
export function deleteTemplate(
  name: string,
  cleanRegistry: boolean,
): Promise<{ deleted: string; registryKeysCleaned?: string[] }> {
  return postJson<{ deleted: string; registryKeysCleaned?: string[] }>("/api/templates/delete", {
    name,
    cleanRegistry,
  });
}

// Author-recommended binding key for a staged template (from the bundle's
// recommendation.json). Status reflects this machine's registry:
//   new           — key not bound here yet (accepted by default)
//   already-bound — this template is already on that key (no-op, informational)
//   disabled      — the user disabled this key locally (off by default)
export type RecommendedKeyStatus = "new" | "already-bound" | "disabled";

export interface RecommendedKey {
  key: string;
  status: RecommendedKeyStatus;
}

// One candidate template found in an uploaded zip (a top-level directory).
export interface ImportItem {
  name: string;
  valid: boolean; // has template.html
  hasTemplateHtml: boolean;
  conflictsExisting: boolean; // a user folder of this name already exists
  fileCount: number;
  recommendedKeys?: RecommendedKey[];
}

// Step 1 of import: staged, not yet committed.
export interface ImportStageResult {
  importId: string;
  expiresInSec: number;
  items: ImportItem[];
  warnings: string[];
}

export type ImportResolution = "overwrite" | "skip" | "keep-both";

// Step 2 result: what the commit did per item.
export interface ImportCommitResult {
  imported: string[];
  skipped: string[];
  overwritten: string[];
  renamed: Record<string, string>;
  // Bindings the commit applied (key → FINAL template name, after any
  // keep-both rename). Absent/empty when no bindings were requested.
  bindingsApplied?: { key: string; template: string }[];
}

// Stage an import zip (step 1). Multipart — the browser sets the multipart
// boundary Content-Type, so we must NOT set it ourselves; the X-Fused header
// still forces the write-guard preflight (same guard as mutateJson).
export async function importTemplates(file: File): Promise<ImportStageResult> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/templates/import", {
    method: "POST",
    headers: { "X-Fused": "1" },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as ImportStageResult;
}

// Commit a staged import (step 2): resolve conflicts and move into place.
// `bindings` maps ORIGINAL staged names (even for keep-both renames — the
// server maps to the final name) to the registry keys to bind.
export function commitImport(
  importId: string,
  resolutions: Record<string, ImportResolution>,
  bindings?: Record<string, string[]>,
): Promise<ImportCommitResult> {
  return postJson<ImportCommitResult>(
    "/api/templates/import/" + encodeURIComponent(importId) + "/commit",
    bindings ? { resolutions, bindings } : { resolutions },
  );
}

// -- New template (POST /api/templates/new) ----------------------------------
// Scaffold a new USER template folder and, for each extension, bind it as the
// default for that key. `bindings` lists the registry keys that were bound.
export interface NewTemplateResult {
  ok: true;
  name: string;
  path: string;
  bindings: string[];
}

// Extensions are dot-prefixed (e.g. ".csv"); [] scaffolds the folder with no
// bindings (add them later via the bindings UI).
export function createTemplate(name: string, extensions: string[]): Promise<NewTemplateResult> {
  return postJson<NewTemplateResult>("/api/templates/new", { name, extensions });
}

// Resolve a claude-cli:// deep link into a user template's folder. The
// caller navigates to the returned URL (window.location.href) so the OS
// hands it to Claude Code's registered scheme handler.
export function openTemplateInClaude(name: string): Promise<{ url: string }> {
  return postJson<{ url: string }>("/api/templates/open-in-claude", { name });
}

// -- Apps (GET /api/apps, POST /api/apps/new) ---------------------------------
// An app folder one to three levels under the workspace, found by a bounded
// recursive walk (the rules live in app_listing.workspace_apps: a page makes a
// folder an app — any *.html at depth 1 or 2, an index.html at depth 3, nothing
// deeper; a page-less folder is a shelf, walked but never listed).
// `tag` is the FIRST path segment — any folder qualifies, there is no fixed tag
// set, and a third-level app carries the same tag as its second-level
// neighbours. `entry_html` is the app's "/" route entry file (absolute path);
// the workspace walk only lists folders with a page, so it is non-null in
// practice. `title` comes from that file's <title>, null falls back to the
// folder name in the UI.
export interface AppInfo {
  name: string;
  tag: string;
  path: string;
  entry_html: string | null;
  // The file a card opens and previews — the entry HTML for an app of the
  // folder-with-a-page shape. Reported separately from `entry_html`, which is
  // the narrower claim that the entry is a renderable page and so the only one
  // the HTML-only /render iframe may be pointed at. Optional for older backends
  // that predate the key — read it through entryOf(), never directly.
  entry?: string | null;
  // The app's authored thumbnail: an absolute path to a `preview.png` at the
  // folder's root, or null when there is none (and undefined on backends that
  // predate the key). A card renders it through /api/fs/raw INSTEAD of the live
  // scaled iframe of `entry_html` — an author's chosen still beats whatever the
  // page happens to look like with no data in it.
  preview_image?: string | null;
  // The authored category from the app folder's `metadata.json` (the showcase
  // repo's per-app metadata shape), or null when absent/invalid. Undefined on
  // older backends. Apps without one only appear under the "All" filter.
  category?: string | null;
  // The app's optional icon at the folder's root (absolute path) — `icon.svg`,
  // else `icon.png`, the shell's precedence (app_listing.ICON_NAMES) — and its
  // mtime — the mark a card draws to the left of its name, the same file the
  // sidebar's Projects row and the app's tab favicon draw. Null for an app
  // without one (and for an exported `.fused`, which has no folder root),
  // undefined on backends that predate the keys; draw it through appIconUrl.
  icon?: string | null;
  icon_mtime?: number | null;
  title: string | null;
  // Last-modified time, epoch seconds. Optional/null for servers that don't
  // report it (older backends) — those sort last in the Home grid.
  updated_at?: number | null;
  // Last-opened time, epoch seconds, from the app recents store
  // (~/.fused-render/app_recents.json). Null for an app never opened, and
  // undefined on older backends — both fall back to updated_at in sortApps.
  opened_at?: number | null;
  // "appfile" for a `.fused` FILE row — `path`/`entry` are the file itself,
  // so surfaces must not offer folder actions (open-folder, export) on it,
  // and it contributes no Folders chip (repoChips). The hub no longer lists
  // such rows (AF-14: an app file is an installer); the kind survives for a
  // dock/menubar pin of a `.fused` and for older backends. Undefined for
  // every folder-shaped app.
  kind?: "appfile";
  // Where this copy came from and how many proposals wait on it — the card's
  // quiet source line and inbox pill (server/routers/apps.py, from the
  // contribution loop's cached records — docs/CONTRIB_LOOP.md §12.2). `label`
  // is the product sentence ("GitHub link · follows alice/x", "Remix of
  // alice/x", "Your app"); `kind` says which, so a card can stay quiet for an
  // app of the reader's own. Undefined while the loop is off, on rows it has
  // no record for, and on older backends.
  contrib?: AppCardContrib;
}

export interface AppCardContrib {
  label: string;
  inbox: number;
  kind?: "own" | "github" | "remix" | "marketplace";
  /** Stage B (§18.4): a release Fused blocked is in this copy. `soft` and
   *  not yet `confirmed`: opening the app asks first. */
  block?: {
    level: "hard" | "soft";
    reason: string;
    what_to_do: string;
    confirmed?: boolean;
  } | null;
}

// The uninstall policy class the server assigned (routers/app_uninstall.kind_for).
export type UninstallKind = "folder" | "linked" | "showcase";

// What uninstalling an app costs — the confirm dialog's numbers (AF-15).
export interface UninstallPreflight {
  path: string;
  name: string;
  exists: boolean;
  kind: UninstallKind;
  trash_supported: boolean;
  // `<app>/.fused` — the app's own data, kept or deleted by the user's choice.
  data_bytes: number;
  data_files: number;
  // Changed paths git reports for the app, null when no repo owns it.
  uncommitted: number | null;
  // Tasks under the folder (archived by the uninstall, not erased).
  tasks: number;
  // Bot builds whose folder this is.
  bots: string[];
  // Experts this app owns (experts/owned.py `owned_by`): kept as the user's own by default, or removed too.
  experts?: { id: string; name: string; memory_lines: number; skills: number }[];
}

export function getUninstallPreflight(path: string): Promise<UninstallPreflight> {
  return getJson<UninstallPreflight>(
    `/api/apps/uninstall/preflight?path=${encodeURIComponent(path)}`,
  );
}

export interface UninstallResult {
  ok: boolean;
  path: string;
  kind: UninstallKind;
  keep_data: boolean;
  removed_files: boolean;
  data_kept_at: string | null;
  trashed_to?: string;
  archived?: number;
  // The app's own experts after the uninstall: removed (`remove_experts`) or kept; `error` one that could not be.
  experts?: { id: string; name: string; removed: boolean; error?: string }[];
}

/** Remove the app from every list and, for a workspace folder, from disk:
 *  the whole folder (`keep_data: false`, Trash — 501 means the OS has no bin
 *  for this path and nothing was removed: offer `mode: "delete"`), or its
 *  files and git only, leaving `.fused/` (`keep_data: true`). The experts the
 *  app owns stay as the user's own unless `remove_experts`. */
export function uninstallApp(
  path: string,
  opts: { keep_data?: boolean; mode?: "trash" | "delete"; remove_experts?: boolean } = {},
): Promise<UninstallResult> {
  return postJson<UninstallResult>("/api/apps/uninstall", { path, ...opts });
}

export function getApps(): Promise<{ apps: AppInfo[] }> {
  return getJson<{ apps: AppInfo[] }>("/api/apps");
}

// One PAGE of the hub (GET /api/apps with `limit`). Filtered, sorted and
// sliced on the server from its discovery snapshot: `apps` is the slice,
// `total` the filtered count, `total_all` the whole catalog, and `tags` /
// `categories` the chip rows for the WHOLE catalog (a chip row derived from
// one page would lose options as the rest arrived). The order is the
// server's — recency first, then name — and pages are appended as they come,
// so a client must not re-sort them (see Apps.tsx).
export interface AppsPage {
  apps: AppInfo[];
  offset: number;
  limit: number;
  total: number;
  total_all: number;
  tags: string[];
  categories: string[];
}

export type GallerySort = "edited" | "name" | "oldest";

export interface AppsPageParams {
  sort?: GallerySort;
  starred?: boolean;
  offset: number;
  limit: number;
  tag?: string | null;
  category?: string | null;
  q?: string;
  // Rebuild the server's snapshot before answering — for the refetch after a
  // create or a showcase sync, when the folder that changed is exactly the one
  // a 20 s TTL would hide.
  fresh?: boolean;
}

export function getAppsPage(p: AppsPageParams, signal?: AbortSignal): Promise<AppsPage> {
  const params = new URLSearchParams();
  params.set("offset", String(p.offset));
  params.set("limit", String(p.limit));
  if (p.tag) params.set("tag", p.tag);
  if (p.category) params.set("category", p.category);
  if (p.q) params.set("q", p.q);
  if (p.sort) params.set("sort", p.sort);
  if (p.starred) params.set("starred", "1");
  if (p.fresh) params.set("fresh", "1");
  return getJson<AppsPage>(`/api/apps?${params.toString()}`, { signal });
}

// Home needs one recent row, not the exhaustive /apps catalog. The backend
// hydrates stored recents first and only falls back to workspace discovery when
// those do not fill the requested row.
export function getHomeApps(
  limit: number,
  sort: "opened" | "updated" | "name" = "opened",
): Promise<{ apps: AppInfo[] }> {
  return getJson<{ apps: AppInfo[] }>(
    `/api/apps/home?limit=${encodeURIComponent(String(limit))}${sort !== "opened" ? `&sort=${sort}` : ""}`,
  );
}

// (postAppOpen is gone — D301: the SERVER records app opens when GET /render
// serves a page carrying the fused-app marker; no client post feeds opened_at
// any more. The endpoint survives server-side for older clients only.)

// Which enabled background apps (server/background_apps.py) currently have a
// live daemon, keyed by folder path — feeds the /apps grid's "running" badge
// (Apps.tsx). Cheap by design: the endpoint reads only engine_host.current,
// no folder walk, no toml reads.
export function getBackgroundAppsRunning(): Promise<{ running: Record<string, boolean> }> {
  return getJson<{ running: Record<string, boolean> }>("/api/apps/background/running");
}

/** One live engine child (server/engine_host.py `Child`), as
 *  `GET /api/engines/running` reports it (D591). */
export interface RunningEngine {
  engine_id: string;
  pid: number;
  version: string;
  /** The declaring folder for a background app's daemon, "" for a template
   *  engine (which has no folder of its own). */
  folder: string;
  /** The module a `main =` daemon serves — "" for a `daemon =` app or a
   *  template daemon. */
  module: string;
  /** Seconds since this child's bring-up began. */
  uptime_s: number;
  /** The manifest's idle-retire policy in seconds; `0` means resident — a
   *  written `daemon =` and every template daemon. */
  idle_timeout_s: number;
  /** Seconds since the last call finished (stamped at completion, not at
   *  routing — and at bring-up for a child that has never served one). Only
   *  meaningful against a non-zero `idle_timeout_s`. */
  idle_for_s: number;
  /** Idle-retire is currently skipping this child. NOT "a call is in flight
   *  right now": `mark_busy` only runs for a bounded child (`idle_timeout_s
   *  > 0`), so a resident `daemon =` app serving a request always reports
   *  `busy: false` here — this field structurally cannot answer "is this
   *  engine in use". */
  busy: boolean;
}

/** Every engine daemon running right now — the status bar's Engines section.
 *  Read-only and unguarded, like `getBackgroundAppsRunning` above: the server
 *  snapshots a dict it already holds and polls one `Popen` per child, so there
 *  is no walk and no spawn behind this. */
export function getRunningEngines(): Promise<{ engines: RunningEngine[] }> {
  return getJson<{ engines: RunningEngine[] }>("/api/engines/running");
}

/** Stop one engine child. Recoverable for all three kinds — a template engine
 *  respawns on the next `ensure`, a warm app worker on its next call, and a
 *  background daemon going down is the documented "quit this app" action —
 *  which is why the panel offers it as a plain button (D591). */
export function stopEngine(engineId: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>(`/api/engines/${encodeURIComponent(engineId)}/stop`, {});
}

// The folder's app entry page (its first top-level .html carrying
// `<meta name="fused-app">`, resolved by the server's one copy of the rule) or
// null. Feeds the explorer's "Open app" button.
// Write (or replace) an app folder's authored still, `preview.png`, from a
// capture of what the preview frame is showing (appShot.captureAppPreview).
// The path-bar's "Set Current View as Preview". `replaced` says which verb it
// was; the caller asks before the overwrite, not after.
export async function setAppPreview(
  dir: string,
  preview: Blob,
): Promise<{ path: string; replaced: boolean }> {
  const form = new FormData();
  form.set("path", dir);
  form.set("preview", preview, "preview.png");
  const res = await fetch("/api/apps/preview", {
    method: "POST",
    headers: { "X-Fused": "1" },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; path?: string; replaced?: boolean };
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return { path: body.path ?? dir + "/preview.png", replaced: !!body.replaced };
}

export interface AppEntryInfo {
  entry: string | null;
  // The fused page API version the entry declares via
  // `<meta name="fused-api-version">` — 0 when undeclared (every app authored
  // before the tag existed), null when there is no entry. Beside the version
  // the runtime speaks now. No button hangs off these any more: the gap is a
  // ROW of the App Doctor checklist (`getAppDoctor`), which is what replaced
  // the standalone Migrate button. Both optional so an older server (entry
  // only) still types.
  api_version?: number | null;
  current_api_version?: number;
  // A migration task on this entry that has not finished (pending, sending,
  // or running with no verdict yet). Null / absent when none.
  migration_task?: { id: string; state: string; run_id: string | null } | null;
}

// `opened` is the explorer saying "this folder was just opened": the server
// then also notes the git auto-sync check for it. Only the listing sets it —
// every other caller is a probe, not an open.
export function getAppEntry(
  path: string,
  opts?: { opened?: boolean },
): Promise<AppEntryInfo> {
  return getJson<AppEntryInfo>(
    `/api/apps/entry?path=${encodeURIComponent(path)}${
      opts?.opened ? "&opened=1" : ""
    }`,
  );
}

// Create the fused-API MIGRATION task on an app's entry page: the same task
// shape /api/apps/new creates, its prompt invoking the fused-render-api-migration
// skill for the jump from the declared version to the current one. 409 when the
// app is already current, 404 when the folder has no entry.
//
// No UI calls this any longer — the App Doctor button took the place of the
// Migrate button on both surfaces, and its fix session routes a stale version
// through the migration skill itself. The endpoint stays as the narrow,
// single-purpose way to ask for exactly that one task.
export interface MigrateAppResult extends NewAppResult {
  from_version: number;
  to_version: number;
}

export function migrateApp(
  path: string,
  model: DefaultModel = "",
  effort: SessionEffort = "",
): Promise<MigrateAppResult> {
  return postJson<MigrateAppResult>("/api/apps/migrate", { path, model, effort });
}

// ---- App Doctor (fused_render/app_doctor.py) --------------------------------
//
// The share-readiness checklist for one app folder: deterministic checks only —
// a row is `pass`, `fail`, or `skip` (the check could not run: no entry to read,
// no git repo, an optional file that isn't there), never a judgment on its own.
// `kind` tells a "fact" row (the check IS the judgment — a file exists or does
// not) from a "candidate" row (`secrets`, `device-paths`: a pattern match that
// only LOCATES something to look at — see app_doctor.py's module docstring for
// the measurement behind that split). The judgment on a candidate, and the fix
// on either kind, is the per-row fix TASK's, a Claude session running the
// fused-render-app-doctor skill against that one row (`runAppDoctorCheck`,
// `runAppDoctorAll` below).

export type AppCheckState = "pass" | "fail" | "skip";
export type AppCheckSection = "essentials" | "sharing";
export type Severity = "critical" | "warning" | "info";
export type AppCheckKind = "fact" | "candidate";

export interface AppCheckFinding {
  rule: string;
  path: string;
  /** 0 for a finding about the folder rather than a line. */
  line: number;
  /** Already masked server-side when it came off a secret — safe to render. */
  excerpt: string;
}

export interface AppDoctorTask {
  id: string;
  state: string;
  run_id: string | null;
}

export interface AppCheck {
  id: string;
  section: AppCheckSection;
  severity: Severity;
  kind: AppCheckKind;
  label: string;
  state: AppCheckState;
  detail: string;
  findings: AppCheckFinding[];
  /** A fix task on THIS row that has not finished yet, or null. Per-row now —
   *  there is no report-level task any more, since the fix session is one per
   *  row (or, for "Fix all", one covering every failing row at once, still
   *  attached the same way a stored prompt is: by which check id it names). */
  task: AppDoctorTask | null;
  /** `git` row only: commits HEAD is behind/ahead of
   *  `origin/<default_branch>` (`git_upstream.check_repo`'s
   *  `HEAD...origin/<default_branch>` count), or `null` when the remote
   *  hasn't been checked yet (never fetched, still fetching, or every
   *  attempt failed) or there's no remote to compare against. This is a
   *  DIFFERENT quantity from the row's own `state`/`detail`, which fold in
   *  `_pushed_pending`'s path-scoped `@{upstream}..HEAD -- .` unpushed
   *  count against the branch's OWN upstream — on a feature branch the two
   *  numbers routinely disagree. `behind`/`ahead` exist so the UI can
   *  decide whether to show Pull without re-deriving it from prose. */
  behind?: number | null;
  ahead?: number | null;
  /** `git` row only: whether HEAD is on the repo's resolved default branch,
   *  and whether the working tree is clean enough to fast-forward — the
   *  same two preconditions `git_upstream.update_repo`'s preflight enforces
   *  (refusing with `not-default` / `dirty` otherwise). `null` alongside
   *  `behind`/`ahead` whenever those are unknown. Used to gate Pull: a
   *  feature branch or a dirty tree would make `update_repo` refuse every
   *  time, so the row should not dangle a button that always dead-ends. */
  onDefault?: boolean | null;
  clean?: boolean | null;
  /** The repo root this row checked, or `null` when the folder isn't in a
   *  git repository this server can read. Used for "Open in git" — the
   *  in-app git mode opens scoped to this root, not the app subfolder. */
  gitRoot?: string | null;
  /** `git` row only: written by the GitHub contribution engine for a copy it
   *  syncs (app_doctor._contrib_git_row). Its one failure is a decision the
   *  app page is waiting for (an overlap with the author's latest, or a
   *  sign-in), so the row offers "Open app page" — never Fix with Claude,
   *  never Open in git. */
  contrib?: boolean;
}

export interface AppDoctorReport {
  path: string;
  entry: string | null;
  /** No FAILING check, critical or warning. A candidate row still counts at
   *  its own severity — the modal (never this flag) is what tells a
   *  candidate's unreviewed failure apart from a settled one. */
  ok: boolean;
  checks: AppCheck[];
  /** Section and severity ordering, server-defined once — read this rather
   *  than hardcoding a second copy of either order. */
  sections: AppCheckSection[];
  severities: Severity[];
}

/** `fetch: false` is the PASSIVE variant (the header dot): the server skips
 *  the modal-open git force-fetch and answers the `git` row from its
 *  throttled cache, so a dot decorating a page never forces a git fetch on
 *  every app open. */
export function getAppDoctor(
  path: string,
  opts: { fetch?: boolean } = {},
): Promise<AppDoctorReport> {
  const fetchFlag = opts.fetch === false ? "&fetch=0" : "";
  return getJson<AppDoctorReport>(
    `/api/apps/doctor?path=${encodeURIComponent(path)}${fetchFlag}`,
  );
}

export interface AppDoctorFixResult extends NewAppResult {
  check: string;
}

// Create the App Doctor FIX task for ONE row — its prompt invokes the
// fused-render-app-doctor skill, pointed at that row's own section, with that
// row's findings inline. 409 while ANY App Doctor task on this app (any row,
// or "Fix all") is still running, 404 when the folder has no entry page.
export function runAppDoctorCheck(
  path: string,
  check: string,
  model: DefaultModel = "",
  effort: SessionEffort = "",
): Promise<AppDoctorFixResult> {
  return postJson<AppDoctorFixResult>("/api/apps/doctor", { path, check, model, effort });
}

/** "Fix all": one session covering every currently FAILING row, section
 *  order, each with its own findings inline — the footer's one button. Same
 *  409/404 rules as a single-row fix, and the same one-live-task-per-app
 *  lock: this and a single row's fix can never both be running. */
export function runAppDoctorAll(
  path: string,
  model: DefaultModel = "",
  effort: SessionEffort = "",
): Promise<AppDoctorFixResult> {
  return postJson<AppDoctorFixResult>("/api/apps/doctor", {
    path,
    check: "all",
    model,
    effort,
  });
}

// ---- Current apps (the sidebar's desk, fused_render/current_apps.py) --------
//
// A store of its own since 2026-08-26: a new task adds its app, nothing removes
// one automatically, and removing one archives every task under it. Rows arrive
// in ADDED order; `exists` is false for a folder that has gone (the row stays
// until the user removes it).
export interface CurrentAppEntry {
  /** Canonical (forward-slash) absolute app folder. */
  path: string;
  name: string;
  kind: "workspace" | "linked";
  entry: string | null;
  exists: boolean;
  /** The app's optional `icon.svg` (canonical path) and its mtime — the
   *  Projects row glyph and the tab favicon. Null when the file is absent. */
  icon?: string | null;
  icon_mtime?: number | null;
  added_at: number | null;
  /** Epoch (server clock) of the last `openCurrentApp`; 0 for a row a task
   *  put on the desk that has never been opened. */
  opened_at?: number | null;
  /** Epoch of the newest task activity under the app (0 for none) — what the
   *  server lists by; the client draws the array as it arrives. */
  active_at?: number;
  /** A task under the app finished since `opened_at` — the sidebar's green
   *  dot. The server's flag (current_apps.observe), cleared by `openCurrentApp`
   *  and by nothing done to the tasks. */
  unread?: boolean;
  /** This row is a canvas CLONE (`~/Fused/canvas/<env>/<name>`): the sidebar
   *  lists it in its Canvases section, not Projects, and the row opens the
   *  canvas's editor. Null / absent for an app folder. */
  canvas?: { env: string; name: string } | null;
}

export function getCurrentApps(): Promise<{ apps: CurrentAppEntry[] }> {
  return getJson<{ apps: CurrentAppEntry[] }>("/api/current-apps");
}

/** The user opened the app: stamp its row `opened_at` (server clock) and clear
 *  its `unread`. Touches no task. Answers with the whole table as it stands
 *  after the stamp, so the caller can adopt it without a second read. */
export interface OpenCurrentAppResult {
  ok: boolean;
  opened: boolean;
  opened_at: number;
  apps: CurrentAppEntry[];
}

export function openCurrentApp(path: string): Promise<OpenCurrentAppResult> {
  return postJson<OpenCurrentAppResult>("/api/current-apps/open", { path });
}

/** A page was opened in a tab: if it is an app's ENTRY page, the server puts
 *  that app on the desk (when it is not there, born opened) and stamps it
 *  opened, as `openCurrentApp` does (D1595). `app` is the desk folder, or
 *  null with `opened: false` for any other page (nothing changed). */
export interface OpenCurrentAppEntryResult {
  ok: boolean;
  opened: boolean;
  app: string | null;
  added: boolean;
  opened_at: number | null;
}

export function openCurrentAppEntry(file: string): Promise<OpenCurrentAppEntryResult> {
  return postJson<OpenCurrentAppEntryResult>("/api/current-apps/open-entry", { path: file });
}

/** The optional `icon.svg` of the app that owns `fsPath` (the folder itself
 *  or any file inside it — the server's ownership rule), or `icon: null`. */
export interface AppIconResult {
  icon: string | null;
  mtime?: number | null;
}

export function getAppIcon(fsPath: string): Promise<AppIconResult> {
  return getJson<AppIconResult>("/api/apps/icon?path=" + encodeURIComponent(fsPath));
}

/** The URL to draw an app icon from: the raw file (`icon.svg` or `icon.png`),
 *  with its mtime as a cache key so an edited icon shows up without a hard
 *  reload. */
export function appIconUrl(icon: string, mtime?: number | null): string {
  // Full float mtime, not the floored second — a same-second replacement of
  // icon.svg must still change the URL (current-apps-lib.iconUrlFor agrees).
  return rawUrl(icon) + (mtime ? "&v=" + mtime : "");
}

/** Write (or replace) the app folder's `icon.svg` — the Projects row glyph
 *  and the tab favicon. `svg` is a complete standalone document; the sidebar's
 *  icon picker wraps the chosen emoji in one. */
export async function setAppIcon(
  path: string,
  svg: string,
): Promise<{ path: string; replaced: boolean }> {
  const r = await fetch("/api/apps/icon", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fused": "1" },
    body: JSON.stringify({ path, svg }),
  });
  if (!r.ok) throw httpError(await r.json().catch(() => null), r.status);
  return r.json();
}

/** Delete the app folder's `icon.svg` — back to the generic mark. */
export async function removeAppIcon(
  path: string,
): Promise<{ removed: boolean }> {
  const r = await fetch(`/api/apps/icon?path=${encodeURIComponent(path)}`, {
    method: "DELETE",
    headers: { "X-Fused": "1" },
  });
  if (!r.ok) throw httpError(await r.json().catch(() => null), r.status);
  return r.json();
}

/** The user opened a task on `path` (the side peek): if the folder (or an
 *  ancestor) is an app not on the desk yet, the server puts it there
 *  (current_apps.py `ensure` — the door-time check that replaced "the tasks
 *  listing looked once"). `app` is the desk folder, null for a plain project;
 *  `added` when this call put it there; `apps` is the table after, then. */
export interface EnsureCurrentAppResult {
  ok: boolean;
  app: string | null;
  /** This call put the row there — the one case there is a change to announce. */
  added: boolean;
  apps: CurrentAppEntry[] | null;
}

export function ensureCurrentApp(path: string): Promise<EnsureCurrentAppResult> {
  return postJson<EnsureCurrentAppResult>("/api/current-apps/ensure", { path });
}

/** Put an app folder on the desk by hand — the explorer's "Open in project"
 *  button, ahead of the hop to `/apps/<folder>`. `added` is false when the
 *  row was already there; the sidebar then focuses it rather than inserting. */
export function addCurrentApp(
  path: string,
): Promise<{ ok: boolean; added: boolean; path: string }> {
  return postJson<{ ok: boolean; added: boolean; path: string }>(
    "/api/current-apps/add",
    { path },
  );
}

/** Take an app off the desk. SIDE EFFECT, by design: every task whose project
 *  is the folder or inside it is archived (the same gesture as
 *  `archiveTask`, per task — cancelled work, filed session, nothing destroyed). */
export async function removeCurrentApp(
  path: string,
): Promise<{ ok: boolean; removed: boolean; archived: number; cancelled: number }> {
  const r = await fetch(`/api/current-apps?path=${encodeURIComponent(path)}`, {
    method: "DELETE",
    headers: { "X-Fused": "1" },
  });
  if (!r.ok) throw httpError(await r.json().catch(() => null), r.status);
  return r.json();
}

/** Mark every message of every task under the app's folder read — clears the
 *  row's unread dot in one gesture. */
export function readCurrentAppTasks(
  path: string,
): Promise<{ ok: boolean; marked: number; tasks: number }> {
  return postJson<{ ok: boolean; marked: number; tasks: number }>(
    "/api/current-apps/read",
    { path },
  );
}

/** Archive every task under the app's folder — the ✕'s task half without its
 *  desk half: the row stays. */
export function archiveCurrentAppTasks(
  path: string,
): Promise<{ ok: boolean; archived: number; cancelled: number }> {
  return postJson<{ ok: boolean; archived: number; cancelled: number }>(
    "/api/current-apps/archive",
    { path },
  );
}

// Scaffold a new app folder and (optionally) create ONE task on its index.html
// carrying `prompt`, due now — the New task form's own path, so the app's
// Tasks tab lists it and the scheduler spawns the session. 409 = name
// collision, 400 = bad name — both surface via the thrown HttpError's message
// for inline display.
export interface NewAppResult {
  path: string;
  entry_html: string;
  // The scheduled entry carrying the prompt (the shape GET /api/schedule
  // lists); null when no prompt was given or the task could not be stored.
  // Whether the session then started is the entry's own story, read where
  // every task's is — this call does not wait for the spawn.
  task: ScheduledMessage | null;
  // Why the task was not created. The app itself was created either way —
  // surface this so a prompt that went nowhere isn't silent. Null when it was
  // created, or when there was no prompt.
  task_error: string | null;
}

// `model`/`effort` are the hero composer's pickers — short model names
// from the same set as DefaultModel, effort from the claude template's own
// EFFORTS list. "" means "don't pass the flag": the scaffolding session keeps
// whatever a chat opened by hand would detect for this project. Anything else
// is a 400 rather than a silent substitution, so a typo can't quietly buy a
// different model than the one asked for.
export type SessionEffort = "" | "low" | "medium" | "high" | "xhigh" | "max";

export function createApp(
  name: string,
  prompt: string,
  // The chosen agent's model id — Claude's `DefaultModel`, or another
  // agent's own catalog id ("auto", "gpt-5.4"); the server checks it against
  // that agent's row.
  model: string = "",
  effort: SessionEffort = "",
  // Paths from uploadTaskShot — the composer's pasted/dropped attachments.
  images: string[] = [],
  // Which agent runs the scaffolding task: "claude" | "copilot" | "codex" | "gemini" | "opencode" | "cursor" | "" for the
  // catalog's default (docs/COPILOT_BACKEND.md D17).
  backend: string = "",
): Promise<NewAppResult> {
  return postJson<NewAppResult>("/api/apps/new", { name, prompt, model, effort, images, backend });
}

// -- Claude sessions (GET /api/claude-sessions) -------------------------------
// Project folders that hold Claude Code session transcripts, for the
// Explorer homepage's "Claude sessions" tab — one entry per folder, newest
// session first. `path` is the real project directory (read server-side from
// each transcript's own `cwd`, not decoded from ~/.claude/projects'
// filename), so it's ready to pass straight to navigate(path, {isDir:true}).
export interface ClaudeSessionFolder {
  path: string;
  lastActive: string;
}

export function getClaudeSessionFolders(): Promise<{ folders: ClaudeSessionFolder[] }> {
  return getJson<{ folders: ClaudeSessionFolder[] }>("/api/claude-sessions");
}

// Home only renders one row. The server orders transcript candidates by mtime
// and stops opening JSONL files after this many unique existing folders land.
export function getHomeClaudeSessionFolders(
  limit: number,
): Promise<{ folders: ClaudeSessionFolder[] }> {
  return getJson<{ folders: ClaudeSessionFolder[] }>(
    `/api/claude-sessions/home?limit=${encodeURIComponent(String(limit))}`,
  );
}

// -- One transcript's liveness (GET /api/claude-sessions/liveness) ------------
// `(mtime, size, running)` for ONE transcript file — the cheapest possible "has
// this conversation moved, and is it moving right now?" (D415, and
// claude_sessions.py's own docstring for why the PATH is the parameter).
//
// The native chat's standing live watch is the only caller: a turn driven from
// OUTSIDE this app (an interactive `claude` in a terminal, a `claude --resume`)
// creates no run dir, so `live_run` is blind to it by construction and the pair
// below is the only reason the chat has to re-render. `running` is the
// transcript's LAST MESSAGE, not the 45 s activity window the Inbox badge uses.
//
// A transcript that is not there yet answers `exists: false` rather than 404 —
// a chat can be open on a session whose first turn is still being written.
export interface ClaudeSessionLiveness {
  exists: boolean;
  mtime: number;
  size: number;
  running: boolean;
  /** Revision of the session's ended-call lines; absent = 0. */
  calls?: number;
}

export function getClaudeSessionLiveness(
  path: string,
): Promise<ClaudeSessionLiveness> {
  return getJson<ClaudeSessionLiveness>(
    `/api/claude-sessions/liveness?path=${encodeURIComponent(path)}`,
  );
}

// -- Claude sessions, one row each (GET /api/claude-sessions/summaries) --------
// Every Claude Code session on this machine, for the Schedule page's task views
// (shell/ScheduleTaskViews.tsx). A scheduled task and a chat are the same kind
// of thing — work Claude did in a folder — so the tree and the board show both,
// and this is the chat half.
//
// `status` is the session collapsed into the board's own vocabulary
// (in_progress / done / archived), decided server-side so the client never
// re-derives it. `running` is a separate fact and cannot be folded into it: a
// session is `in_progress` whether or not a turn is in flight right now, and it
// is the in-flight one the live pulse draws.
export interface ClaudeSessionSummary {
  session_id: string;
  name: string;
  cwd: string;
  started_at: string;
  last_active: string;
  running: boolean;
  status: "in_progress" | "done" | "archived";
}

export function getClaudeSessionSummaries(): Promise<{ sessions: ClaudeSessionSummary[] }> {
  return getJson<{ sessions: ClaudeSessionSummary[] }>("/api/claude-sessions/summaries");
}

// The Board's drag: a chat card moved between In Progress / Done / Archive
// writes the SAME triage.json the sessions Inbox owns (the server merges, so
// the record's note/tags/read survive). Tasks never go through this — their
// column moves are the scheduler's own cancel/restore calls.
export function setSessionTriage(
  sessionId: string,
  status: "in_progress" | "done" | "archived",
): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/claude-sessions/triage", {
    session_id: sessionId,
    status,
  });
}

// -- Tasks (GET /api/tasks) ---------------------------------------------------
// One row per TASK, where a task IS a Claude session: same thing, one name. A
// task owns a THREAD, and the thread's MESSAGES are every prompt sent into it —
// typed in a chat, typed in the template's chat, or fired by the scheduler. The
// three sources differ only in how the message arrived; the thread does not
// care.
//
// `key` is the join everything else uses. A task that has run has a session id
// and uses it; a task that is only a future schedule entry has no session yet
// (Claude Code mints the id on the first turn) and uses `pending:<entry-id>`
// until it runs. The server rekeys it in place at that point, so `task_id`
// survives the transition — which is the whole reason ids are allocated at
// creation rather than derived from the session.
export interface TaskMessage {
  message_id: string; // MSG-001, per task, oldest first
  kind: "scheduled" | "chat";
  body: string;
  // TWO times, because a scheduled message has two and they are not the same
  // fact. Both are epoch seconds.
  //
  //   at     — what it was SCHEDULED FOR. The time the user picked, and the
  //            only thing the calendar places a chip by. It never moves.
  //   ran_at — when it ACTUALLY RAN: the transcript's own timestamp for the
  //            prompt, falling back to when the scheduler claimed it. 0 for a
  //            message that has not run (pending, cancelled, missed).
  //
  // They differ whenever the app was not open at the due minute. Catch-up is
  // unbounded, so a message scheduled for Thursday and caught up on Saturday is
  // ordinary, not exotic — `at` is Thursday and `ran_at` is Saturday. Placing
  // it by `ran_at` was the original bug: the chip left the day that was asked
  // for and appeared on the day the app happened to reopen.
  //
  // For a chat message the two are equal: a typed message was scheduled for the
  // moment it was typed.
  at: number;
  ran_at: number;
  state:
    | "pending"
    | "sending"
    | "sent"
    | "error"
    | "missed"
    | "cancelled"
    | "skipped";
  unread: boolean;
  entry_id: string; // schedule entry; "" for a chat message
  template_id: string; // the recurring message this is an occurrence of
  // How the turn behind this message went, written once when it ends. "" is a
  // turn STILL RUNNING — for a scheduled message that is the store's own answer
  // (`sent` with no verdict, the same rule /api/schedule/queue calls `live`),
  // for a chat message it is the transcript's liveness. `idle` is only ever a
  // chat turn whose transcript has gone quiet. `cancelled` is a run the user
  // stopped from the queue card: an ended turn, labelled "Stopped" rather than
  // "Ran" so this page and that card describe one outcome with one word.
  turn: "done" | "idle" | "unknown" | "cancelled" | "";
  anchor: string; // transcript record uuid, for scroll-to; "" if unknown
  // "Run this now", not "run this at a time I picked": set by the New task form
  // when the card was opened from the List or the Board and nobody touched the
  // when-row. It is what keeps the calendar a PLAN — see schedule-lib.taskChips,
  // which skips these — and it says nothing about when the message ran. Absent on
  // a chat message and on anything an older server sent.
  immediate?: boolean;
}

/** `Task.background_jobs` — the jobs a live session host is still holding
 *  for a chat whose reply is over. `title` is the CLI's own description ("" when
 *  it sent none). `agent` is true for a background subagent, false for a Bash,
 *  a Monitor or any other job (absent from an older server: not a subagent). */
export interface TaskBackgroundJobs {
  count: number;
  run_id: string;
  jobs: Array<{ id: string; title: string; agent?: boolean }>;
}

export interface Task {
  key: string;
  task_id: string; // TASK-003 — numbered per project, allocated once, never reused
  // THE TASK'S FACE (task icons, 2026-11-10): which of the 299
  // glyphs in shell/task-icons.ts this task wears — arithmetic on its number
  // server-side (tasks_store.icon_slot); a pick (`setTaskIcon`) stamps
  // another. THE ICON IS NOT THE STAR'S (2026-11-16): a row carries one when
  // it was picked by hand, or while starred unless it was removed
  // (tasks_store.worn_icons); null draws the ring. Absent from an older
  // server.
  icon_slot?: number | null;
  // …and whether the user gave it that face BY HAND (`icon: "on"` on its
  // number record): a picked face shows with the favourites switch off and
  // stays on an unstarred task; one that came with the star does neither.
  icon_picked?: boolean;
  // FAVOURITE (owner, 2026-11-03): the star on the rail card. Server-side,
  // global (`tasks_store.FAVOURITES_FILE`), so every rail and every pane on
  // every page lists the same starred tasks. `starred_open` is the server's
  // record of an open card (at most one) — kept for older clients; since
  // 2026-11-04 the open favourite is PER WINDOW (platform/lib/last-chat
  // `useFavOpen`) and no card follows this field. Both absent on an older
  // server.
  starred?: boolean;
  starred_open?: boolean;
  /** When it was starred (epoch seconds; `tasks_store.favourite_at`): the
   *  rail's favourites stand newest star first (2026-11-05). Null / absent
   *  unstarred, or from a server that predates it. */
  starred_at?: number | null;
  project: string; // the FOLDER: a task on ~/x/foo.py belongs to project ~/x
  target: string; // what the task actually points at (may be that file)
  // The app page a FOLDER target opens as, "" when the folder is not an app:
  // its entry page by the `<meta name="fused-app">` rule (app_listing.app_entry),
  // else a plain `index.html` when one is there. A task's door lands on this
  // rather than the folder listing (Akshil, 2026-10-06: "any folder we open from
  // the tasks page should open app by default"). Optional: pulse rows and older
  // fixtures do not carry it, and a missing value reads as "not an app".
  entry?: string;
  /** The canvas this task is on — a clone under `~/Fused/canvas/<env>/
   *  <name>` (`file` "" = the canvas chat) or one of its top-level node
   *  files — stamped by the server (routers/tasks.py `_task_canvas`), null
   *  for every other row. The door lands on the canvas page, node selected,
   *  chat on the task's session, instead of the clone in the explorer.
   *  Optional: pulse rows and older fixtures do not carry it. */
  canvas?: { env: string; name: string; file: string } | null;
  session_id: string; // "" until the first run
  // How the transcript's own session ENTERED — "cli" for an interactive
  // terminal (`claude` typed by hand), "sdk-cli" for a headless/programmatic
  // spawn (what templates/claude/agent.py produces). Read off the
  // transcript's first `type: "user"` record (tasks_store.head); `null` for
  // a task with no transcript yet or one predating the field (the server
  // always sends the key, via `task.get("entrypoint")`, but that read is
  // `None`), and `undefined` for a server that predates the field entirely.
  // NEVER defaulted to a value — task-status-notify.ts's terminal-session
  // gate has to be able to tell "no signal" from an explicit "cli" and fails
  // open on either falsy case. This is a PROXY for "started outside our own
  // template", not proof: an unrelated SDK-driven session also reports
  // "sdk-cli", which is exactly why the notify-terminal-sessions preference
  // exists rather than trying to make this exact.
  entrypoint?: "cli" | "sdk-cli" | null;
  /** The folder this conversation lives in (`project`, else `target`) is gone
   *  from the disk — answered by the build, which stats every target anyway,
   *  so no window has to stat it again (2026-10-09). */
  folder_missing?: boolean;
  /** The GitHub `owner/repo` the folder's `origin` points at, "" when it is
   *  not a GitHub checkout — stamped by the server (routers/tasks.py
   *  `_repo_slug`) for the PR view's repository groups and their links.
   *  Optional: older servers and pulse rows do not carry it. */
  repo?: string;
  /** A short digest of the row's content, stamped by the server. The 20 s
   *  floor read keeps the row object it already holds when the digest reads
   *  the same (tasksPulse.reuseUnchangedRows). */
  row_hash?: string;
  title: string;
  // Which source won: the user's own title, Claude Code's own `ai-title`
  // record, the first line of the session's own first prompt (`message`), or —
  // with no readable transcript to take that from — the first line of a message
  // merely SCHEDULED at the session (`entry`). The last two are named apart
  // because only `entry` can be the message a form is composing right now; see
  // sessionTitleOf and tasks.py `_title`.
  // …plus `"draft"` on a draft row, whose name is the form's own Title field
  // (or the first line of its description, or "Untitled draft") — there is no
  // session or entry behind it to take one from — and `"renamed"` when the reader
  // renamed the task from the peek header.
  title_source: "user" | "ai" | "message" | "entry" | "draft" | "renamed" | "command";
  description: string;
  /**
   * WHICH CLAUDE THIS TASK'S RUNS USE and how hard it thinks — `""` on both for
   * the overwhelming majority, which chose neither (`tasks.py::_row_settings`).
   *
   * THE CONVERSATION'S OWN RECORD where it has one — what the app wrote down at
   * the last spawn, the last send or the reader's last pill pick — and the task
   * entry's stored setting behind it, for the window before the first run.
   *
   * NOTHING DRAWS THEM, and that is still the design ("the card asks, the list
   * stays quiet" — shell/NewJobModal). They are here for the side peek, whose
   * composer is a REAL chat: handed no opinion, it detects the model last used
   * in that folder (`agent._defaults`) and showed the reader settings they had
   * never chosen. The peek seeds these instead, and the composer's own ranking
   * (`record > param > detected > pref > constant`) retires the seed as soon as
   * the chat has a record of its own.
   *
   * `""` is a real answer — "this task has no opinion" — and is what leaves
   * detection speaking for every conversation that is not a task.
   */
  model: string;
  effort: string;
  /** WHICH AGENT RUNS THIS TASK — "claude" | "copilot" | "codex" | "gemini" | "opencode" | "cursor"
   *  (docs/COPILOT_BACKEND.md D2), chosen at the first turn and immutable. Optional: an older server
   *  sends nothing, and nothing reads as Claude everywhere a mark is drawn. */
  backend?: string;
  // Decided by the SERVER, once, for every view — List, Board and Calendar all
  // read this rather than each deriving a column from the newest message.
  //
  // `blocked` is a status of its own and not a kind of `done`: a run that
  // started and broke is news, and filing it under done meant a view had to
  // remember to read the boolean below to say so — which is how a failed task
  // could simply not be shown. It was called `failed` until 2026-09-03; the
  // wider word is what lets ONE lane hold both ways a task stops moving (see
  // schedule-lib.BOARD_COLUMNS), and `blocked_reason` says which.
  //
  // `needs_attention` sits ABOVE `in_progress`: the run is in flight and is
  // waiting on a permission or question card nobody has answered, which is the
  // one kind of in-flight that never ends on its own.
  //
  // A SKIPPED occurrence is `archived`, not `blocked`. It was filed away and
  // never attempted (the coalescer dropped it, or the user cancelled it), which
  // is a different thing from a run that tried and broke; only something that
  // actually ran can fail.
  //
  // `queued` is the project queue's word (prefs `queue.enabled`): this task has
  // work due and the FOLDER it edits is busy with somebody else's run, so the
  // scheduler is holding it. It sits between `upcoming` and `in_progress`
  // because that is where it sits in time — the work is asked for and not yet
  // started — and it is never sent at all while the flag is off.
  status: "upcoming" | "queued" | "in_progress" | "needs_attention" | "blocked"
    | "done" | "archived";
  /**
   * WHICH KIND OF ROW THIS IS — and the one field that says a row is not a task
   * at all.
   *
   * Absent (or "task") on every ordinary row. `"draft"` is an unfinished New
   * task form the server is holding (fused_render/drafts.py), emitted as a row
   * so the List and the Board can offer it back: no number, no session, no run,
   * and no verb — run, archive, erase, drag — applies to it.
   *
   * A draft's `status` is `"upcoming"`, deliberately, so every existing lane
   * switch on this page keeps working on it; `kind` is what tells the two apart
   * where it matters (tasks-lib.isDraftTask, which taskColumn asks). It draws
   * inside the Upcoming lane rather than in a lane of its own — an unfinished
   * thing is the most upcoming thing, and six columns is already the width
   * budget (design.md, Decisions, Akshil 2026-09-11).
   */
  kind?: "task" | "draft";
  /** The same fact the server spells a second way on a draft row. Read `kind`;
   *  this is here so the shape is describable, not so it is asked twice. */
  state?: "draft";
  /**
   * WHICH KIND OF DRAFT (design.md, Round 2: "New-chat drafts are rows").
   *
   * Only on a `kind: "draft"` row, and only two answers. `"task"` is the
   * unfinished New task form — it carries `draft_id` and `form`, and its row
   * re-opens that card. `"chat"` is a conversation NOBODY HAS SENT YET: a
   * composer holding words in a folder whose chat has no session, keyed
   * `new:<file>` — it carries `file` and `draft`, no form, and its row opens
   * that folder's chat with the composer already prefilled.
   *
   * The two are one mark to the reader (both wear the Draft chip, both sort to
   * the top of the List) and two entirely different presses, which is the whole
   * reason the server spells the difference out rather than leaving it to be
   * inferred from which of `draft_id` / `file` happens to be set.
   *
   * Absent on a server that predates the second kind, where every draft row is
   * a task draft — tasks-lib reads it that way round deliberately.
   */
  draft_kind?: "task" | "chat";
  /**
   * The chat's own `file` — the path its Claude pane is mounted on, and the
   * `<file>` half of a `new:<file>` draft key (platform/lib/drafts.chatDraftKey
   * carries the rule that keeps the four spellings of it in step).
   *
   * Only on a `draft_kind: "chat"` row. It is what the row's press turns into a
   * URL, and it is deliberately NOT the same field as `target`: `target` is
   * where a TASK's work happens, which a draft chat does not have yet.
   */
  file?: string;
  // The client-minted uuid a task draft lives under (`PUT /api/drafts/task/…`).
  // Present only on a `kind: "draft"` row; it is what the New task form reopens
  // on, and what `POST /api/schedule` is handed so the server can delete the
  // draft as the task is created.
  draft_id?: string;
  // The saved form itself, verbatim — what the modal re-opens on. Only on a
  // draft row. Typed loosely on purpose: the authority on this shape is the
  // form (shell/NewJobModal), and a second copy of its field list here would go
  // stale the first time the card grows a control.
  form?: Record<string, unknown>;
  // THE CHAT DRAFT JOINED ONTO A SESSION ROW (design.md, "List / Board / Cards
  // rows"): unsent words sitting in this task's composer, so the row can wear a
  // `Draft` chip and say what they start with. Joined server-side by
  // `session_id`, the same place the unread numbers are joined; null — or
  // absent, on a server that predates drafts — means there is nothing unsent.
  // …and `kind` says WHERE those words are, because the two answers are two
  // different presses (Bugbot, PR #1126). `"chat"` is this conversation's own
  // composer — the press opens the chat and there they are. `"form"` is a New
  // task card bound to this session (`bound_draft` names it), of which the chat
  // holds nothing, so that press has to reopen the card instead. Absent on a
  // server that predates the field; read as `"chat"`, which is what every draft
  // joined onto a session row was before a form could be bound to one.
  draft?: { preview: string; updated_at: number; kind?: "chat" | "form" } | null;
  /**
   * THE NEWEST MESSAGE THE USER SENT in this conversation — one line of it —
   * or null for a task the user has not said anything in yet.
   *
   * The newest PROMPT the user sent — Claude's replies are never candidates,
   * so `role` is always "user" on a current server; the union stays for a
   * server that predates that rule. The peek header's hint reads it; until
   * 2026-09-20 an experiment could title a card by it.
   *
   * Optional: a server that predates the field sends nothing, which reads the
   * same as "nothing said yet" — the card falls back to the task's title, the
   * behaviour it has always had.
   */
  last_message?: { role: "user" | "assistant"; text: string; at: number } | null;
  /** First line of Claude's newest reply in this conversation, "" when none.
   *  The List row prints it after the title. */
  last_reply?: string;
  /** Every GitHub PR this session touched, oldest first (the server collects
   *  them from the transcript). `prRefsOf` merges it with what the words name. */
  prs?: { repo: string; number: number; url: string }[];
  /** The branches the task's work sits on — its worktrees' checked-out
   *  branches, then its PRs' heads as far as the server has heard them
   *  (`routers/tasks._row_branches`). Absent from an older server. */
  branches?: string[];
  /** A CHAT STARTED ON A WEB TAB (D1742, SPEC BT-16; routers/tasks `_web_of`):
   *  its browser profile and its origin site, the last page its tab was on
   *  and the sites it visited. Null / absent for every other task and while
   *  the Browser tabs switch is off. */
  web?: TaskWeb | null;
  /** "summary" when prefs `task_summary_titles.enabled` is on: the row is
   *  titled by `title` alone. ABSENT otherwise. */
  title_mode?: "summary";
  /**
   * THE UNSENT NEW TASK FORM BOUND TO THIS CONVERSATION — its draft id, or ""
   * (or absent, on an older server) when there is none.
   *
   * A task draft made out of a chat is a message INTO that chat, so it gets no
   * row and no number of its own: this row is the one the reader knows, and it
   * simply wears the `Draft` chip, whose preview arrives in `draft` above when
   * the conversation's own composer is empty (routers/tasks.py `_bound_chips`).
   *
   * Nothing draws it. It is what the composer's Schedule hop looks up so a
   * second press reopens the SAME form instead of minting another
   * (shell/Scheduled `boundDraftSeed`).
   */
  bound_draft?: string;
  // Did the newest message's run break? `status` is the authority on which
  // column a task belongs in; this is the raw fact underneath it, and the two
  // disagree in exactly one direction — a task triaged to `done`, or one whose
  // session is live again, reads a different status while this stays true.
  // Anything asking "which column" should read `status`.
  failed: boolean;
  // WHY it is not moving, for the two statuses that need a reason. "permission"
  // and "question" belong to `needs_attention` (a card is waiting), "failed" and
  // "usage_limit" to `blocked`, and "" to every other task — which is most of
  // them. It is what decides the row's button: Retry on a run that broke, Open on
  // one somebody is being waited on. Absent on an older server; read as "".
  //
  // "usage_limit" is the plan's window, not a failure: the session stopped
  // because the usage limit was reached and it starts again by itself at
  // `resumes_at`. It draws in the Blocked lane with the same red ring — nothing
  // is moving, and nothing will move by itself — and says which kind it is in its
  // caption (platform/lib/usage-limit).
  blocked_reason?: "permission" | "question" | "failed" | "usage_limit" | "";
  // WHEN A USAGE-LIMITED SESSION COMES BACK, epoch seconds — the CLI's own
  // `rate_limit_event.resetsAt`, as the scheduler recorded it. 0 or absent
  // whenever the server could not say (and on every row that is not limited),
  // and then the caption stops after "Usage limit".
  resumes_at?: number;
  // The server's background job will retry this blocked task by itself when
  // usage is back or the account changes (D1717, `tasks.auto_retry_road`):
  // the banner and the caption say so. Absent (an older server) is false.
  auto_retry?: boolean;
  // The one line under a needs-attention row's title: which tool, and what it
  // wants to do ("Bash · rm -rf build"). Null — or absent, on an older server —
  // whenever nothing is waiting.
  attention?: { tool: string; summary: string } | null;
  live: boolean;
  // A live session host is still holding BACKGROUND WORK for this chat — a
  // `run_in_background` Bash, a background Agent, a Monitor
  // (routers/tasks.py `_hosted_runs`). A badge, never a status: the reply may
  // be over and that work may never end (a dev server), so the STATUS stays
  // `done`; the UI draws the row In Progress with a blue ring (tasks-lib
  // `liveJobRow` / `boardLane`). `run_id` + `jobs[].id` are what the agent's
  // `task_stop` action takes. null when nothing is held; absent on an older
  // server.
  background_jobs?: TaskBackgroundJobs | null;
  unread: number;
  // WHEN THIS TASK BEGAN, epoch seconds — the EARLIEST clock the server has for
  // it: the scheduled entry's `created`, else the transcript's first record
  // (routers/tasks.py `_place`, which says why it is the earliest and not
  // whichever one exists). The one time on this row that never moves, which is
  // why the Cards wall orders by it (tasks-lib.cardsForTasks) instead of by
  // `last_active`, a number that climbs every time a run says anything. 0 when
  // the task has neither a transcript nor an entry yet; absent on an older
  // server, which reads the same way.
  started?: number;
  last_active: number;
  // WHEN SOMETHING LAST ACTUALLY HAPPENED — a run finishing, a transcript
  // growing — and 0 when nothing has. Unlike `last_active` it never carries a
  // scheduled due time or a creation stamp (tasks.py `_row`). The desk's
  // unread flag is judged against it server-side, and the sidebar refetches the
  // projects table when it moves. Absent on an older server.
  happened_at?: number;
  message_count: number;
  // WHEN THIS NEXT RUNS, and WHICH schedule entry that run is: `min(at)` over
  // every PENDING entry the task has, epoch seconds, decided by the server
  // (tasks.py `_next_run`) over the whole set rather than over the three
  // messages below. 0 / "" when nothing is pending.
  //
  // They exist because the three-message window cannot answer the question. The
  // Board orders Upcoming by soonest-next-run, and `messages` is the three
  // newest by `at` — so an OVERDUE pending (ordinary here: past scheduling is
  // allowed and catch-up is unbounded) can be pushed out of it by two runs plus
  // next month's occurrence, leaving the lane to sort by a LATER time and bury
  // the work that should go first.
  //
  // `next_run_entry` is what makes the BUTTON agree with that order: run-now
  // sends an entry id, so a card promoted on a run the row could not name would
  // fire a different message than the one its place in the lane promised. The
  // two widen together or not at all.
  //
  // OPTIONAL because an older server does not send them. tasks-lib.nextRunAt and
  // tasks-lib.runNowTarget both fall back to reading the window, which is the
  // same (bounded) answer they gave before these existed.
  next_run?: number;
  next_run_entry?: string;
  // Whether that run is an occurrence of a repeating template (tasks.py
  // `_next_run`, 2026-09-11) — the next-run chip's repeat glyph. Absent on an
  // older server; tasks-lib.nextRunRepeats then reads the window.
  next_run_repeats?: boolean;
  // ---- the project queue (prefs `queue.enabled`) ----------------------------
  // ALL FOUR OPTIONAL, and every reader treats a missing one as "not queued":
  // an older server sends none of them, and the flag being off means a server
  // that HAS them still never sets them. So there is no "unknown" state to
  // render — `queued` is the status, and these only say where in the line.
  //
  // The FOLDER this task's work happens in — `current_apps.app_dir_for`, else
  // the nearest ancestor holding a `.git`, else the canonical cwd
  // (project_queue.queue_key). Two tasks on two files in one repo share it; a
  // worktree does not share its main repo's. Never `$HOME`, never `/`.
  queue_key?: string;
  // 1-based place in that folder's line, held answers and priority first. 0 (or
  // absent) when the task is not queued at all — so a reader may print it only
  // after `status === "queued"`.
  queue_position?: number;
  // WHO IS IN FRONT: the holder's `task_id` ("TASK-041"), or "" when the folder
  // is held by something this row cannot name (a scheduler entry already
  // claimed, a run whose task row is gone). The empty case is a real answer and
  // the views say "behind a run in this folder" for it rather than a blank.
  queue_ahead?: string;
  // …and that holder's title, for the POINTER only. Never the ink since
  // 2026-09-12: an id is what a reader can go and find, and a quoted title
  // inside the caption was a second sentence nested in the first one.
  queue_ahead_title?: string;
  // WHERE THAT ID GOES. "behind TASK-038" is only worth printing if TASK-038 is
  // somewhere the reader can open, so the server names the holder's Claude
  // session and its folder beside its id and every surface draws the id as a
  // link (platform/lib/queue.queueAheadHref). Absent on an older server, and the
  // id is then plain text rather than a link to nothing.
  queue_ahead_session?: string;
  queue_ahead_target?: string;
  // …and the holder's own task KEY, which is a door of its own when the session
  // is not one yet: a holder still starting is keyed `pending:<entry id>`, and
  // that entry opens as a chat (platform/lib/queue.QUEUED_PARAM). Absent on an
  // older server, and the id is then plain text for that window.
  queue_ahead_key?: string;
  // ── what this task's SCHEDULER ENTRY is, when it has one ──────────────────
  //
  // A task with no transcript is nothing but a line in a folder's queue, keyed
  // `pending:<entry id>`. These two name that entry outright rather than leaving
  // every reader to take the key apart, and — more importantly — say WHERE IT
  // CAME FROM.
  //
  // The origin is the half that matters: `"chat"` is stamped by
  // `POST /api/tasks/queue/admit` and by nothing else, so it means "somebody
  // typed this into a chat composer". Its ABSENCE is a calendar message, a New
  // task form, a repeat's occurrence — work that is not a conversation, and must
  // not be listed as one (`sched/waiting-chats`: every future scheduled job
  // would otherwise appear in Recent chats).
  //
  // `entry_origin` is "" on a task that has run. `entry_id` survives the run
  // when a scheduled or page-created message opened the session (it is the
  // same id the task's `pending:<entry>` key carried, so `fused.tasks`'s
  // handle can follow the rekey); "" for chat-born sessions and older servers.
  entry_id?: string;
  entry_origin?: string;
  // Skipped: this task's pending work jumped to the head of its folder's line
  // (`POST /api/tasks/queue/skip`, or a held answer, which is always priority).
  // It still never interrupts the run in flight.
  queue_priority?: boolean;
  // The three most recent, newest first. The rest need the endpoint below —
  // this list is built by a tail parse because it runs for every row, and a
  // full transcript parse per task would not survive a few hundred of them.
  messages: TaskMessage[];
  // CLIENT-ONLY, never sent by the server: this row was built from the
  // /api/tasks/pulse fields (shell/tasks-lib.provisionalTasks) while the full
  // listing is still in flight, so the fields pulse does not carry hold
  // neutral defaults rather than facts. The views that would otherwise print
  // one of those defaults as a number read this and draw a placeholder.
  provisional?: true;
}

// The global sidebar needs task state, not the Tasks page's paths, descriptions
// and message previews — which is where a task listing's weight actually is.
// Keep this structural subset compatible with Task so the Tasks page can still
// publish its full rows into the shared pulse store while every other route
// polls the compact endpoint.
// `project` is here for the sidebar's Current apps section (D487), which groups
// live tasks by the workspace app they belong to off this same poll; `task_id`,
// `title`, `target` and `session_id` for the Notifications section's
// needs-attention rows (2026-09-03), which have to NAME the task and then open
// its conversation (tasks-lib `attentionRows`/`taskHref`) — see
// routers/tasks.py `_PULSE_FIELDS` for why four short strings beat the second
// /api/tasks poll the alternative would have cost.
// `entrypoint` (2026-09-18) is here for useTaskStatusNotify.ts's
// finished-task notice, which has to gate on "cli" vs everything else
// without a second poll — see `Task.entrypoint`'s own doc comment.
export type TaskPulseTask = Pick<
  Task,
  | "key"
  | "status"
  | "unread"
  | "last_active"
  | "happened_at"
  | "project"
  | "task_id"
  | "icon_slot"
  | "icon_picked"
  | "title"
  | "target"
  | "session_id"
  | "next_run"
  | "next_run_entry"
  | "next_run_repeats"
  | "entrypoint"
  | "backend"
  | "canvas"
  | "background_jobs"
  // What the notice titles a task by (tasks-lib `taskNoticeTitle`: the server
  // `title`, the newest message only when it is empty) — optional, absent on an
  // older server.
  | "last_message"
  | "starred"
  | "starred_open"
  | "starred_at"
> &
  // Optional: a pulse row from a server that predates it carries none.
  // `web` (D1742): a web chat's profile and site ride the pulse too.
  Partial<Pick<Task, "title_source" | "web">>;

/** The model / thinking a NEW task opens on: the global Claude preference
 *  (`~/.claude/settings.json` `model` / `effortLevel`, the pair the Claude
 *  settings page writes). "" for a field the file leaves unset. */
export function getTaskDefaults(): Promise<{ model: string; effort: string }> {
  return getJson<{ model: string; effort: string }>("/api/claude-sessions/defaults");
}

/** The whole machine's listing — megabytes. Only the listing feed reads it
 *  (`shell/tasksPulse`); a surface that wants the rows once asks the feed
 *  (`readListingOnce`) rather than downloading its own copy (D1611). */
export function getTasks(): Promise<{ tasks: Task[]; generation?: number }> {
  return getJson<{ tasks: Task[]; generation?: number }>("/api/tasks");
}

/** What `/api/tasks/search` answers: the tasks whose CONVERSATION holds the
 *  words (the server's transcript index, `fused_render/tasks_search.py`), one
 *  `snippet` each — a single line around the newest match. `building` is true
 *  until the index's first pass in this server ends (either way); `indexed` / `total` are
 *  that pass's progress in transcripts. */
export interface TaskSearchResult {
  /** The tokens the server looked up (folded words, or a quoted phrase; three
   *  characters or more). Absent from an older server. */
  tokens?: string[];
  /** One per task whose conversation holds any token: `tokens` indexes into
   *  the list above (which ones it holds), `count` how many of its messages
   *  hold any, `snippet` a line from the newest message holding the most. */
  hits: {
    key: string;
    snippet: string;
    count?: number;
    tokens?: number[];
    /** Who said the snippet's message ("user" / "assistant"), when (epoch
     *  seconds), and the turn its chat lands on (`msg=`). Absent from an
     *  older server. */
    role?: string;
    at?: number;
    anchor?: string;
  }[];
  building: boolean;
  /** A failed index pass or query: `building` is then false, and the page
   *  stops asking. Absent from a server that predates it. */
  error?: boolean;
  /** A pass is running (an incremental one after the first, too): these hits
   *  may miss what it adds, so the page asks again. Absent from an older
   *  server. */
  refreshing?: boolean;
  indexed: number;
  total: number;
}

/** Search every task's transcript for the tokens of `q` (words, `"phrases"`).
 *  Tokens under three characters are not looked up (the index is trigram). */
export function searchTaskTranscripts(
  q: string,
  signal?: AbortSignal,
  limit = 2000,
  /** False for a re-ask while a pass catches up: it reads, and never starts
   *  another pass or key-map refresh of its own. */
  refresh = true,
): Promise<TaskSearchResult> {
  return getJson<TaskSearchResult>(
    `/api/tasks/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}${refresh ? "" : "&refresh=0"}`,
    { signal },
  );
}

/** One task's messages that hold the search's tokens (`GET
 *  /api/tasks/{key}/search`): most tokens first, then newest. */
export interface TaskSearchMessages {
  messages: { role: string; at: number; snippet: string; anchor: string; tokens: number[] }[];
  total: number;
  building?: boolean;
  /** A pass (or the server's key map) is catching up: the list may grow. */
  refreshing?: boolean;
  error?: boolean;
}

/** The search accordion's fetch: one task's matching messages. */
export function searchTaskMessages(
  key: string,
  q: string,
  signal?: AbortSignal,
  limit = 200,
  /** As `searchTaskTranscripts`' `refresh`. */
  refresh = true,
): Promise<TaskSearchMessages> {
  return getJson<TaskSearchMessages>(
    `/api/tasks/${encodeURIComponent(key)}/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}${refresh ? "" : "&refresh=0"}`,
    { signal },
  );
}

/** What `/api/tasks/changes` answers: the rows that moved since a generation,
 *  the keys that moved and are no longer listed, or `full` when the server no
 *  longer remembers that far back and the page should reload the listing. */
export interface TaskChanges {
  generation: number;
  rows?: Task[];
  gone?: string[];
  full?: boolean;
}

/** Long-poll for task changes since `since`. Resolves the moment the server's
 *  watcher sees a session start, resume, take a prompt or grow — or after
 *  `wait` seconds with `rows: []`. */
export function getTaskChanges(
  since: number,
  wait = 25,
  signal?: AbortSignal,
): Promise<TaskChanges> {
  return getJson<TaskChanges>(
    `/api/tasks/changes?since=${encodeURIComponent(since)}&wait=${encodeURIComponent(wait)}`,
    { signal },
  );
}

/** The sidebar's "done & unread" dismissals: task key → the `last_active` of
 *  the done row the user has already seen (shell/tasks-lib `TasksSeen`).
 *  Server-side in tasks `read.json` since D1386; rides along with the pulse so
 *  the dot and its dismissal arrive in ONE answer. Absent from a server that
 *  predates it. */
export type TasksSeenMap = Record<string, number>;

export function getTasksPulse(): Promise<{ tasks: TaskPulseTask[]; seen?: TasksSeenMap }> {
  return getJson<{ tasks: TaskPulseTask[]; seen?: TasksSeenMap }>("/api/tasks/pulse");
}

/** Replace the seen map (the sidebar computes the whole next map on a /tasks
 *  visit — `seenAfterVisit` — so this is a PUT-shaped POST, not a merge). */
export function putTasksSeen(seen: TasksSeenMap): Promise<{ ok: boolean; seen: TasksSeenMap }> {
  return postJson<{ ok: boolean; seen: TasksSeenMap }>("/api/tasks/seen", { seen });
}

// ---- the project queue (prefs `queue.enabled`) --------------------------------
// Three verbs, and they exist because the client cannot derive any of them: who
// holds a folder is a fact about live processes (project_queue.holders()), and
// asking the client to guess it would be the merge the Tasks page already gave
// up (see the head of ScheduleTaskViews).
//
// ADMISSION IS ASKED BEFORE THE SEND, NOT AFTER. A chat send that spawned first
// and queued second would be two runs in one folder for as long as the round
// trip takes, which is the one thing this feature exists to prevent. The server
// holds a short reservation on `run: true` to close the same gap on its side.

/** What `/api/tasks/queue/admit` answers. `run: true` means "go, exactly as
 *  before" — the flag being OFF answers this too, which is why a caller that
 *  asks unconditionally still behaves like today. `run: false` means the server
 *  has already created the pending entry: the words are safe, nothing spawned,
 *  and the composer shows where in the line they landed. */
export type QueueAdmission =
  | {
      run: true;
      /**
       * THE PER-SEND CLAIM TOKEN this admission minted on the folder's owner
       * (Bugbot, PR #1194) — a one-time proof that THIS send is the one
       * `queue_manager.claim_took` already counted. Forwarded on the run
       * request as `queue_claim` so `routers/run.py::_folder_busy` can tell an
       * admitted send (look only) from one that skipped admission (claim the
       * folder itself). Absent with the flag off, and on an older server with
       * nothing to mint one — the gate then falls back to claiming, exactly
       * as a tokenless send always could.
       */
      claim?: string;
    }
  | {
      run: false;
      entry: ScheduledMessage;
      /** The folder that is busy — `Task.queue_key`. */
      key: string;
      position: number;
      ahead: string;
      ahead_title: string;
      /** WHERE THAT ID GOES — the holder's Claude session and folder, so the
       *  waiting row's "behind TASK-038" is a link into the conversation that is
       *  in the way (queue.queueAheadHref). Both "" when the folder is free,
       *  which is the ordinary answer for a second send into a chat whose first
       *  one is still waiting: nothing is in front but the reader's own line. */
      ahead_session?: string;
      ahead_target?: string;
      /** …and the holder's task key, which opens the holder's chat even while it
       *  is still starting (`pending:<entry id>`, queue.queueAheadHref). */
      ahead_key?: string;
      /**
       * THE NUMBER THIS CONVERSATION IS NOW CALLED — "TASK-057".
       *
       * A queued send CREATES the task (the entry is the task, keyed
       * `pending:<leader id>`), so the server can name it in the very answer
       * that queued it. The chat's header used to wait for a `/api/tasks` listing
       * to say the same thing, which is up to a poll interval of a conversation
       * with no number at the top — and the number is how a reader finds it again
       * on the Tasks page. Absent on an older server, and the header then waits
       * for the listing exactly as it did.
       */
      task_id?: string;
    };

export function admitQueueSend(body: {
  project: string;
  session_id: string;
  message: string;
  model?: string;
  effort?: string;
  permission_mode?: string;
  images?: string[];
  attachments?: TaskAttachment[];
  /**
   * THE QUEUED ENTRY THIS MESSAGE IS A FOLLOW-UP TO — the one-off twin of
   * `template_id`, and only ever sent by a chat that has NO session id yet.
   *
   * A chat whose first message was queued is a task named `pending:<entry id>`;
   * it has no Claude session, because nothing has run. A second message typed
   * into that same composer has nothing to address — sent bare it would create
   * a SECOND brand-new task in the same folder, and the reader would watch
   * their conversation fork in two. Naming the leader joins it instead: the
   * server groups both entries under the leader's key, orders them, and
   * resolves the follower's session from the leader's `claude_session_id` at
   * claim time.
   */
  follow_of?: string;
  /**
   * THE RUN THIS CHAT ALREADY HAS IN FLIGHT, when it has one.
   *
   * A folder's holder is a RUN, and "is that holder this chat?" used to be
   * asked by session id alone — which a chat does not have until its first turn
   * has opened one. So a second message typed into a brand-new chat whose own
   * first turn was still going queued behind ITSELF: the holder was this page's
   * own run and nothing in the body said so. The run id is minted by `POST
   * /api/run` before any session exists (`ChatState.runId`), so it is the one
   * name the two halves can be compared by from the first keystroke — the
   * server reads a holder carrying this same `run_id` as "this chat" and
   * answers `run: true`, which is the inbox-absorb case the chat has always had.
   *
   * Absent while nothing is running, which is the ordinary case and the one a
   * session id answers on its own.
   */
  run_id?: string;
  /**
   * THE CHAT DRAFT THIS SEND SPENDS — `new:<file>`, and only ever sent by a chat
   * that has no session yet.
   *
   * A session-less composer autosaves under that key and the listing gives it a
   * TASK number, so the row the reader is watching is named before anything has
   * run. A send into a FREE folder spends it through the run it starts (the
   * start request's own `draft_key`, which `agent._start` writes into
   * `meta.json`); a send that QUEUES starts no run, so it says it here instead
   * and the entry inherits both the number and the delete
   * (`routers/schedule.py::spend_chat_draft`). Without it the queued task minted
   * a second number and the spent key was never cleaned up (review, PR #1124).
   */
  draft_key?: string;
}): Promise<QueueAdmission> {
  return postJson<QueueAdmission>("/api/tasks/queue/admit", body);
}

/**
 * Jump queued work to the head of its folder's line. NEVER interrupts the run in
 * flight — the answer is always a position, never "running now". Idempotent;
 * rejects (400) when there is nothing queued to move, which is a real answer and
 * worth showing.
 *
 * TWO WAYS TO NAME THE WORK, AND THEY ARE NOT INTERCHANGEABLE.
 *
 *   * `{ key }` — the TASK key, which is what a Tasks row or a Board card holds.
 *     The press there means "everything this task has waiting", and the server
 *     flags every pending due entry of it.
 *   * `{ entry_id }` — ONE ENTRY, and the only name a CHAT can safely hold. A
 *     queued send's task key is `pending:<leader entry id>` until the leader's
 *     run opens a Claude session, and the store then REKEYS that task onto the
 *     session id — so a key frozen at admission time is stale from the first run
 *     onwards, and `{ key }` 404s on the very chip a reader is most likely to
 *     press (round-2 review). An entry id is minted once and never rekeyed.
 *
 * Same answer either way: `{ ok, position }`.
 */
/** What Skip answers with: the promise (`position: 1`) and the LINE IT JUST
 *  CHANGED — who is in front now, the same five `ahead_*` fields admit, decide
 *  and run-now answer with (`_queue_place`). Optional, because a server from
 *  before PR #1124 sends the first two alone. */
export interface SkipResult {
  ok: boolean;
  position: number;
  ahead_key?: string;
  ahead?: string;
  ahead_title?: string;
  ahead_session?: string;
  ahead_target?: string;
}

export function skipQueue(
  what: { key: string } | { entry_id: string },
): Promise<SkipResult> {
  return postJson<SkipResult>("/api/tasks/queue/skip", what);
}

/** What Force start answers with.
 *
 *  `started: true` is the ordinary outcome and carries the run the dispatch
 *  created (`session_id` is "" for a brand-new chat until Claude Code mints
 *  one), or, for a task whose only waiting thing was a HELD CARD ANSWER, the
 *  number of decisions that were delivered instead.
 *
 *  `started: false` is the honest 200 for a press that arrived too late: the
 *  message was cancelled, or the folder's own pump dispatched it in the window
 *  (`reason: "already started"`). Nothing failed and nothing is queued any
 *  more, so the caller refetches rather than showing an error.
 *
 *  A conversation that cannot take the message YET — a send already in flight,
 *  a live turn — is the same honest 200, with the scheduler's own sentence as
 *  `reason` (2026-09-21). The message is NOT put back in the line: forcing a
 *  task takes it out of the queue for good, its entry is still pending in the
 *  store and the scheduler's next tick sends it. So the caller refetches here
 *  too rather than showing a refusal about work that is on its way. */
export interface ForceResult {
  ok: boolean;
  started: boolean;
  run_id?: string;
  session_id?: string;
  delivered?: number;
  reason?: string;
}

/**
 * RUN THIS WAITING MESSAGE NOW, beside whatever owns its folder.
 *
 * The flag-off behaviour for ONE message: the queue stops deciding when this
 * turn goes and the message is dispatched immediately, into a tree another task
 * may still be running in. IT INTERRUPTS NOTHING — the owner keeps the folder
 * and keeps running — and unlike `skipQueue` it is offered at every waiting
 * position, including the first: "next" and "now" are different promises.
 *
 * `{ entry_id }` is the name a chip can safely hold; see `skipQueue` for why a
 * task key is not one.
 */
export function forceStart(
  what: { entry_id?: string; key?: string },
): Promise<ForceResult> {
  return postJson<ForceResult>("/api/tasks/queue/force", what);
}

/** What `POST /api/tasks/limit/retry` answers. `note` is the scheduler's
 *  sentence when the continue could not go this second (a turn still closing,
 *  the folder held — `queued`), "" when it went. */
export interface LimitRetryResult {
  ok: boolean;
  entry: ScheduledMessage | null;
  note: string;
  queued: boolean;
  /** The booked comeback this retry ran ahead of, "" when none was booked. */
  comeback: string;
}

/**
 * RETRY NOW on a conversation the plan's usage limit paused — the reader
 * switched accounts, or the window lifted early, and does not want to wait
 * for the booked comeback. Sends the continue prompt now into the same
 * session; the comeback stays booked until a reply retires it (server-side),
 * so a retry that is still limited leaves exactly one comeback behind.
 * `key` is the task key, which for a conversation is its session id; `opts`
 * carries the chat's model and effort (body > task row > comeback, server-side).
 * A second press while a retry runs answers ok. Refusals THROW (404 no such task).
 */
export function retryAfterLimit(
  key: string,
  opts: { model?: string; effort?: string } = {},
): Promise<LimitRetryResult> {
  // The chat's own model and effort ride along so the retry runs on what the
  // composer shows, not the CLI default. A key left out (undefined) lets the
  // server fall back to the task row, then the booked comeback; a key SENT is
  // used as given, "" included — "Switch to <Model>" drops an effort the new
  // model does not take (D1707).
  const body: { key: string; model?: string; effort?: string } = { key };
  if (opts.model !== undefined) body.model = opts.model;
  if (opts.effort !== undefined) body.effort = opts.effort;
  return postJson<LimitRetryResult>("/api/tasks/limit/retry", body);
}

/** A card decision routed through the queue: the same body the agent's own
 *  `decide` action takes, plus the session and folder the server needs to find
 *  the line. `held: false` carries the ordinary decide result straight through;
 *  `held: true` means the answer is stored and will be delivered when the folder
 *  frees, and the card latches on "runs next" instead of a verdict. */
export type QueueDecision =
  | ({ held: false } & Record<string, unknown>)
  | { held: true; position: number; ahead: string; ahead_title: string };

export function decideThroughQueue(body: {
  run_id: string;
  request_id: string;
  session_id: string;
  project: string;
  decision: string;
  scope: string;
  mode?: string;
  answers?: string;
  note?: string;
  custom?: string;
}): Promise<QueueDecision> {
  return postJson<QueueDecision>("/api/tasks/queue/decide", body);
}

/**
 * "A TURN JUST STARTED ON THIS SESSION" — told to the server at the moment of
 * the send, because nothing on disk says it in time.
 *
 * A chat here runs `claude -p` out of process, and the CLI writes its registry
 * row two to four seconds later; until then the listing read every one of this
 * app's own turns as done (fused_render/tasks_watch.py `mark_running`). The
 * sender is the only party that knows sooner, so it says so — once, from
 * `run-controller.ts`, beside the `announceTasksChanged` that already marks
 * both turn boundaries.
 *
 * BEST-EFFORT BY CONTRACT: the mark is a short-lived floor the registry
 * overrides, so a failed call costs the first seconds of one ring and nothing
 * else. Callers swallow the rejection rather than surfacing it.
 *
 * `turn` is `Date.now()` at the moment the caller decided a turn had started —
 * belt-and-suspenders against this call's own POST arriving at the server
 * AFTER a later `markTaskIdle` for the same session (a race the client also
 * guards against by awaiting this call before firing that one; see
 * `run-controller.ts` `noteTurnIdle`). `tasks_watch.mark_running` ignores a
 * mark whose `turn` is not newer than the last `mark_idle` it saw.
 *
 * `extra.text` is the words just sent (the user's prompt, with the
 * `<live-app-state>` block already stripped) and `extra.file` is the chat's
 * target path. Sent only when the caller has them — a mark with no send behind
 * it (a re-attach ping) omits both, and the server keeps what it already knew
 * rather than blanking the row. They are a HINT told sooner, never client
 * state: the listing the page renders still comes back from the server.
 */
export function markTaskRunning(
  sessionId: string,
  turn: number,
  extra: { text?: string; file?: string } = {},
): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/tasks/running", {
    session_id: sessionId,
    turn,
    ...(extra.text ? { text: extra.text } : {}),
    ...(extra.file ? { file: extra.file } : {}),
  });
}

/**
 * "A TURN JUST ENDED ON THIS SESSION" — the other half of `markTaskRunning`,
 * told to the server the moment the poll loop sees the turn close (a final
 * result, a stop, an error), because a registry row disappearing is a tick
 * behind and the mark's own TTL is fifteen seconds behind that.
 *
 * A SEPARATE endpoint from `markTaskRunning`, deliberately: the send's mark
 * must post exactly once, at the START, or a finished row would spin out the
 * mark's whole window (see `run-controller.test.ts`, "the server hears that a
 * turn started") — folding "ended" into the same call as a `running: false`
 * flag would have made that one call do both jobs.
 *
 * BEST-EFFORT BY CONTRACT, same as `markTaskRunning`: retiring the mark early
 * is a nicety, not a guarantee — the registry-corroborated stand-down and the
 * TTL both still apply if this never lands.
 *
 * `turn` is `Date.now()` at the moment the caller decided the turn had ended —
 * the other half of `markTaskRunning`'s `turn`. `tasks_watch.mark_idle` keeps
 * the newest one it has seen, so a `mark_running` that later arrives claiming
 * an earlier or equal `turn` is recognized as the SAME turn's late running
 * POST, not a fresh send, and is ignored.
 */
export function markTaskIdle(sessionId: string, turn: number): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/tasks/idle", {
    session_id: sessionId,
    turn,
  });
}

/** One task's whole transcript as a file — `GET /api/tasks/{key}/export`.
 *  `md` is the Bots export's layout; `json` is the parsed turns the chat
 *  restores from. The kebab's "Download transcript" row hands it to the
 *  reader through a blob link, the same door `downloadTemplatesExport` uses. */
export type TaskExportFormat = "md" | "json";

export function taskExportUrl(key: string, format: TaskExportFormat = "md"): string {
  return `/api/tasks/${encodeURIComponent(key)}/export?format=${format}`;
}

export async function downloadTaskTranscript(
  key: string,
  format: TaskExportFormat = "md",
): Promise<void> {
  const res = await fetch(taskExportUrl(key, format));
  if (!res.ok) {
    let message = `export failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.detail === "string") message = body.detail;
    } catch {
      /* non-JSON error body — keep the status-based message */
    }
    throw new Error(message);
  }
  // The server names the file (`<title-slug>-<session8>.<fmt>`); read it
  // back off the header so the saved name matches the row that was pressed.
  const disposition = res.headers.get("content-disposition") || "";
  const named = /filename="([^"]+)"/.exec(disposition);
  const filename = named ? named[1] : `transcript.${format}`;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

// "Show more": the whole thread, newest first. Deliberately a separate call —
// this one is allowed to parse the full transcript because it is one task, on
// demand, and never on the listing path.
export function getTaskMessages(key: string): Promise<{ messages: TaskMessage[] }> {
  return getJson<{ messages: TaskMessage[] }>(
    `/api/tasks/${encodeURIComponent(key)}/messages`,
  );
}

// Unread means "I have not seen the response to this message", so it is tracked
// per message, not per task, and clicking through to the transcript is what
// clears it. Marking one message read must leave older unread ones alone.
export function markTaskMessageRead(
  key: string,
  messageId: string,
): Promise<{ ok: boolean; unread: number }> {
  return postJson<{ ok: boolean; unread: number }>("/api/tasks/read", {
    key,
    message_id: messageId,
  });
}

// The whole task, in ONE request. Per-message is the right MODEL and stays the
// default (see above), but it was also the only way to clear a task, so "I have
// seen all of this" cost one click per row — 89 of them on the longest real
// thread. Same endpoint, wider object: the server enumerates the thread, marks
// the messages that are actually unread (a pending one is left alone, so it
// cannot fire already-read) and answers with what is left, which is 0 unless
// something arrived while the request was in flight.
export function markWholeTaskRead(
  key: string,
): Promise<{ ok: boolean; unread: number }> {
  return postJson<{ ok: boolean; unread: number }>("/api/tasks/read", {
    key,
    all: true,
  });
}

// …AND BACK: the task's newest message reads unread again (owner, 2026-12-11:
// the rail's right-click "Mark as unread"). Same endpoint, the third object.
export function markTaskUnread(
  key: string,
): Promise<{ ok: boolean; unread: number }> {
  return postJson<{ ok: boolean; unread: number }>("/api/tasks/read", {
    key,
    unread: true,
  });
}

// WHAT THIS CHAT RUNS WITH, written on every pill pick.
//
// The composer's model/effort used to be remembered by the URL and nothing
// else: leave the page and the pick was gone, and coming back through any
// other door (the Tasks peek, its Open button, a row, the chat list, a bare
// URL) fell back to DETECTION — the model last used by any chat in that folder.
// A task created with haiku/low opened on fable/max. So a pick is a write now,
// into the same per-session record the spawn path writes (`agent._start`), and
// every door reads that one record first.
//
// Keyed by SESSION, not by task key: this is a fact about a conversation, and
// most conversations are not tasks. A chat with no session yet sends nothing —
// there is nothing to key on, and its first send records the pair server-side.
//
// Per field: send the one that changed. An omitted field is "not saying", never
// "nothing" — the server keeps what the other pick (or the spawn) recorded.
// THE SAME RECORD, READ BACK — and read FIRST, before anything slower.
//
// The composer learned its record off the agent's `defaults` action, which is a
// POST /api/run that spawns agent.py as a subprocess and scans a transcript
// tail. That took two to three seconds, and the pills were already showing
// something — the constant default, or the `?model=` a deep link seeded — so
// every open of a chat FLIPPED once the answer landed (Akshil, 2026-09-19).
//
// The record is one small JSON file the server already reads on every listing,
// so it never needed the subprocess. This is that read, straight over HTTP: it
// answers in milliseconds, it outranks every other source the composer has, and
// the pills wait for it rather than guessing ahead of it. The `defaults` call
// stays for the one thing only it knows — the transcript/folder ladder, which
// speaks for a field this record left "".
//
// `{model: "", effort: ""}` for a session with nothing recorded, and for one
// that does not exist: "no record" is the answer that leaves detection and the
// composer's constants speaking, and the two cases are the same fact here.
export function readChatSettings(
  sessionId: string,
): Promise<{ model: string; effort: string; backend?: string; permission?: string }> {
  // `backend` (docs/COPILOT_BACKEND.md §8): the agent the record names; absent
  // on an older server. `permission`: the Approvals pill's recorded pick, ""
  // when none.
  return getJson<{ model: string; effort: string; backend?: string; permission?: string }>(
    `/api/tasks/settings?session_id=${encodeURIComponent(sessionId)}`,
  );
}

export function recordChatSettings(
  sessionId: string,
  settings: { model?: string; effort?: string; permission?: string },
): Promise<{ ok: boolean; model: string; effort: string; permission?: string }> {
  return postJson<{ ok: boolean; model: string; effort: string; permission?: string }>(
    "/api/tasks/settings",
    { session_id: sessionId, ...settings },
  );
}

// Filing a task away. ONE call, because it is one gesture with two halves that
// must not come apart: the work still booked is cancelled (a run that fires
// tomorrow un-archives the task by itself, which is the one thing filing
// something away must never do) and the session is filed in the same
// triage.json the Inbox reads. The server does both — see
// routers/tasks.py `api_task_archive` — so no client has to remember the second
// half, and a task with no session yet is still archivable by the first.
//
// Keyed by TASK, not by session: `pending:<entry-id>` is a real key and a real
// row, and it is exactly the row the old session-keyed triage write could not
// touch.
//
// The way back is `unarchiveTask` below — a drag, not a button. Nothing is
// destroyed either way: the conversation and its transcript are kept (D306).
export interface TeardownKept {
  path: string;
  /** "dirty" | "unpushed" | "unknown" | "not-managed" | "remove-failed". */
  reasons: string[];
  /** null: git did not answer. */
  dirty_files: number | null;
  unpushed: number | null;
  error?: string;
}

/** What archiving tore down: the runs it ended, the worktrees it removed, and
 *  the ones it KEPT (with why). Absent on an older server. */
export interface TeardownReport {
  stopped: number;
  killed: number[];
  removed: string[];
  kept: TeardownKept[];
  gone: string[];
}

export interface ArchiveResult {
  ok: boolean;
  key: string;
  cancelled: number;
  filed: boolean;
  teardown?: TeardownReport;
}

type ArchiveListener = (key: string, result: ArchiveResult) => void;
const archiveListeners = new Set<ArchiveListener>();

/** Hear every archive, whichever of the eight call sites made it. A registry
 *  here (not an import of notifications) because notifications -> jobs -> api:
 *  this file cannot import it back. Returns the way to stop listening. */
export function onTaskArchived(fn: ArchiveListener): () => void {
  archiveListeners.add(fn);
  return () => {
    archiveListeners.delete(fn);
  };
}

export async function archiveTask(key: string, opts?: { teardown?: false }): Promise<ArchiveResult> {
  // `teardown: false` — file it away and leave its session and worktree be,
  // as the folder archive does (rail-menu-lib `archiveAllTasks`).
  const res = await postJson<ArchiveResult>(
    "/api/tasks/archive",
    opts?.teardown === false ? { key, teardown: false } : { key },
  );
  for (const fn of [...archiveListeners]) {
    try {
      fn(key, res);
    } catch {
      // A listener's bug is never the archive's failure: it has happened.
    }
  }
  return res;
}

/** Live listening ports of each task's process tree, by task key. */
export async function fetchTaskPorts(ids: string[]): Promise<Record<string, number[]>> {
  const res = await postJson<{ ports: Record<string, number[]> }>("/api/tasks/ports", { ids });
  return res.ports ?? {};
}

export interface TaskHold {
  path: string;
  dirty_files: number | null;
  /** `dirty_files` minus untracked paths: what the card counts. Absent from an older backend. */
  tracked_dirty?: number | null;
  unpushed: number | null;
  /** The checked-out branch; null on a git error or a detached HEAD. */
  branch?: string | null;
  reasons: string[];
}

/** What each task's recorded worktrees hold open, by task key. Tasks with no
 *  recorded worktree are absent. */
export async function fetchTaskHolds(ids: string[]): Promise<Record<string, TaskHold[]>> {
  const res = await postJson<{ holds: Record<string, TaskHold[]> }>("/api/tasks/holds", { ids });
  return res.holds ?? {};
}

/** "Remove anyway": force-remove a task's recorded worktrees (all, or `paths`). */
export function removeTaskWorktrees(
  key: string,
  paths?: string[],
): Promise<{ ok: boolean; key: string; removed: string[]; kept: TeardownKept[]; gone: string[] }> {
  return postJson("/api/tasks/worktrees/remove", paths ? { key, paths } : { key });
}

/** Give a started task a title of the reader's own; "" takes it back and the
 *  automatic title returns. `title` is what the server stored (first line,
 *  trimmed, capped). */
export function renameTask(key: string, title: string): Promise<{ ok: boolean; title: string }> {
  return postJson<{ ok: boolean; title: string }>("/api/tasks/rename", { key, title });
}

/** THE FACE THE USER PICKED for one task: `slot`
 *  indexes shell/task-icons.ts and is kept server-side, worn starred or not;
 *  null is the picker's Remove — the ring again, starred or not, until a
 *  star gives the icon back (2026-11-16). Answers what the task wears now
 *  (`icon_slot` null after a Remove). A task with no number yet is a 409. */
export function setTaskIcon(
  key: string,
  slot: number | null,
): Promise<{ ok: boolean; icon_slot: number | null; icon_picked: boolean }> {
  return postJson<{ ok: boolean; icon_slot: number | null; icon_picked: boolean }>("/api/tasks/icon", { key, slot });
}

/** THE STAR (owner, 2026-11-03): make a task a favourite, or take it back.
 *  `on` is the star. `open` moves the server's `starred_open` record (one
 *  open at a time; a star with `open` omitted records it open) — kept for
 *  compatibility, but the client no longer sends it: since 2026-11-04 which
 *  favourite's card is open is per window (platform/lib/last-chat
 *  `useFavOpen`), and the rail and its cards call this with the star alone.
 *  `on: null` leaves the star alone and moves only `open`. The answer is the
 *  stored state. */
export function setTaskFavourite(
  key: string,
  on: boolean | null,
  open?: boolean,
): Promise<{ ok: boolean; key: string; starred: boolean; open: boolean }> {
  return postJson<{ ok: boolean; key: string; starred: boolean; open: boolean }>(
    "/api/tasks/favourite",
    { key, ...(on === null ? {} : { on }), ...(open === undefined ? {} : { open }) },
  );
}

// Taking the filing back — the drag out of the Archive lane, and the exact
// opposite of only ONE of archiving's two halves.
//
// NO LANE IS SENT, and that is the design rather than a missing field: leaving
// Archive says "not put away any more" and nothing about what the work is doing,
// so the server drops the filing and the task lands in whatever lane it DERIVES
// into. `status` in the answer is that lane, which is the one thing the client
// cannot know before its next poll — and it may not be the lane the card was
// dropped on. That is intended, not a near miss (see tasks-lib's drag matrix).
//
// NOTHING RUNS. The work archiving cancelled stays cancelled, and a card dropped
// onto In Progress unarchives like any other drop — In Progress is Claude's
// output, never a lane a reader can put a task into.
export function unarchiveTask(
  key: string,
): Promise<{ ok: boolean; key: string; unfiled: boolean; status: string }> {
  return postJson<{ ok: boolean; key: string; unfiled: boolean; status: string }>(
    "/api/tasks/unarchive",
    { key },
  );
}

// Taking the ROW away for good (Akshil, 2026-08-19). Archive's first half —
// every pending run and the rule behind it are cancelled, `cancelled` counts
// them — plus a tombstone where archive writes a filing, so the task stops
// appearing on the List, the Board, the calendar and the sidebar at once.
//
// WHAT IS NOT DESTROYED, stated by the server in every answer rather than
// assumed: the transcript stays on disk (D306 — `erased_transcript` is always
// false), the task's number is never reallocated, and new activity in the
// conversation revives the row instead of running invisibly behind it.
//
// Refused with a 409 while the task is running: a live turn cannot be
// cancelled, and hiding work that is still happening is the one thing this
// verb must never do. Stop the run first.
export function deleteTask(
  key: string,
): Promise<{ ok: boolean; key: string; cancelled: number; erased_transcript: boolean }> {
  return postJson<{
    ok: boolean;
    key: string;
    cancelled: number;
    erased_transcript: boolean;
  }>("/api/tasks/delete", { key });
}

// Taking the SESSION away for good (Akshil, 2026-09-07). Delete's older
// sibling and the one verb on this page that is not undoable: `/api/tasks/delete`
// writes a tombstone and leaves the conversation on disk (D306), this one
// removes the transcript itself — `~/.claude/projects/<slug>/<session_id>.jsonl`
// and the sidecar directory beside it — along with the triage/read/task-id
// bookkeeping that points at it, then tombstones the row like delete does.
//
// `erased_transcript` is therefore TRUE here where delete always answers false,
// and `removed` counts the files that actually went. The task's NUMBER is still
// never reallocated: the max-seen rule survives the session it was minted for.
//
// Refused with a 409 while the task is running, in delete's own words ("that
// task is running — stop the run first, then delete"): erasing a transcript out
// from under a live `claude --resume` is the one thing this verb must never do.
export function eraseTask(
  key: string,
): Promise<{
  ok: boolean;
  key: string;
  cancelled: number;
  erased_transcript: boolean;
  removed: number;
}> {
  return postJson<{
    ok: boolean;
    key: string;
    cancelled: number;
    erased_transcript: boolean;
    removed: number;
  }>("/api/tasks/erase", { key });
}

// Every scheduled message in a time window, which is the one question the
// listing above cannot answer: `Task.messages` holds only the three most recent,
// and a calendar draws a week. Without this the grid under-draws — a task whose
// runs fall outside its last three messages simply has no chips on those days.
//
// Separate from the listing rather than a parameter on it, deliberately: the
// window changes on every arrow press and the listing's poll does not, so
// folding them together would drag a 200-task tail parse behind each step.
// `from` inclusive, `to` exclusive, epoch seconds — local midnights, because the
// grid's columns are local days.
export function getTasksScheduled(
  from: number,
  to: number,
): Promise<{ items: { task_key: string; message: TaskMessage }[] }> {
  return getJson<{ items: { task_key: string; message: TaskMessage }[] }>(
    `/api/tasks/scheduled?from=${Math.floor(from)}&to=${Math.floor(to)}`,
  );
}

// -- The queue (GET /api/schedule/queue) --------------------------------------
// Nothing fires while the app is not running, and catch-up for a one-off is now
// unbounded — so opening the app after a week away can find real work waiting.
// Three lists, narrowing: `queued` is past due and not yet claimed, in the order
// it will run; `running` is claimed and spawning; `live` is a turn actually in
// flight — sent, with no verdict yet.
//
// `live` is the one a person needs most and the one nothing used to report. A
// run parked on a permission prompt looks identical to a slow one from outside,
// so until the dock could name it there was no way to find the prompt and
// answer it — the run just sat there.
//
// Nothing scheduled for LATER appears in any of them. "Queued" means about to
// run; a list that also held next Tuesday would be answering a different
// question, and the calendar already answers that one. The dock, bottom right,
// is where all three are drawn and cancelled.
export function getScheduleQueue(): Promise<{
  queued: ScheduledMessage[];
  running: ScheduledMessage[];
  live?: ScheduledMessage[];
}> {
  return getJson<{
    queued: ScheduledMessage[];
    running: ScheduledMessage[];
    live?: ScheduledMessage[];
  }>("/api/schedule/queue");
}

// Cancelling races the claim, and the server resolves it honestly: an entry
// already claimed for sending is refused rather than corrupted, and comes back
// in `refused` so the UI can say why instead of silently dropping it.
export function cancelQueued(
  entryIds: string[] | "all",
): Promise<{ ok: boolean; cancelled: string[]; refused: string[] }> {
  const body = entryIds === "all" ? { all: true } : { entry_ids: entryIds };
  return postJson<{ ok: boolean; cancelled: string[]; refused: string[] }>(
    "/api/schedule/queue/cancel",
    body,
  );
}

// -- AI Models (GET /api/ai-models) -------------------------------------
// What the Hugging Face cache holds on this machine, for the sidebar's "Local
// models" page (shell/AiModels.tsx). One entry per cached repo, biggest
// first; `size` is bytes actually on disk (the server measures blobs and skips
// the snapshot symlinks pointing at them), so the sizes sum to `totalSize`.
// `path` is the repo's cache folder, ready for navigate(path, {isDir:true}).
export interface AiModelRepo {
  id: string;
  /** Cache folder name ("models--org--name") — what a delete request names. */
  dir: string;
  kind: "model" | "dataset" | "space";
  path: string;
  size: number;
  files: number;
  /** Epoch seconds of the newest file in the repo folder, or null if unknown. */
  mtime: number | null;
  /** Newest atime — "last read", which is what pruning by age asks about. */
  lastUsed: number | null;
  /**
   * When the repo first landed on this machine (its oldest file). NOT the
   * model's release date: that is Hub metadata, and this page never goes to
   * the network.
   */
  added: number | null;
  /** What the model is for ("text generation", "text to image"), or null. */
  task: string | null;
  /** The Hugging Face `pipeline_tag` behind that label — the key a glossary
   *  lookup, a search filter and a link to the Hub all join on. Null when
   *  nothing said what the model is. */
  taskTag: string | null;
  /** Where `task` was read from — a pipeline_tag is the Hub's own answer, an
   *  architecture is our reading of one, and the UI distinguishes them. */
  taskSource: string | null;
  /** Whether this KIND of model runs here, in three states (server-side
   *  `ai/tasks.py`):
   *
   *  - `supported` — a runner serves it, and `capability` says which.
   *  - `no-runner` — a task we recognise and do not serve (video generation,
   *    speech synthesis, a robot policy). `supportReason` is the sentence.
   *  - `unknown` — a tag this build has never heard of, or no evidence at all.
   *
   *  `capability` is non-null exactly when this is `supported`; the other two
   *  states exist so a card can EXPLAIN the null rather than showing a gap
   *  where a Load button would be. Optional: an older server omits it. */
  support?: "supported" | "no-runner" | "unknown";
  /** Why this app does not run this kind of model, when it does not. Empty
   *  string for a supported task and for one we cannot identify — an excuse we
   *  have not earned is worse than none. */
  supportReason?: string;
  /** One sentence on what the task MEANS (what goes in, what comes out), for
   *  the hover — the labels are the Hub's vocabulary, which is jargon until
   *  someone explains it. Null for a tag we have no sentence for. */
  taskHelp: string | null;
  library: string | null;
  /** Parameter count from the safetensors headers; null when the weights are in
   *  a format with no cheap header to read (.bin, .gguf). */
  params: number | null;
  /** True when `params` was recovered from PACKED weights — a 4-bit checkpoint
   *  stores eight weights per word, so the count rests on the declared bit
   *  width rather than on unpacked shapes, and the card marks it "≈". */
  paramsEstimated: boolean;
  /** What the checkpoint declares about its weight width ("4-bit"), or null. */
  quantization: string | null;
  /** Which capability could LOAD this locally, or null when nothing here
   *  serves it (a dataset, an embedding model, a VLM). Decided server-side so
   *  the page holds no second copy of the task→capability mapping. */
  capability: string | null;
  /** Which BACKEND would load this repo, read from the format on disk — the
   *  same check the runner's own `load()` makes, so the tag cannot promise a
   *  load that then fails. Null when nothing that ships reads this format
   *  (`openai/whisper-large-v3`, a GGUF-only repo), which is a different
   *  answer from a runner that exists and cannot run HERE — that one comes
   *  back with `available: false` and the registry's reason. */
  engine: {
    code: string;
    /** The FULL name, for anything that must match the Preferences picker. */
    label: string;
    /** Which BUILD would load this, so it is what the tag's hover and
     *  aria-label say. Two rules, not one: a PLATFORM qualifier is dropped
     *  ("MLX LM (Apple Silicon)" becomes "MLX LM" — it tells someone sitting
     *  at the machine nothing), while a HARDWARE one is KEPT ("Diffusers
     *  (CPU)" stays whole — it is the only thing telling three builds of one
     *  library apart). */
    shortLabel: string;
    /** The engine FAMILY, hardware qualifier and all removed — "Diffusers".
     *  What the card's TAG shows: the tag is a format claim ("these weights
     *  are safetensors a Diffusers pipeline opens"), all three Diffusers rows
     *  read the identical file, so the accelerator says nothing about the file
     *  and leaks this machine's configuration into a sentence about the model.
     *  The hover keeps `shortLabel`, so the build is one hover away. */
    familyLabel: string;
    available: boolean;
    reason: string | null;
    /** **No engine available on this machine can read this repo's files at
     *  all** — absent on every row where that is not the case, so "not
     *  present" cannot be misread as "checked and fine".
     *
     *  Stronger than `available: false`, which is ALSO what a merely-unselected
     *  engine reports ("switch it on the Engines tab"). That one still has a
     *  working remedy here and its download is still worth resuming; this one
     *  has neither, so the Local tab withholds the resume rather than offering
     *  an action that ends in a refusal. `reason` carries the sentence,
     *  including the counterpart id to fetch instead where one is curated. */
    unservable?: boolean;
  } | null;
  /**
   * Set when this repo is not a model at all but a PART of one — the quantized
   * transformer the Diffusers recipe swaps in, the Silero detector the MLX
   * whisper engine filters silence with. This app downloaded it; the user never
   * chose it, and nothing can load it on its own. Null for everything else.
   *
   * The card wears it instead of the engine tag: those repos read
   * `engine: null` and wore "no engine", which is true and explains nothing
   * about a 2.4GB row somebody is about to delete.
   */
  component: {
    /** This repo's own id, so the object is self-contained. */
    id: string;
    /** The repo it belongs to, or null when it belongs to an ENGINE (the VAD
     *  serves every transcription, whatever model is loaded). */
    of: string | null;
    /** What it is part of, in the words the rest of the UI uses. */
    owner: string;
    /** The noun: "quantized transformer", "speech detector". */
    part: string;
    /** The whole story, including what deleting it costs. */
    what: string;
    /** The one file fetched out of it. */
    file: string;
  } | null;
  revisions: number;
  refs: string[];
  /**
   * A download that never finished — cancelled, crashed, or still in flight
   * (D424). Read from the residue of the stopped fetch (a part file in
   * `blobs/`, or no snapshot at all), never from the format: a repo nothing
   * here can load is a different fact, and a fully downloaded SigLIP tower
   * must not offer to resume anything.
   *
   * It outranks every other state on the card. `engine` is null and
   * `capability` a guess read off half a snapshot, so the card drops both and
   * offers the two things that are true: Download, which RESUMES from the bytes
   * already on disk, and the trash, which discards them and puts the model back
   * among the recommendations.
   */
  partial: boolean;
  /** Bytes of this repo that actually ARRIVED — `size` for anything finished, and
   *  much less than it mid-fetch (D440).
   *
   *  The distinction exists because our fetcher PREALLOCATES a part file to the
   *  full length of the file it is fetching: a repo 15% into a 1.6GB download
   *  measures 1.6GB on disk, so a card drawing "how much of this is here" from
   *  `size` read as nearly finished while the job row beside it said 243 MB.
   *  `size` is still the number the page PRINTS — allocated bytes are what the
   *  folder costs — and this is the one the fraction is drawn from. */
  fetchedBytes: number;
}

export interface AiModelsResult {
  cacheDir: string;
  hfHome: string;
  /** False when nothing has ever been downloaded — the cache dir isn't there. */
  exists: boolean;
  totalSize: number;
  repos: AiModelRepo[];
}

export function getAiModels(): Promise<AiModelsResult> {
  return getJson<AiModelsResult>("/api/ai-models");
}

// One repo's revisions, fetched when a row is expanded (the listing doesn't
// resolve every snapshot symlink for every repo). `size` is what deleting THIS
// revision would free — blobs no sibling revision references — and `shared` is
// what it holds in common with them and would leave behind.
export interface AiModelRevision {
  commit: string;
  refs: string[];
  size: number;
  shared: number;
  files: number;
  mtime: number | null;
}

export function getAiModelRevisions(
  dir: string,
): Promise<{ repo: string; revisions: AiModelRevision[] }> {
  return getJson<{ repo: string; revisions: AiModelRevision[] }>(
    "/api/ai-models/revisions?repo=" + encodeURIComponent(dir),
  );
}

// Delete cached repos and/or single revisions. A target with no `revision` is
// the whole repo folder. Targets are named by cache FOLDER NAME — the server
// builds every path itself from the cache dir it resolved (D250).
//
// The reply is the whole listing, re-read from disk after the deletions, plus
// what was freed and any per-target failures — so the page swaps in fresh state
// instead of patching rows it hopes are still true.
export interface AiModelDeleteTarget {
  dir: string;
  revision?: string | null;
}

export interface AiModelDeleteFailure {
  dir: string | null;
  revision: string | null;
  error: string;
}

export type AiModelsDeleteResult = AiModelsResult & {
  freed: number;
  failures: AiModelDeleteFailure[];
};

export function deleteAiModels(
  targets: AiModelDeleteTarget[],
): Promise<AiModelsDeleteResult> {
  return postJson<AiModelsDeleteResult>("/api/ai-models/delete", { targets });
}

// -- Hub search (POST /api/ai-models/hub/search) -------------------------------
// The other half of the AI models page: what the Hugging Face Hub has THAT THIS
// APP CAN RUN, with every result already told apart from what this disk holds
// (`local`). The server makes the outbound request — this module never talks to
// huggingface.co — so one place holds the token, the timeout and the cache.
//
// Every row is downloadable (D313): the server drops anything whose pipeline
// tag no runner serves, anything with no tag at all, and anything gated or
// private. `capability` is therefore never null, and it is what a Download
// button hands to `downloadAiModel`.
export interface HubModelLocal {
  /** "downloaded" has a materialised snapshot; "partial" is an interrupted pull. */
  state: "downloaded" | "partial" | "none";
  size?: number;
  files?: number;
  /** The single GGUF filename on disk when exactly one is present; null for
   *  a non-GGUF repo, an empty snapshot, or an ambiguous multi-GGUF case
   *  (the server deliberately refuses to guess which file "is the one"). */
  file?: string | null;
  lastUsed?: number | null;
  /** Ready for navigate(path, {isDir:true}) — absent unless it is here. */
  path?: string;
  dir?: string;
}

export interface HubModel {
  id: string;
  /** Friendly task label — the SAME vocabulary the cached cards use. */
  task: string | null;
  taskHelp: string | null;
  pipelineTag: string | null;
  /** Which runner would load this. Never null — the server drops rows it
   *  cannot classify rather than guessing a capability for them. */
  capability: string;
  /** What stands between the reader and this repo, when anything does.
   *  `"auto"` — accept the licence while signed in and it is yours; `"manual"`
   *  — the owner grants access by hand; `null` — nothing. Gated repos are
   *  RESULTS (D316): the card says which gate rather than the search pretending
   *  the model does not exist. */
  gated: "auto" | "manual" | null;
  library: string | null;
  downloads: number | null;
  likes: number | null;
  updated: string | null;
  params: number | null;
  /** Bytes recovered from the dtype map — an estimate, and shown with "≈". */
  estimatedSize: number | null;
  /** B (bugbot): where `fit`/`speedEstimate`'s footprint for a GGUF row
   *  came from — `"cached"` (a real measured byte count, `hub/size`'s own
   *  cache), `"estimated"` (`params x quant_bytes_per_param` off a
   *  recognised quant token, no real bytes on hand yet), or `null` (an
   *  unrecognised token, or params unknown — the row stays unjudgeable).
   *  The lazy `hub/size` lookup, once it resolves, still supersedes
   *  whatever this says with the real measured size. Optional: absent on a
   *  response from a server that predates this field. */
  sizeSource?: "cached" | "estimated" | null;
  /** Will this fit on THIS machine — the same judgement a downloaded model's
   *  card carries, over the same `fit.verdict` ladder server-side. Null when
   *  there is nothing to judge (no safetensors size, no params). */
  fit: AiFitVerdict | null;
  /** Text-generation rows only — see `AiSpeedEstimate`'s own contract. */
  speedEstimate: AiSpeedEstimate | null;
  /** ISO8601, or null when the Hub did not say. The field the "New" sort
   *  orders by, now actually drawn rather than fetched and discarded. */
  created: string | null;
  /** What this repo was derived from, parsed off the Hub's own
   *  `base_model:<relation>:<id>` tag — null/null for a row standing alone.
   *  See `hubFamilies.ts` for the grouping rule this feeds. */
  baseModel: string | null;
  /** e.g. "quantized", "finetune", "merge", "adapter" — free text on the
   *  Hub's side, so this is not a closed union. Null exactly when `baseModel`
   *  is. */
  relation: string | null;
  /** The repo's weight format when the Hub said something amounting to one —
   *  `"gguf"` for a repo shipping `.gguf` with no safetensors metadata, null
   *  otherwise (a mixed repo that publishes both counts as null: its
   *  safetensors upload is what every other field here describes). Not a
   *  closed union on purpose, the same way `relation` is not.
   *
   *  Part of `hubFamilies.ts`'s grouping key, which is the only thing that
   *  reads it — a GGUF republish is a different download from a 4-bit
   *  safetensors republish of the same base, so the two get their own
   *  family rows instead of one swallowing the other. */
  format: string | null;
  /** Item 9c (fix round 5); renamed from `variants` in item 6, which now
   *  names the array below. How many distinct weight variants this repo
   *  ships — GGUF quant files (mmproj/vision-projector helpers excluded,
   *  a shard set collapsed to one) or bit-width/dtype subfolders, whichever
   *  the repo's own layout shows. Best-effort and never 0; see
   *  `hub_models.py::_count_variants`'s own docstring for the exact rule.
   *  Undefined only for a response shape that predates this field — a
   *  running server always sends it. */
  variantCount?: number;
  /** Item 6: the actual GGUF files this repo ships — one entry per file
   *  `formats.gguf_candidate_files` counted into `variantCount` above, each
   *  with that file's own published quant token (`formats.gguf_quant_
   *  token`, or null for an unsuffixed/full-precision file). `null` for
   *  every non-GGUF row (no per-file listing to offer one for) and for a
   *  response shape that predates this field. */
  variants?: { file: string; quant: string | null; downloadable?: boolean }[] | null;
  /** The ONE GGUF file `formats.pick_gguf_file` chose for this row, or null
   *  for every other row (D412's own field). Threaded back into
   *  `getHubModelSize`/`lookupTotalSize` so the lazy size lookup can ask
   *  about the file this row would actually download rather than the
   *  repo-wide total. */
  file: string | null;
  /** Measured quantization — a real dtype off the safetensors map, or a
   *  GGUF file's own published quant token — never a guess from the repo's
   *  name. Null when nothing measured it. */
  quant: string | null;
  /** 0-100, D780 — the composite the DEFAULT sort ranks by and the merged
   *  Fit+Score cell (D781) both bars and prints. Blends memory fit,
   *  params-as-capability, speed, recency and popularity, plus a small
   *  on-disk bonus — see `hub_models.py::_composite_score`'s own docstring
   *  and DECISIONS.md's D780 for the weights and why. Always present:
   *  every axis has an honest default for missing evidence, so this is
   *  never null the way `fit`/`speedEstimate` can be. */
  matchScore: number;
  /** D1245: the per-axis story behind `matchScore` — one entry per weighted
   *  axis (`fit`/`capability`/`speed`/`recency`/`popularity`), plus an
   *  `onDisk` entry when the on-disk bonus applied, an `engineMatch` entry when
   *  the row is in the active engine's native format, and a `runMode` entry
   *  when the CPU-offload/CPU-only penalty did. The weights and axis
   *  curves live only in `hub_models.py` (`_axis_scores`/`_score_
   *  breakdown`), so this is the one way a tooltip can say why a row lost
   *  points without re-deriving them. Optional: absent on a response from
   *  a server that predates this field. */
  matchBreakdown?: HubMatchAxis[];
  local: HubModelLocal;
  url: string;
  /** Item 3: the on-disk weight format read off `siblings`
   *  ("safetensors" | "gguf" | "npz" | "onnx" | "bin"), independent of
   *  `format` above (which is a GGUF-republish grouping key, not a general
   *  file-format fact). Null when nothing in `siblings` matched, or on a
   *  response that predates this field. `formatToken()` combines this with
   *  `library`. */
  fileFormat?: "safetensors" | "gguf" | "npz" | "onnx" | "bin" | null;
  /** Item 2 / item 3 (D1287/D1288): whether ANY runner AVAILABLE for
   *  `capability` right now will actually be able to open this repo once
   *  downloaded — never a reason to drop the row, only to flag it (a row
   *  only a non-active but still-available runner can open is NOT flagged).
   *  `true`/undefined on a response that predates this field, so an older
   *  server's rows read exactly as they always have: nothing is flagged. */
  loadable?: boolean;
  /** The short clause the frontend's chip appends after "Won't run here · ".
   *  Since D1288 this usually NAMES what would load it — "needs Diffusers
   *  (MiniMaxH3Pipeline)", "needs Diffusers", "needs Sentence Transformers
   *  — not supported yet", "no engine loads <name> yet" — falling back to
   *  "no engine here loads this", or (unchanged) to mlx-vlm's own
   *  "<model_type> not supported by mlx-vlm". Null/absent whenever
   *  `loadable` is not `false`. */
  loadableReason?: string | null;
  /** D1287: the repo's own architecture name, resolved purely from its Hub
   *  metadata (`diffusers:<PipelineClass>` tag, `config.diffusers.
   *  _class_name`, `config.architectures[0]`, `config.model_type`, or bare
   *  `library_name`, in that priority order) — present on EVERY row
   *  (loadable or not), so the info drawer can always show it. Null when
   *  nothing in the row's metadata resolved a name, or on a response that
   *  predates this field. */
  architecture?: string | null;
  /** D1287: the engine this architecture maps to (e.g. "Diffusers",
   *  "llama.cpp", "MLX", "ltx-2-mlx", "ONNX Runtime", "Sentence
   *  Transformers"), independent of whether that engine is actually shipped
   *  in this app or available right now — see `loadableReason` for that.
   *  Null when `architecture` itself is null, or no engine mapping matched. */
  engine?: string | null;
  /** Follow-up review finding 1: distinct from `loadableReason` — this is a
   *  NEUTRAL, informational field, never a warning. Set only when
   *  `loadable` is `true`, the ACTIVE runner for this row's capability
   *  itself refuses it, but another AVAILABLE runner would admit it (the
   *  widened admission rule, D1287 item 3, made `loadable` true for this
   *  case but dropped the fact that a download still needs the ACTIVE
   *  runner — `supervisor.load`'s own `_runner_or_raise` — so downloading
   *  this row means switching engines first). Names that other engine
   *  (e.g. `"Diffusers"`) for a plain "Runs on <Engine>" chip, visually
   *  distinct from the warning chip `loadableReason` drives. Null/absent
   *  in every other case, including a row nothing admits (that is
   *  `loadableReason`'s case) and a response that predates this field. */
  runsOnEngine?: string | null;
  /** Follow-up review finding 5: `true` when `architecture` above is
   *  nothing more than the bare library name that ALSO produced `engine`
   *  (e.g. `architecture: "diffusers"`, `engine: "Diffusers"`) — a stutter,
   *  not two facts. The drawer's "<architecture> · <engine>" line should
   *  suppress the ` · <engine>` suffix when this is true. `false`/absent
   *  otherwise, including on a response that predates this field. */
  architectureNameIsLibrary?: boolean;
}

/** One line of `HubModel.matchBreakdown` — see that field's own doc.
 *  `gained`/`lost` are already in BLENDED points (weight applied), not the
 *  axis's own raw 0-100, so they can be summed or compared directly
 *  against `matchScore` itself. `gained + lost` is that axis's full
 *  weight in blended points for every weighted axis; `onDisk`/`engineMatch`/
 *  `runMode` are flat (never both nonzero) and only appear when they actually
 *  applied. The remaining fields are the raw fact that drove ONE axis —
 *  only the ones relevant to `axis` are set. */
export interface HubMatchAxis {
  axis: "fit" | "capability" | "speed" | "recency" | "popularity" | "onDisk" | "engineMatch" | "runMode";
  /** Blended points this axis contributed toward `matchScore`. */
  gained: number;
  /** Blended points this axis cost versus a perfect score on it (0 for
   *  `onDisk`/`engineMatch`; the flat penalty itself for `runMode`). */
  lost: number;
  /** `popularity` only — the raw download count (or null) behind it. */
  downloads?: number | null;
  /** `recency` only — how old `created` is, in days (or null). */
  ageDays?: number | null;
  /** `capability` only — the raw `params` (or null) behind it. */
  params?: number | null;
  /** `speed` only — the raw `tokensPerSecond`, or null when there was no
   *  real estimate to score (same gate `speedLabel` prints a dash for). */
  tokensPerSecond?: number | null;
  /** `fit` only — this repo's own footprint, and the machine's available
   *  pool, both in GB (or null when unknown). */
  footprintGb?: number | null;
  poolGb?: number | null;
  /** `runMode` only — which penalty this entry is. */
  runMode?: "cpu-offload" | "cpu-only";
}

/** One facet option — `HubSearchResult.facets`'s own row shape (fix round 6,
 *  item 5): an `id` (publisher name, or a measured quant token) and how many
 *  of THIS query's rows carry it. */
export interface HubFacetOption {
  id: string;
  count: number;
}

/** Publisher/quant option lists for the search screen's dropdown menus,
 *  computed server-side over the rows THIS query fetched, before the
 *  quant filter and (for publisher) the wire-level `author` narrowing — see
 *  `hub_models.py`'s own `_facets` docstring for why picking a value must
 *  not collapse the list down to it. Absent only for a response predating
 *  this field (an old cached page reload); a running server always sends it. */
export interface HubSearchFacets {
  publishers: HubFacetOption[];
  quants: HubFacetOption[];
}

export interface HubSearchResult {
  models: HubModel[];
  query: { q: string; task: string; capability?: string; sort: string; limit: number };
  /** Present INSTEAD of results when the Hub could not be reached or refused. */
  error?: string;
  /** `hf-login` when the Hub refused for want of a token (platform/lib/fixes). */
  fix?: string;
  endpoint?: string;
  authenticated?: boolean;
  facets?: HubSearchFacets;
}

/** The orderings the Hub's LIST endpoint can perform — the server's own
 *  allowlist, mirrored (`_SORTS` in routers/hub_models.py), so a value it would
 *  reject cannot be typed at a call site.
 *
 *  Deliberately not the set of orderings the AI models page OFFERS: "Size" is
 *  ranked on the page because the Hub refuses to expand `usedStorage` on a list
 *  at all. That union is `ResultSort` in `apps/ai_models/lib/hubSearchView`, and
 *  it reaches this function only through `wireSort`.
 *
 *  "fit" is a real value the SERVER accepts even though it is not a field the
 *  HUB has: the server asks the Hub for `downloads` (the same honest default
 *  "size" uses) and reorders the answer itself over `fit.verdict`'s own score.
 *  "trending" IS a Hub field (`trendingScore`), sent straight through.
 *
 *  "best" (D780) is the DEFAULT — see `HubModel.matchScore`'s own doc — and
 *  is the identical shape as "fit": not a Hub field, same downloads
 *  candidate set, reordered by the composite score after the join. */
export type HubSort = "downloads" | "likes" | "updated" | "created" | "trending" | "fit" | "best";

/** Fit level — Part 3's own filter, the same three-way ladder `AiFitVerdict`
 *  reports. "any" is the no-op default: nothing is excluded on it. */
export type HubFitLevel = "easy" | "tight" | "any";

/** Params band — Part 3's own size filter, over the measured `params` a row
 *  carries. "any" is the no-op default. */
export type HubParamsBand = "under4b" | "4to15b" | "over15b" | "any";

export function searchHubModels(opts: {
  q?: string;
  task?: string;
  /** D843: the capability the search screen's left pane is scoped to
   *  (`registry.py`'s keys) — resolved server-side to every Hub `pipeline_tag`
   *  that capability reaches (`ai_tasks.tags_for_capability`), which is more
   *  than one for `embeddings`. `task` stays accepted alongside this for a
   *  single-tag request; the two are never both sent by this app's own
   *  screen (it sends `capability` since the Task menu was removed). */
  capability?: string;
  sort?: HubSort;
  limit?: number;
  /** Part 3's three explicit filters, all server-side (see `hub_models.py`'s
   *  own `api_hub_search` for why: each one only removes rows AFTER the
   *  Hub's own answer, so filtering client-side over an already-truncated
   *  page would under-fill it). */
  fitLevel?: HubFitLevel;
  /** Exact match against a row's own measured `quant` — case-insensitive on
   *  the server, so this is not normalized here. */
  quant?: string;
  paramsBand?: HubParamsBand;
  /** The repo owner (`mlx-community`, `unsloth`, …) — sent to the Hub as its
   *  own `author` query parameter, a real narrowing of the WIRE request
   *  rather than a post-join filter (unlike the three above). */
  publisher?: string;
  /** Round-7 wait-state work: `HubSearchScreen` cancels a slow in-flight
   *  search (the 12s-and-counting "Cancel" link) by aborting this signal —
   *  same `AbortSignal` contract `getJson`/`mutateJson` already carry, wired
   *  through for the one caller that now needs it. */
  signal?: AbortSignal;
}): Promise<HubSearchResult> {
  // A POST, unlike every other read in this file. Search is the one that leaves
  // the machine — the server calls the Hub with the user's token — so it takes
  // the shape its effect deserves and carries the D3 guard with it. See the
  // endpoint's docstring.
  return postJson<HubSearchResult>(
    "/api/ai-models/hub/search",
    {
      q: opts.q,
      task: opts.task,
      capability: opts.capability,
      sort: opts.sort,
      limit: opts.limit,
      fitLevel: opts.fitLevel,
      quant: opts.quant,
      paramsBand: opts.paramsBand,
      publisher: opts.publisher,
    },
    { signal: opts.signal },
  );
}

/** One repo's size on the Hub — the whole repo's TOTAL by default, or one
 *  named FILE's own bytes when the caller already knows which single file a
 *  row would download (a GGUF row's own resolved `HubModel.file`).
 *
 *  The fallback for a row whose `estimatedSize` is null (GGUF, mflux, a
 *  LoRA): no dtype map means nothing for the search to measure, and the Hub
 *  will only expand this field one repo at a time. `usedStorage` is null when
 *  the Hub does not measure the repo either; `fileSize` is null unless a
 *  `file` was asked for AND the Hub still lists it.
 *
 *  `fit`/`speedEstimate` ride the SAME round trip, judged off `fileSize` —
 *  never off the repo-wide `usedStorage`, which counts every quantization the
 *  author published rather than the weights a load would read. Both are null
 *  unless `capability` was given AND a file-specific size resolved. */
export interface HubModelSizeResult {
  id: string;
  usedStorage: number | null;
  fileSize: number | null;
  fit: AiFitVerdict | null;
  speedEstimate: AiSpeedEstimate | null;
  error?: string;
}

/** One repo's size. ONE round trip per call — the Hub's list endpoint
 *  refuses this field, so callers ask lazily (a card that has scrolled into
 *  view) and never for a whole page of results at once.
 *
 *  `file` and `capability` are both optional and travel together: passing
 *  `file` (a GGUF row's own resolved filename) switches the server from the
 *  repo-wide total to that one file's own bytes, and passing `capability`
 *  alongside it additionally asks for a fit/speed judgement riding the same
 *  request — see `HubModelSizeResult`'s own docstring for why judging either
 *  requires a `file`, not just a `capability`. */
export function getHubModelSize(
  id: string,
  file?: string | null,
  capability?: string | null,
): Promise<HubModelSizeResult> {
  return postJson<HubModelSizeResult>("/api/ai-models/hub/size", {
    id, file: file || undefined, capability: capability || undefined,
  });
}

export interface HubTask {
  /** The Hub's own pipeline tag — what the filter actually sends. */
  tag: string;
  label: string;
  help: string | null;
}

/** The task filters the page may offer — only the ones a registered runner
 *  serves, which is why this is asked of the server rather than listed here. */
export function getHubTasks(): Promise<{ tasks: HubTask[] }> {
  return getJson<{ tasks: HubTask[] }>("/api/ai-models/hub/tasks");
}

// -- Local inference (GET/POST /api/ai/runtime, /api/ai/catalog) ---------------
// What this machine is HOLDING IN MEMORY, as opposed to what it has on disk
// (the AI models endpoints above). A model here is a resident process with a
// cost, so the page can show that cost and give the memory back.
//
// load/download answer with a jobId rather than a finished model: a cold load is
// a multi-GB download, and it is watched through the download manager.
export interface AiRunner {
  code: string;
  capability: string;
  /** The FULL name — "MLX LM (Apple Silicon)". `label` means the full one
   *  everywhere on the wire; a surface that wants the short one asks for
   *  `shortLabel` by name rather than getting a quietly different string. */
  label: string;
  /** Without the platform qualifier — "MLX LM". What every surface but the
   *  Preferences engine picker shows. */
  shortLabel: string;
  /** What using this backend is like, when there is something worth saying. */
  note: string | null;
  available: boolean;
  /** Why not, in words — "needs Apple Silicon…". Null when it is available. */
  reason: string | null;
  /** Whether this is the runner the capability is ACTUALLY using — which since
   *  D302 is a different question from `available`. Two whisper runners are
   *  available on an Apple Silicon machine and exactly one is active; a reader
   *  that only sees availability cannot say which engine served it. False for
   *  every runner of a capability nothing can serve. */
  active: boolean;
}

export interface AiLoadedModel {
  model: string;
  capability: string;
  runner: string;
  /** venv | starting | downloading | loading | ready | error */
  state: string;
  detail: string | null;
  error: string | null;
  /** RSS of the worker process (`worker_base.resident_bytes`, so a runner's own
   *  framework probe can raise it above the kernel's RSS). Not the model's size
   *  — see SPEC AI-8. It LEADS a status-bar model row since D600: `1.7 GB now
   *  (24 GB held)`. */
  residentBytes: number | null;
  /** A LOWER BOUND on what the worker process is holding RIGHT NOW —
   *  `max(phys_footprint, resident_size)` on macOS, RSS elsewhere (D597, and
   *  `worker_base.os_footprint_bytes`, whose docstring owns the argument).
   *  Neither counter is a superset of the other: the Metal pool is charged to
   *  `phys_footprint` and never appears in RSS (a live FLUX worker read 172 MB
   *  of RSS against 23 GB of dirty IOAccelerator regions), while
   *  `phys_footprint` excludes clean file-backed pages that RSS counts, so an
   *  mmap-heavy runner has the SMALLER footprint of the two. The status-bar row
   *  applies the same max again against `residentBytes` above, and omits the
   *  parenthetical when the two coincide. Null where no counter could be read at
   *  all — which must stay null, since a row cannot invent a held figure. */
  osFootprintBytes: number | null;
  /** What this model actually COSTS on this machine, in bytes — the primary
   *  figure on a status-bar row, colour-coded against
   *  `AiRuntime.memoryCeilingBytes` (D594). Straight from
   *  `fused_render/ai/fit.footprint_bytes`, so it is the SAME ladder and the
   *  same number the AI Models page's fit badge shows, never a second
   *  estimate. NULL when nothing is measured and nothing is declared — in
   *  which case the row falls back to `residentBytes` alone, uncoloured,
   *  rather than colouring a guess or printing 0. */
  footprintBytes: number | null;
  /** Which rung of the ladder answered — the SAME vocabulary `AiFitVerdict`
   *  established (SPEC AI-16, AI-16c, D497), deliberately reused rather than
   *  reinvented: "measured" is stated as fact, "declared" and "download" are
   *  hedges. Null exactly when `footprintBytes` is. */
  footprintBasis: "measured" | "declared" | "download" | null;
  /** "cuda" | "mps" | "cpu" — where the weights actually landed, as the worker
   *  reported it. Null from a runner that does not say. The page shows it
   *  because a model answering at a few words a second on a CPU is working
   *  perfectly and looks broken, and this is the whole explanation. */
  device: string | null;
  loadedAt: number | null;
  startedAt: number;
  /** The download-manager row for this model's bring-up. */
  jobId: string;
  /** Seconds since anything last used this worker (AI-13). */
  idleSeconds: number;
  /** Seconds until the reaper unloads it, or null when the idle window is
   *  disabled — never a number that would draw a countdown that never
   *  reaches zero. */
  unloadsInSeconds: number | null;
}

/** A weights-only fetch in flight: on disk, not in memory. The BYTES live in the
 *  job row (`jobId`); this only says the pull is still running — which is what
 *  keeps a Discover card from claiming "✓ downloaded" the moment it was asked. */
export interface AiDownload {
  model: string;
  capability: string;
  jobId: string;
  startedAt: number;
}

/** One capability stuck in `ModelSlotConflict` — the swap loop caught, or a
 *  capability held by an explicit resolve. What the Models dock's conflict
 *  row and the actionable notification both read to draw "Keep A / Keep B /
 *  Stop both" (or, once `held`, "Held for A — Release"). */
export interface AiConflict {
  capability: string;
  /** Ordered distinct models seen contending for the slot — grows as more
   *  callers try while the conflict stands, so this can run past two. */
  models: string[];
  /** The model actually resident right now, or null when the capability is
   *  held empty (a resolve with `keep: null`). */
  resident: string | null;
  /** Epoch seconds the conflict started standing. */
  since: number;
  /** True once the user has resolved it (`resolveModelConflict`) rather than
   *  the supervisor having caught the swap loop on its own. */
  held: boolean;
  /** Each contending model's own requester label — "Notes app",
   *  "shell:playground", a page's own path — keyed by model id, same as
   *  `supervisor.describe()`'s own `requesters` dict. A model this page never
   *  names here was asked for by nobody the supervisor could identify (an
   *  anonymous caller). */
  requesters?: Record<string, string>;
}

export interface AiRuntime {
  runners: AiRunner[];
  loaded: AiLoadedModel[];
  downloading: AiDownload[];
  /** Capabilities currently stuck in a model-slot conflict — empty in the
   *  overwhelmingly common case where nothing is fighting over a slot. */
  conflicts: AiConflict[];
  totalResidentBytes: number | null;
  /** What a model has to fit under on THIS machine, in bytes — the Apple
   *  Silicon wired limit where it applies, total physical RAM otherwise, and
   *  NULL when neither can be read (D594). Carried once, not per row, because
   *  it is a per-machine constant. Null is not zero: with no ceiling there is
   *  nothing to colour a footprint against, and the row shows its figure
   *  uncoloured rather than assuming a denominator. */
  memoryCeilingBytes: number | null;
}

export function getAiRuntime(): Promise<AiRuntime> {
  return getJson<AiRuntime>("/api/ai/runtime");
}

/** Will this model sit comfortably on THIS machine — the server's judgement,
 *  widened from a bare verdict string to an object (SPEC AI-16, AI-16c, D497)
 *  so the page can tell a MEASURED answer apart from a guess. `basis`:
 *
 *  - "measured" — this model actually RAN here, and `footprintBytes` is what
 *    it cost at its peak (`fused_render/ai/footprints.py`). Worded on the
 *    page as a FACT ("Ran here, tight (28 GB)"), never as a hedge.
 *  - "declared" — a curator's optional `resident_gb` estimate.
 *  - "download" — nothing better is known; `footprintBytes` is the download's
 *    own `size_gb`, exactly what `fit` meant before this shape existed.
 *
 *  `footprintBytes` is the figure the verdict was judged against, in bytes —
 *  not necessarily `size_gb` scaled, since a "measured" or "declared" figure
 *  can differ from the download entirely (LTX-2.3's `low_memory=True` peak is
 *  one stage of a two-repo download). */
export interface AiFitVerdict {
  verdict: "easy" | "tight" | "no";
  basis: "measured" | "declared" | "download";
  footprintBytes: number;
  /** 0-100, SPEC AI-19: the continuous Gaussian fit score `verdict` is now
   *  DERIVED from — 100 at or under a comfortable utilization, easing down
   *  smoothly past it, 0 once the footprint exceeds the selected pool
   *  outright. Optional so an object built by hand (a test literal, an
   *  older cached response shape) does not have to carry it. */
  score?: number;
  /** How the footprint would run, over whichever pool (VRAM, a combined
   *  VRAM+RAM offload budget, or system RAM) it was judged against — SPEC
   *  AI-19 item 6. `"gpu"` also covers Apple Silicon's unified memory and a
   *  non-Apple unified-memory APU, both of which draw from system RAM
   *  rather than a separate VRAM carveout. Optional for the same reason
   *  `score` is. */
  runMode?: "gpu" | "cpu-offload" | "cpu-only";
}

/** A tok/s speed estimate for a TEXT GENERATION catalog entry, with its own
 *  basis — SPEC AI-21. `null` when even the weight size is unknown (no
 *  `size_gb`, no `params`), mirroring `AiFitVerdict`'s own "unknown is a
 *  dash, never a guess" contract. Server-side only for `text-generation`
 *  entries (`ai_runtime.describe_catalog`) — the formula is a tok/s figure,
 *  and every OTHER capability reports a differently-shaped throughput metric
 *  (`secondsPerStep`, `realtimeFactor`, `textsPerSecond`), so this field is
 *  always `null` there rather than a number under a misleading unit. */
export interface AiSpeedEstimate {
  tokensPerSecond: number;
  /** `"bandwidth"` when this machine's cached hardware reported a real
   *  memory-bandwidth figure for its device; `"backend-constant"` when it
   *  fell back to a flat per-backend guess (`bandwidthGbS` is then `null`). */
  method: "bandwidth" | "backend-constant";
  /** Which backend bucket this machine was judged as — inferred from cached
   *  hardware/platform, not from the runner that will actually load this
   *  specific model (no caller threads one through yet). */
  backend: "cuda" | "metal-mlx" | "metal-other" | "rocm" | "sycl" | "cpu-arm" | "cpu-x86";
  /** The bandwidth figure actually used, or `null` on the `backend-constant`
   *  path. */
  bandwidthGbS: number | null;
  /** The context length this whole family of estimates assumes — the SAME
   *  constant `fit.py`'s own KV-cache term uses (8192), stated here because
   *  this formula does not otherwise model context-length pressure at all. */
  contextTokens: number;
  /** Whether this machine's own measured benchmark history adjusted the raw
   *  formula. */
  calibrated: boolean;
  calibrationFactor: number | null;
}

/** One curated suggestion. Deliberately says nothing about whether you HAVE it:
 *  the server's catalog is the curation, and what is on this disk is the cache
 *  listing's answer — joined by the page so both tabs mean one thing by it. */
export interface AiCatalogModel {
  id: string;
  /** The repo id whose cache folder holds this model — equal to `id` for every
   *  entry but a llama.cpp one, whose curated id is the GGUF's bare FILENAME so
   *  that one repo's several quantizations can be curated separately
   *  (`formats.GGUF_RECIPES`, server side).
   *
   *  **Read this, not `id`, against anything keyed by repo id** — above all the
   *  Local tab's `diskCards` map, built from `/api/ai-models`. Matching on `id`
   *  there could never hit for a filename-keyed entry, so a finished
   *  `LFM2.5-1.2B-Instruct-Q4_K_M.gguf` stayed "recommended" and kept its
   *  Download button beside the very disk card its own bytes had produced.
   *  `downloaded` is NOT the substitute: it is the server's verdict at scan
   *  time, and `mergeSections` deliberately answers on-disk from the page's own
   *  walk instead so one page cannot hold two definitions of it. This field is
   *  the missing IDENTITY, which is a different question from the verdict.
   *
   *  Optional only because an older server does not send it; fall back to `id`,
   *  which is correct for every entry that is not filename-keyed. */
  repo?: string;
  label: string;
  /** The short human name the Playground sidebar shows — the model without its
   *  quantization/engine qualifier. A curated field beside `label`, never a
   *  stripped copy of it (catalog.py states why); absent on a cached entry,
   *  where the fallback is `label`. */
  nickname?: string | null;
  /** Parameter count as the publisher states it ("4B", "8B (~1B active)") —
   *  a curated string, never parsed out of the repo id (catalog.py's AI-2c
   *  rule). Absent on cached entries and anywhere nobody wrote one. */
  params?: string | null;
  /** The quantization scheme by its own name ("OptiQ 4-bit", "GGUF Q4_K_M").
   *  Absent where no honest short name exists — the header omits the line
   *  rather than inventing one. */
  quantization?: string | null;
  /** Curated per-model generation hints (catalog.py): `steps` is the denoise
   *  count the model was benchmarked at; `width`/`height` are its native
   *  render size; `guidance` is the CFG scale that suits it — real
   *  classifier-free guidance for an ordinary model, a distilled guidance
   *  embedding for a guidance-distilled one, so the right number varies
   *  wildly by model and cannot be guessed client-side. Each field is
   *  independently optional — a curator may know a model's steps without
   *  knowing its native resolution, say. Absent entirely on cached entries
   *  and on models nobody has measured; the consumer keeps the server's
   *  default then. */
  defaults?: {
    steps?: number;
    width?: number;
    height?: number;
    guidance?: number;
  } | null;
  /** Will this model sit comfortably on THIS machine — see `AiFitVerdict`.
   *  Null when nothing is known at all (no size, no measurement, no curator
   *  estimate) — the same "unknown is a dash, never a guess" rule `size_gb`
   *  follows. */
  fit?: AiFitVerdict | null;
  /** A tok/s speed estimate — see `AiSpeedEstimate`. Only ever non-null on a
   *  `text-generation` entry; `null` on every other capability and wherever
   *  the weight size itself is unknown. Optional so an older cached response
   *  shape (a test literal, a stale client) does not have to carry it. */
  speedEstimate?: AiSpeedEstimate | null;
  /** The download in GB, or null when nobody has measured it — shown as "—"
   *  rather than as a number someone would plan a multi-GB fetch around. */
  size_gb: number | null;
  /** A curator's optional estimate of this model's RESIDENT footprint in GB —
   *  additive, in the shape `recommended`/`acceptsImage` already established
   *  (SPEC AI-11i/AI-11j): a curator MAY answer, and absence falls through
   *  `fit`'s ladder to `size_gb` rather than meaning anything. Never present
   *  on a cached entry — nobody has curated a repo the user found themselves,
   *  same reason `note` is null there. */
  resident_gb?: number | null;
  /** A curated text row's own reply budget, where it needs more than the
   *  usual one (catalog.py `max_output`): a model that always reasons before
   *  answering (Muse Glimmer) spends that budget on thinking first. The
   *  Playground starts its Max tokens there. Absent everywhere else. */
  max_output?: number | null;
  /** Why you would or would not pick this one. Null on a CACHED entry: nobody
   *  wrote a note for a repo the user found themselves, and null says so where
   *  prose generated from a repo id would claim otherwise. */
  note: string | null;
  /** Which half of the payload this came from (D323). "curated" is the
   *  hand-maintained shortlist; "cached" is a repo found on this disk that the
   *  curation has never heard of — downloaded from the Discover tab's Hub
   *  search, and previously invisible to every picker in the app.
   *
   *  The Discover tab's "Suggested models" grid renders the CURATED half only:
   *  the Local tab is already the answer to "what is on my disk", and the same
   *  repo in both grids would read as two different things. */
  source: "curated" | "cached" | "apple";
  /** Whether it is on this disk. Always true for a cached entry; on a curated
   *  one it is what the checkmark means. */
  downloaded: boolean;
  /** Whether a worker is holding it RIGHT NOW — read live from the supervisor,
   *  unlike `downloaded`, which comes from a memoised disk scan. */
  loaded: boolean;
  /** Whether the curation marks this as a first thing to TRY (D425) — a
   *  per-model flag on the wire, unrelated to the Local tab's
   *  `MergedSection.recommended`, which is that page's own name for "curated
   *  and not on this disk".
   *
   *  The Playground sidebar is the only surface that filters on it (models
   *  recommended OR already on the disk); every other picker reads the whole
   *  list, because "what could I have" and "what should I try first" are
   *  different questions asked by different people. Always false on a cached
   *  entry — a recommendation is a person's mark, and nobody made one about a
   *  repo the user found themselves. NOT the default: `default` is still the
   *  smallest entry and owes nothing to this flag. */
  recommended: boolean;
  /** Can this model be handed a BASE IMAGE to edit rather than only a prompt
   *  (AI-9f)? The server's own answer, computed per entry from the resolved
   *  ENGINE (only mflux honours `image`) and then from the model's own edit
   *  variant — the same two gates `/api/ai/image` refuses with, so a picker
   *  that draws an attach affordance off this cannot offer a request the
   *  route would 400. False on every non-image capability, and optional on
   *  the wire only because an older server does not send it. */
  acceptsImage?: boolean;
  /** Can this model be handed image PATHS to embed (SPEC §40)? The embeddings
   *  half of `acceptsImage`: a dual encoder (SigLIP, CLIP) has a vision tower
   *  and a joint space, so a photo and a sentence are comparable; a prose
   *  encoder has one tower and handing it pixels embeds nothing. The server's
   *  own answer, computed from the cached checkpoint's `model_type` — false on
   *  every non-embeddings capability, and false for a model not on this disk
   *  yet, because an affordance whose request then 400s is worse than a missing
   *  one. Optional on the wire only because an older server does not send it. */
  acceptsPaths?: boolean;
  /** Vision models only (`image-to-text`, SPEC AI-33): which `fused.ai.vision`
   *  tasks this model answers — `caption`, `query`, `detect`, `point`. */
  tasks?: string[];
  /** Finer than `acceptsPaths`: may those paths be SOUND files (wav, mp3,
   *  flac, ogg; m4a/aac/opus with ffmpeg on PATH), and may they be VIDEOS
   *  (mp4, mov, mkv, webm, …)? True today only for EmbeddingGemma 2, which has
   *  an audio tower beside its vision tower and embeds all of it into the one
   *  space its texts land in. Same fail-closed rule as `acceptsPaths`: false
   *  for a model not on this disk yet, and false on every non-embeddings
   *  capability. Optional on the wire because an older server does not send
   *  them. */
  acceptsAudio?: boolean;
  acceptsVideo?: boolean;
  /** Which retrieval prompt scheme this model wants — `"bge"`, `"e5"`,
   *  `"nomic"`, … — or **null when it has none**, which is the case for every
   *  dual encoder and for any repo whose convention the server does not
   *  recognise.
   *
   *  Null is the signal, not a missing field: a retrieval encoder instructs a
   *  question and a passage differently (`kind: "query" | "document"`), and a
   *  model with no convention refuses `kind` at the route because it would
   *  change nothing about the vectors. So a control drawn off the truthiness of
   *  this field and the route's own refusal are keyed on the same fact. */
  promptScheme?: string | null;
  /** Orthogonal capability tags — `"tool-use"` / `"vision"` (SPEC AI-28) — ON
   *  TOP OF `capability`, never a replacement for it: a model can be
   *  `text-generation` AND carry either or both tags. `"tool-use"` comes off a
   *  known-family allowlist (`registry.TOOL_USE_FAMILIES` — Qwen3, Qwen2.5,
   *  Command R, Hermes, Llama 3/Mistral instruct, Gemma 3/4 `-it`), never a
   *  regex over the repo id. `"vision"` restates the same fact `acceptsImage`
   *  already gates on for a `text-generation` row (a cached checkpoint's own
   *  `has_vision_tower`, or `hub_metadata`'s pre-download reading when nothing
   *  is cached yet) as a tag rather than a permission. Always an array — empty
   *  rather than absent when neither applies, and always `[]` on every
   *  non-`text-generation` capability, so a consumer can test membership
   *  (`tags?.includes("tool-use")`). Optional, matching every other field
   *  added to this interface (`score`/`runMode`/`speedEstimate`): a stale
   *  client, a test literal, or an older cached response shape does not have
   *  to carry it. */
  tags?: string[];
  /** Which end-user use cases this text model suits (SPEC AI-28b): any of
   *  `"writing"`, `"coding"`, `"reasoning"`. Curated by hand on a curated row,
   *  a name heuristic (`registry.use_cases`) on a cached one; `[]` on every
   *  non-text capability. Optional for an older payload. */
  useCases?: string[];
  voiceMode?: "preset" | "clone" | "design";
  /** False for a preset model with no style line (Kokoro): the server refuses an
   *  `instruct` for it, so the speech stage must not offer or send one. Absent
   *  means true. */
  instructable?: boolean;
  voices?: string[];
  languages?: string[];
}

export interface AiCatalogCapability {
  capability: string;
  runner: string | null;
  /** The backend in words — "MLX LM (Apple Silicon)", "Diffusers (CUDA)".
   *  One capability can have more than one runner (text generation has three
   *  since D416), so which one this machine resolved is worth naming. */
  runnerLabel: string | null;
  /** The same, without the platform qualifier — what the Discover heading
   *  shows ("via MLX Whisper"). That caption says which backend these
   *  suggestions belong to, not which backend to pick. */
  runnerShortLabel: string | null;
  /** What using that backend is LIKE, when there is something worth saying —
   *  the CPU-speed warning on the CPU torch rows. A standing fact about the runner, not a
   *  claim about this machine: the device a model actually got is on the loaded
   *  card, and is not knowable until one has run. */
  runnerNote: string | null;
  available: boolean;
  reason: string | null;
  default: string | null;
  models: AiCatalogModel[];
  /** The resolved video engine's own request shape — the frame grid, the
   *  canvas default and the step default (`registry.VideoTraits`, server
   *  side). `null` for every capability but video generation: it is the
   *  first (only) one whose request shape varies by which runner resolved
   *  (`ltx-video`'s `1 + 8n` frames at 704×480/8 steps; the dropped
   *  `h3-video` used `5 + 17n` at 864×480/20), so the Playground's
   *  frame/canvas/step sliders read this rather than a hardcoded grid — a
   *  slider that
   *  disagreed with the server would snap on every render and land off by
   *  up to half its own travel. */
  videoTraits: {
    framesBase: number;
    framesStep: number;
    minFrames: number;
    maxFrames: number;
    defaultFrames: number;
    defaultWidth: number;
    defaultHeight: number;
    defaultSteps: number;
    /** Whether the resolved engine accepts a reference image at all
     *  (`registry.VideoTraits.supports_image`, SPEC AI-15) — so the
     *  Playground cannot offer a control the render will not honour. */
    supportsImage: boolean;
  } | null;
}

/** A model on this disk that NO capability can load, and why.
 *
 *  Deliberately NOT a row in `capabilities[].models` — every app reading that
 *  payload maps it and offers what it finds, so a row in there is a row
 *  something will try to load. This is a separate list a picker opts into
 *  showing, and the Playground shows it because "you downloaded this and it
 *  cannot run here" is a better answer than the model quietly not being in the
 *  sidebar at all. */
export interface AiUnsupportedModel {
  id: string;
  /** The repo's own name, without the owner. */
  label: string;
  size_gb: number | null;
  /** What the model does, in the Hub's vocabulary ("text to speech", "depth
   *  estimation"), or null when nothing on the repo said. */
  task: string | null;
  /** `no-runner` (a task we recognise and do not serve) or `unknown` (a
   *  pipeline tag this build has never heard of, or no evidence at all). Never
   *  `supported`: that has a capability and is in `capabilities[]`. */
  support: "no-runner" | "unknown";
  /** The sentence to print. Empty for `unknown` — an explanation we have not
   *  earned is worse than none. */
  reason: string;
}

/** One id the apple tier serves (D700): no size, no download, no version —
 *  the OS owns the weights. Drawn by a picker that opts in, never mixed into
 *  `capabilities[].models` (see `AiUnsupportedModel` for why a separate key). */
export interface AiProviderModel {
  id: string;
  capability: string;
  label: string;
  nickname: string | null;
  note: string | null;
}

/** The `provider: "apple"` tier as the catalog reports it. */
export interface AiAppleProvider {
  available: boolean;
  /** `loading` = the OS is still fetching Apple's model; a wait, not a refusal.
   *  `disabled` = on-device AI is switched off on this machine (Intel Macs). */
  state: "available" | "loading" | "unavailable" | "disabled";
  reason: string | null;
  /** False on a machine whose class rules the tier out (Linux, Intel): the
   *  reason is then not something a user can act on, so a picker stays quiet. */
  relevant: boolean;
  os: string | null;
  /** Speech needs the helper, not Apple Intelligence — it can be usable while
   *  `available` (the text model) is false. */
  speechAvailable?: boolean;
  models: AiProviderModel[];
}

/** The `provider: "local"` tier as a whole. `disabled` on an Intel Mac, where
 *  every runner is off; per-capability availability lives in `capabilities[]`. */
export interface AiLocalProvider {
  available: boolean;
  state: "available" | "disabled";
  reason: string | null;
}

export function getAiCatalog(): Promise<{
  capabilities: AiCatalogCapability[];
  /** Optional: an older server does not send it. */
  unsupported?: AiUnsupportedModel[];
  /** Optional: an older server does not send it. */
  providers?: { apple?: AiAppleProvider; local?: AiLocalProvider };
}> {
  return getJson<{
    capabilities: AiCatalogCapability[];
    unsupported?: AiUnsupportedModel[];
    providers?: { apple?: AiAppleProvider; local?: AiLocalProvider };
  }>("/api/ai/catalog");
}

export interface AiLoadStarted {
  jobId: string;
  model: string;
  state: string;
}

// Who is asking: `/load` and `/unload` tell
// the AI Models page's own Load/Unload buttons apart from every other caller
// by this header — `USER_REQUESTER` is the one reserved identity that makes
// a load/unload EXPLICIT (never refused for contention, and settles any
// standing conflict), and it is reserved for the shell's own controls: this
// page's own buttons, ModelsDock's row. Every other caller of `loadAiModel`/
// `unloadAiModel` (Playground, a future chat surface) passes its own fixed
// id instead, so a standoff between two such callers is reported as one.
export const USER_REQUESTER = "user";

function requesterHeaders(requester: string): Record<string, string> {
  const encoded = encodeURIComponent(requester);
  return { "X-Fused-Requester": encoded, "X-Fused-Requester-Label": encoded };
}

export function loadAiModel(
  model: string, capability?: string, requester?: string,
): Promise<AiLoadStarted> {
  return postJson<AiLoadStarted>("/api/ai/runtime/load", { model, capability },
    requester ? { headers: requesterHeaders(requester) } : undefined);
}

export function downloadAiModel(
  model: string, capability?: string, file?: string,
): Promise<AiLoadStarted> {
  // `file` (item A, per-variant download): names one specific GGUF variant
  // to fetch instead of whichever one the server would otherwise pick for
  // this repo. Omitted for an ordinary row-level download, which stays
  // byte-identical to the request this always sent.
  return postJson<AiLoadStarted>("/api/ai/runtime/download", { model, capability, file });
}

export function unloadAiModel(
  model: string, requester?: string,
): Promise<AiRuntime & { stopped: boolean }> {
  return postJson<AiRuntime & { stopped: boolean }>("/api/ai/runtime/unload", { model },
    requester ? { headers: requesterHeaders(requester) } : undefined);
}

/** The user's way out of a model-slot conflict
 *  (`POST /api/ai/runtime/conflicts/resolve`). `keep: "<model>"` loads it
 *  and HOLDS the slot — the loser's request-path loads keep getting
 *  `model_slot_conflict` rather than evicting it again. `keep: null` instead
 *  stops both and holds the slot empty.
 *
 *  Replies with the full runtime beside whatever `supervisor.load`/`unload`
 *  itself answers (`{jobId, model, state}` or `{capability, resident: null}`),
 *  same as `releaseModelConflict` — callers `publishAiRuntime` it directly
 *  rather than wait on a poll that may already be in flight. */
export function resolveModelConflict(
  capability: string, keep: string | null,
): Promise<AiRuntime & (AiLoadStarted | { capability: string; resident: null })> {
  return postJson<AiRuntime & (AiLoadStarted | { capability: string; resident: null })>(
    "/api/ai/runtime/conflicts/resolve", { capability, keep });
}

/** Clears a conflict/hold with no load or unload of its own — back to
 *  ordinary auto-load on the next request-path call
 *  (`POST /api/ai/runtime/conflicts/release`). Replies with the full
 *  runtime, same as `resolveModelConflict`, so callers can
 *  `publishAiRuntime` it directly rather than wait on a poll that may
 *  already be in flight. */
export function releaseModelConflict(
  capability: string,
): Promise<AiRuntime & { released: boolean }> {
  return postJson<AiRuntime & { released: boolean }>(
    "/api/ai/runtime/conflicts/release", { capability });
}

/** Stop the generation in flight on `capability`'s resident worker, WITHOUT
 *  unloading it — the weights stay, so whatever asked for this can start
 *  answering again immediately. Distinct from `unloadAiModel`, which
 *  terminates the worker process instead: that is right for "get this out of
 *  memory" but wrong for "stop what it's doing", because killing the process
 *  mid-stream does not resolve the in-flight request with a clean, readable
 *  outcome — it drops the connection, and whatever was waiting on it sees a
 *  socket error rather than a cooperative `cancelled: true`. False from the
 *  server means there was nothing to stop, which is not an error: a Stop
 *  pressed just as the last token (or the last step, or the one embed call)
 *  settled should be a no-op.
 *
 *  `playground/client.ts` wraps the same route for its own Stop button
 *  (`cancelGeneration`) — kept here too, rather than importing that module
 *  from a sibling feature, because this is the platform-level HTTP surface
 *  every other AI wrapper on this page (`unloadAiModel`, `runAiBenchmark`, …)
 *  already lives beside. */
export function cancelAiGeneration(capability?: string): Promise<{ cancelled: boolean }> {
  return postJson<{ cancelled: boolean }>("/api/ai/cancel", capability ? { capability } : {});
}

// -- AI benchmarks (/api/ai/benchmark, SPEC AI-14) ----------------------------
// One recorded benchmark run per entry, kept forever on disk — the deliberate
// opposite of the in-memory usage counters below. Where those summarise the real
// calls that happened to pass through, these are a FIXED workload somebody ran
// on purpose so that two models, or one model across two app versions, are
// legitimately comparable.
//
// **Every metric here can be null, and null means NOT MEASURED.** A runner that
// does not count its own tokens leaves `tokensPerSecond` null rather than a
// number derived from the text; a platform whose RAM the stdlib will not report
// leaves `totalMemoryBytes` null. Nothing in this payload is ever a zero
// standing in for an absence, so nothing that renders it may treat one as such.

/** The machine a run was taken on — why a number is not portable. */
export interface AiBenchmarkMachine {
  platform: string;
  arch: string;
  cpuCount: number | null;
  totalMemoryBytes: number | null;
}

/** Which fixed workload produced a run, and which VERSION of it.
 *
 *  `revision` is a comparability seam: if the prompt, token budget or canvas
 *  ever changes the server bumps it, and runs either side of the bump are not
 *  comparable. A consumer must not draw a delta across two different revisions
 *  — see `latestWithDelta` in apps/ai_models/lib/benchmark.ts.
 */
export interface AiBenchmarkWorkload {
  name: string;
  revision: number;
  /** The frozen parameters, verbatim from the server. Shape varies by
   *  capability, so it is opaque here — the run's `metrics` is what a page
   *  renders, and this is provenance to show on demand. */
  params: Record<string, unknown>;
}

/** The measured numbers. Which keys are present depends on the capability, and
 *  a present key can still be null (not measured). The PRIMARY metric per
 *  capability is decided in one place — `primaryMetric` in
 *  apps/ai_models/lib/benchmark.ts — never inferred from which keys exist. */
export interface AiBenchmarkMetrics {
  // text-generation
  tokensPerSecond?: number | null;
  ttftMs?: number | null;
  promptTokensPerSecond?: number | null;
  outputTokens?: number | null;
  // text-to-image
  secondsPerStep?: number | null;
  totalSeconds?: number | null;
  steps?: number | null;
  width?: number | null;
  height?: number | null;
  // automatic-speech-recognition
  realtimeFactor?: number | null;
  audioSeconds?: number | null;
  // embeddings
  textsPerSecond?: number | null;
  dim?: number | null;
  batch?: number | null;
}

export interface AiBenchmarkRun {
  /** uuid4 hex — what `deleteAiBenchmarks` names. */
  id: string;
  /** Epoch SECONDS (the server's clock), not ms. */
  startedAt: number;
  capability: string;
  model: string;
  /** Which backend measured it, e.g. "mlx-text" — null when resolution failed,
   *  which is one of the ways a run can be `ok: false`. */
  runner: string | null;
  /** What the weights landed on ("mps" | "cuda" | "cpu" | …), or null from a
   *  runner that does not report one. Never guessed from the platform. */
  device: string | null;
  /** The app version this was measured under. The app is part of what is being
   *  measured, so a runner upgrade that halves throughput is visible here. */
  appVersion: string;
  /** False for a run that FAILED — an OOM, a dead worker, a machine with no
   *  runner. Those are kept and shown: "this model OOMs on this laptop" is a
   *  result. `metrics` is then empty rather than a dict of nulls. */
  ok: boolean;
  error: string | null;
  /** Seconds to make the model resident, or null when it already was. Null is
   *  not zero: a warm run did not load anything. */
  loadSeconds: number | null;
  /** Resident bytes sampled from the worker AFTER the run — a resident figure,
   *  not a continuously-sampled peak (see ai/benchmark.py). Null from a runner
   *  that does not report memory. */
  peakResidentBytes: number | null;
  machine: AiBenchmarkMachine;
  workload: AiBenchmarkWorkload;
  metrics: AiBenchmarkMetrics;
}

export interface AiBenchmarkHistory {
  /** Oldest first — append order IS the chart's x axis. */
  runs: AiBenchmarkRun[];
  /** THIS machine, as it is now. Travels with the history rather than only on
   *  each run, because the page has to caption the comparison before it has
   *  drawn a single run. */
  machine: AiBenchmarkMachine;
  /** Exactly `benchmark.WORKLOADS`' keys (server side) — the capabilities a
   *  Run press can actually measure, narrower than the registry's full
   *  capability list. Video generation is the first capability this omits
   *  (`benchmark.NO_WORKLOAD_YET`): a real workload would be a multi-GB,
   *  minutes-long render behind every press. The Benchmark tab filters its
   *  capability selector to this set rather than hardcoding the gap, so a
   *  future workload lights the section up with no frontend change. */
  workloadCapabilities: string[];
  /** The FIXED workload each of `workloadCapabilities` actually runs, keyed
   *  by capability — same shape as a RUN's own `workload` block
   *  (`AiBenchmarkWorkload`, above), because the server builds both from the
   *  identical `Workload.as_dict()` (D483). This is what lets the Benchmark
   *  tab say WHAT a run measures (128 greedy-decoded tokens, a 30-second
   *  tone, …) as server fact rather than a frontend copy of
   *  `ai/benchmark.py`'s `WORKLOADS` table that could silently drift from
   *  it. */
  workloads: Record<string, AiBenchmarkWorkload>;
}

export function getAiBenchmarks(opts?: { signal?: AbortSignal }): Promise<AiBenchmarkHistory> {
  return getJson<AiBenchmarkHistory>("/api/ai/benchmark", opts);
}

/** Run one benchmark. **Resolves in MINUTES** — the request is held open for
 *  the whole run, exactly as `/api/ai/image` is.
 *
 *  **There is no job id and no download-manager row**, deliberately: a
 *  benchmark's row would share the title-keyed job namespace with the load row
 *  `supervisor.load` already opens for the same model and shadow it. Show your
 *  own in-progress state for the duration; through a COLD run the load's own row
 *  appears in the manager with real byte counts, which is the progress that was
 *  always worth watching.
 *
 *  A run that failed still resolves, with `run.ok === false` — that is a result
 *  and belongs in the history. A run STOPPED from outside resolves with **no
 *  `run`** and `cancelled: true`: nothing was measured, so there is nothing to
 *  add. Read `run` for presence; never pattern-match on
 *  `run.error === "cancelled"`, which is what drew a phantom "Failed — cancelled"
 *  entry that outlived the click. Only a rejected REQUEST rejects. */
export function runAiBenchmark(
  model: string,
  capability: string,
): Promise<{ run?: AiBenchmarkRun; cancelled?: boolean }> {
  return postJson<{ run?: AiBenchmarkRun; cancelled?: boolean }>(
    "/api/ai/benchmark",
    { model, capability },
  );
}

/** Forget runs by id, answering with the fresh history so the caller swaps in
 *  state it just re-read rather than patching rows it hopes are still true. */
export function deleteAiBenchmarks(
  ids: string[],
): Promise<AiBenchmarkHistory & { removed: number }> {
  return postJson<AiBenchmarkHistory & { removed: number }>("/api/ai/benchmark/delete", { ids });
}

// -- AI usage (GET /api/ai/metrics, SPEC AI-12) -------------------------------
// What `/api/ai` has generated in THIS server process: both tiers, in memory,
// gone on restart. `since` is what keeps that honest — every number here is
// "since the server started", never "today".

/** The counters, wherever they are counted: a bucket, the window, a model's
 *  row, a tier, or the whole process. */
export interface AiUsageCounts {
  /** Completions that reached a terminal frame. A cancelled local generation
   *  counts (it produced tokens); a call that failed or was abandoned
   *  mid-stream does not (nothing ever said how many tokens it made). */
  completions: number;
  /** Null means NOT REPORTED, never zero: a local worker counts what it
   *  generated and says nothing about the prompt it read (SPEC AI-3), so a row
   *  showing "0 read" for a local model would be inventing a fact. */
  input_tokens: number | null;
  output_tokens: number;
  /** Calls that reached for a model and got nothing back. NOT completions —
   *  and not malformed requests either, which never reached a model. */
  failures: number;
  /** Seconds the models spent generating, as the tiers themselves reported.
   *  Null when nothing in this row was timed. */
  seconds: number | null;
  /** `seconds` divided into the tokens that were TIMED — not into every token,
   *  since a cancelled generation reports tokens and no duration. Null when
   *  nothing was timed. */
  tokens_per_second: number | null;
}

/** One `bucket_seconds`-wide column of the graph. `t` is the bucket's START, in
 *  epoch SECONDS (not ms — it comes straight from the server's clock). */
export interface AiUsageBucket extends AiUsageCounts {
  t: number;
}

export interface AiUsageModel extends AiUsageCounts {
  /** The RESOLVED model id — "claude-opus-5", not the "opus" alias a caller may
   *  have sent — or "other models", the overflow row past the server's cap. */
  model: string;
  /** Which half served it — null on the "other models" overflow row, which is a
   *  mixture by construction and cannot claim either. */
  tier: AiUsageTier | null;
}

/** Which half of `/api/ai` served it, on the `/`-in-the-id seam AI-1 dispatches
 *  on — the server's own answer, not a guess made from the string here. */
export type AiUsageTier = "claude" | "local";

export interface AiUsage {
  /** When this process started counting, epoch seconds. */
  since: number;
  /** The server's clock when it answered — the right end of the axis. Used
   *  instead of Date.now() so a bucket never plots into the future. */
  now: number;
  bucket_seconds: number;
  /** The window actually served, after the server clamped what was asked. */
  window_minutes: number;
  /** How far back the store can ever answer, whatever `minutes` asks for. */
  retention_minutes: number;
  /** When the last completion landed, epoch seconds — null if none ever has.
   *  What tells "quiet for a while" from "never used". */
  last_completion_at: number | null;
  /** Since `since`. */
  totals: AiUsageCounts;
  /** The `window_minutes` the buckets cover. */
  window: AiUsageCounts;
  /** Since `since`, split by tier. Both keys are always present. */
  tiers: Record<AiUsageTier, AiUsageCounts>;
  /** Failures since `since`, by kind ("timeout", "ai_unavailable",
   *  "ai_error", "model_loading"), commonest first. "3 failed" and "3 timed
   *  out" send a user to different places. */
  failure_types: { type: string; count: number }[];
  /** Biggest generator first. */
  models: AiUsageModel[];
  /** Dense and oldest-first: every bucket in the window, zeros included, so a
   *  gap in traffic draws as a gap. Short of the full window only while the
   *  process is younger than it — nothing is emitted for time before counting
   *  began. */
  buckets: AiUsageBucket[];
}

export function getAiUsage(minutes: number, opts?: { signal?: AbortSignal }): Promise<AiUsage> {
  return getJson<AiUsage>("/api/ai/metrics?minutes=" + encodeURIComponent(String(minutes)), opts);
}

// -- Git repos (GET /api/git-repos) -------------------------------------------
// Git repositories on this machine, for the Explorer homepage's "Repos" tab.
// One entry per repo root, in path order; `path` is ready to pass straight to
// navigate(path, {isDir:true}).
//
// `indexed` is the state the tab has to distinguish: the list is derived from
// the file index, so a machine whose first scan has not finished yet is NOT the
// same as a machine with no repos, and `scanning` says whether one is in flight.
// Both come from the same vocabulary /api/index/status uses.
//
// `stale` means "this list may be out of date, reindexing" — a scan is running, or
// the index was built under older rules. It is NOT an error and NOT a reason to
// hide the list: an index is always slightly behind the filesystem, so a stale
// answer is the normal one. The server serves rows whenever it has them and only
// reports `indexed: false` when it genuinely cannot answer, in which case `reason`
// says which way ("no-index": nothing has ever been built; "outdated": the index
// predates repo detection, so its zero rows are not an answer).
export interface GitRepo {
  path: string;
}

export interface GitRepos {
  indexed: boolean;
  scanning: boolean;
  stale: boolean;
  reason?: "no-index" | "outdated" | null;
  repos: GitRepo[];
}

export function getGitRepos(): Promise<GitRepos> {
  return getJson<GitRepos>("/api/git-repos");
}

// -- Git snapshot (GET /api/git/snapshot) -------------------------------------
// The app folder enclosing `path`, materialised at `sha` (fused_render/server/
// routers/git_snapshot.py). Backs the shell's `_snapshot=<sha>` URL state: the
// explorer resolves this once per selection (and once per fresh load that
// already carries the param) to learn `app_dir` — the live folder the carry
// rule (platform/lib/snapshot-param.ts) is scoped to — and `entry`/`dir` for
// whatever needs to open the extracted tree directly.
export interface GitSnapshot {
  ok: boolean;
  dir: string;
  entry: string | null;
  app_dir: string;
}

export function getGitSnapshot(path: string, sha: string): Promise<GitSnapshot> {
  return getJson<GitSnapshot>(
    `/api/git/snapshot?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(sha)}`,
  );
}

// The cheap, sha-less sibling: does an app folder enclose `path` at all — the
// same fail-closed probe templates/git/template.html's own `probeAppFolder()`
// calls before offering its preview eye (D767 / review finding B4). Backs
// AppVersionPicker's own gate: the picker renders only once this resolves ok.
export interface GitAppFolder {
  ok: boolean;
  app_dir: string;
}

export function getGitAppFolder(path: string): Promise<GitAppFolder> {
  return getJson<GitAppFolder>(
    `/api/git/app-folder?path=${encodeURIComponent(path)}`,
  );
}

// A bounded, recent-first log for the app folder enclosing `path` — the
// version picker's own list. Deliberately smaller than the git template's own
// reader: a label per commit, not a diff.
export interface GitCommit {
  sha: string;
  short: string;
  subject: string;
  author: string;
  when: number;
}

export interface GitCommits {
  ok: boolean;
  commits: GitCommit[];
  has_more: boolean;
  // ALL commits reachable from HEAD touching the app folder, not just the
  // ones `limit` let through — the version picker needs this to label its
  // newest row `v<total>` correctly even when the list is capped.
  total: number;
}

/** The Claude rail's Git section (routers/git_rail.py): the branch and the
 *  last three commits for a page's folder or file, and how far HEAD stands
 *  from the remote's default branch as last fetched. */
export interface RailGitRepo {
  root: string;
  branch: string | null;
  /** An `origin` remote is configured. */
  has_remote: boolean;
  /** Null until known: no remote, or a clone with no recorded symref (the
   *  Check resolves it). */
  default_branch: string | null;
  ahead: number | null;
  behind: number | null;
  /** Against the branch's own upstream (`@{u}`): what a push / pull would
   *  move (the rail Git door's dots). Null with no upstream or a detached
   *  HEAD; absent from an older server. */
  upstream?: { ahead: number; behind: number } | null;
  /** Files staged and unmerged paths (`git status`): the explorer Git mode's
   *  dot. `{ unknown: true }` when the read timed out (a huge or busy repo:
   *  no dot); null when git could not read the status; absent from an older
   *  server. */
  index?: { staged: number; conflicts: number } | { unknown: true } | null;
  /** A copy of someone else's app (contrib §17.8): the Git pane routes its
   *  push / pull, so the rail card offers neither. Absent from an older server. */
  guarded?: boolean;
  commits: GitCommit[];
}

export interface RailGit {
  ok: boolean;
  /** Null: the path is in no repository. */
  repo: RailGitRepo | null;
}

/** `limit`: how many commits (server default 3, capped at 100). */
export function getRailGit(path: string, limit?: number): Promise<RailGit> {
  const n = limit === undefined ? "" : `&limit=${limit}`;
  return getJson<RailGit>(`/api/git/rail?path=${encodeURIComponent(path)}${n}`);
}

// SHARED READS: the window's rail (shell/claude-rail/rail-git) and the
// explorer's Git mode dot (apps/explorer/lib/git-mode-dot) read the same path
// on the same beats (mount, tab back in view). A read of a path joins one
// already in flight, or one answered within RAIL_GIT_SHARE_MS, that asked for
// at least as many commits — two identical reads cost one git run. A rail
// check / push / pull drops the path's entry, so the read after it is fresh.
const RAIL_GIT_SHARE_MS = 2000;
const railGitReads = new Map<string, { limit: number; at: number | null; p: Promise<RailGit> }>();
const railGitKey = (path: string) => path.replace(/\/+$/, "") || "/";

/** Tests: forget every shared read. */
export function resetRailGitReadsForTests(): void {
  railGitReads.clear();
}

/** `getRailGit`, shared as above. `fresh` skips any earlier read (a caller
 *  that knows the repository just moved) and leaves its own for the next.
 *  `live` joins a read still in flight but never reuses an answered one (a
 *  tab back in view: the repository may have moved while it was away). */
export function readRailGit(
  path: string,
  limit: number,
  opts: { fresh?: boolean; live?: boolean } = {},
): Promise<RailGit> {
  const key = railGitKey(path);
  const hit = railGitReads.get(key);
  if (
    !opts.fresh &&
    hit &&
    hit.limit >= limit &&
    (hit.at === null || (!opts.live && performance.now() - hit.at < RAIL_GIT_SHARE_MS))
  ) {
    return hit.p;
  }
  const entry: { limit: number; at: number | null; p: Promise<RailGit> } = {
    limit,
    at: null,
    p: getRailGit(path, limit),
  };
  railGitReads.set(key, entry);
  entry.p.then(
    () => {
      entry.at = performance.now();
      setTimeout(() => {
        if (railGitReads.get(key) === entry) railGitReads.delete(key);
      }, RAIL_GIT_SHARE_MS);
    },
    () => {
      if (railGitReads.get(key) === entry) railGitReads.delete(key);
    },
  );
  return entry.p;
}

/** The rail's "Check for updates": git_upstream's own bounded check, then the
 *  fresh counts. `checked` is false when no fetch landed inside its wait
 *  (no remote, unreachable, another check holding the slot, still running). */
export function postRailGitCheck(path: string, limit?: number): Promise<RailGit & { checked: boolean }> {
  railGitReads.delete(railGitKey(path));
  return mutateJson<RailGit & { checked: boolean }>("POST", "/api/git/rail/check", limit === undefined ? { path } : { path, limit });
}

export type RailGitSyncOp = "push" | "pull";

/** The Git view's own push / pull (templates/git/ops.py), as its answer. */
export interface RailGitSyncResult {
  ok: boolean;
  op?: RailGitSyncOp;
  detail?: string;
  reason?: string;
  message?: string;
}

/** The rail Git card's Send / Get latest: the pane's op, then the fresh counts.
 *  A refusal is `result.ok === false` with its sentence, not a thrown error. */
export function postRailGitSync(
  path: string,
  op: RailGitSyncOp,
  limit?: number,
): Promise<RailGit & { result: RailGitSyncResult }> {
  railGitReads.delete(railGitKey(path));
  return mutateJson<RailGit & { result: RailGitSyncResult }>(
    "POST",
    "/api/git/rail/sync",
    limit === undefined ? { path, op } : { path, op, limit },
  );
}

export function getGitCommits(path: string, limit = 30): Promise<GitCommits> {
  return getJson<GitCommits>(
    `/api/git/commits?path=${encodeURIComponent(path)}&limit=${limit}`,
  );
}

// -- AI completion (POST /api/ai) ---------------------------------------------
// The fused.ai relay: one non-streaming completion through the server's warm
// Claude Code CLI instance (server/ai.py). The shell uses this for small
// utility completions (e.g. naming a new app from its prompt on Home), not for
// anything conversational.
//
// `model` is a full id or a short alias ("haiku"); omitted, the relay uses its
// own default, haiku — the right size for these utility calls. It never follows
// the user's chat model.
//
// `opts.signal` lets a caller with a deadline stop waiting for the answer.
export function aiComplete(
  prompt: string,
  systemPrompt?: string,
  model?: string,
  opts?: { signal?: AbortSignal },
): Promise<string> {
  return postJson<{ ok: boolean; result: { text: string } }>(
    "/api/ai",
    {
      prompt,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(model ? { model } : {}),
    },
    opts?.signal ? { signal: opts.signal } : undefined,
  ).then((r) => r.result.text);
}

// -- Scheduled Claude messages (/api/schedule) --------------------------------
// A durable list of "send this prompt to this target at this time", fired by the
// server's own loop (fused_render/schedule.py) so a scheduled turn runs in the
// app's environment rather than a cron job's. `state` is the whole story of one
// entry: `pending` until due, then `sent` (with `run_id`), or `missed` when the
// app was not running between the due time and the catch-up bound, or `error`
// with a reason. Terminal entries are kept — a message that did not send is
// exactly the one the user needs to be able to read afterwards.
export type ScheduledState =
  | "pending"
  | "sending"
  | "sent"
  | "missed"
  | "error"
  | "cancelled"
  // A recurring TEMPLATE — never sent itself. The server materializes its next
  // run as an ordinary `pending` entry carrying `template_id`, so a recurring
  // job appears here twice: once as the rule, once as the next concrete run.
  | "recurring";

// Structured recurrence — the server's recur.py schema, mirrored. Anchor is
// the entry's `due`: the first run, and the date every derived part (weekday,
// day-of-month, nth) is read from.
export interface RecurrenceRule {
  freq: "hour" | "day" | "week" | "month" | "year";
  interval?: number; // 1..99, default 1
  byday?: number[]; // week only; 0=Sunday
  monthly?: "day" | "nth-weekday"; // month only, default "day"
  until?: string; // "YYYY-MM-DD", local, inclusive
  count?: number; // total occurrences; exclusive with until
}

// One attachment on a scheduled task, as the store holds it. `path` is a
// task-shots resident (the server refuses anything else); `name` is the user's
// own filename; `kind` is the chat's own two-way split — a thumbnail or a 📄,
// a picture viewer or a template preview — and never the browser-only "pane"
// and "overview" kinds, which need a screen somebody was looking at.
export interface TaskAttachment {
  path: string;
  name: string;
  kind: "image" | "file";
}

export interface ScheduledMessage {
  id: string;
  target: string;
  message: string;
  due: string;
  // A Retry now's continue (`schedule.retry_after_limit`): the comeback it ran
  // ahead of. Present = a person's press, never a booked comeback.
  retry_of?: string;
  // An "Ask again" copy of the entry named (`schedule.resend`).
  resent_from?: string;
  // A typed message said again by Retry (`schedule.resay`, D1717).
  resay_of?: string;
  // The auto-retry job's own re-ask (D1717).
  auto_retry?: boolean;
  // Task-shot paths attached in the New task form (server: schedule.shots_dir()).
  // Read back so an edit — which is cancel + re-create — can re-state them.
  images?: string[];
  // The same attachments carrying the two things a path does not: the filename
  // the user recognises (a stored path is a minted timestamp) and the kind the
  // browser settled at attach time (a `.tif` was transcoded, so its extension
  // lies). The server derives this for an entry stored before the field existed,
  // so it is only ever absent on a response from an older build.
  attachments?: TaskAttachment[];
  session_id: string;
  // WHERE `session_id` came from: true only when the server LEARNED it (a
  // repeating template's first run reported the session it opened, and that id
  // was written back). Absent or false means the user supplied it — a chat
  // handoff — which is the reading an entry stored before this field existed
  // gets, and the safe one: a repeat continues a learned thread but must never
  // continue the chat it was scheduled from.
  session_learned?: boolean;
  permission_mode: string;
  // WHICH Claude the run is launched with (`--model`, an alias or a full id)
  // and how hard it thinks (`--effort`). "" on both means "pass no flag": the
  // session detects its own defaults, which is what every task did before these
  // were askable. Optional in the type because an entry stored before the
  // fields existed simply has neither.
  //
  // Read back for one reason: editing a task is cancel + re-create, so the New
  // task form has to prefill from here and send them again or the choice dies
  // on the first edit.
  model?: string;
  effort?: string;
  /** The agent the entry's runs use (D2); absent on an older server. */
  backend?: string;
  state: ScheduledState;
  created: string;
  fired: string;
  run_id: string;
  error: string;
  // `state` says whether the message was SENT; `turn` says how the session it
  // started then went. Two fields because they fail independently: a message can
  // send perfectly and its turn still die on the first tool call. "" until the
  // turn ends (and on entries stored before this field existed).
  // "unknown" = the watch ended without a verdict (the app stopped being able to
  // say). The work may well have finished; `run_id` is how to go and read it.
  turn?: "" | "ok" | "failed" | "cancelled" | "unknown";
  // The Claude Code session the turn actually ran in — filled in by the watcher,
  // and distinct from `session_id` (which is the input: resume this one, or ""
  // for a fresh one). This is the id the Inbox addresses a session by, so it is
  // what a row links to. Absent on entries stored before it existed.
  claude_session_id?: string;
  // The 5-field cron line on a `recurring` template; "" (or absent) elsewhere.
  repeats?: string;
  // The structured recurrence on a `recurring` template — the Google-Calendar
  // vocabulary cron cannot say (every 2 weeks, the second Wednesday, ends
  // after N). A template carries `repeats` OR `rule`, never both.
  rule?: RecurrenceRule;
  // On a rule template: occurrences materialized so far (drives `count` ends).
  made?: number;
  // On an occurrence: the template it was materialized from.
  template_id?: string;
  // WHO PUT THIS ENTRY IN THE LINE — "chat" for a message the project queue
  // admitted out of a composer, ABSENT for everything a person scheduled (the
  // calendar, the New task form, a repeat's occurrence).
  //
  // The chat reads exactly one thing off it, and it is the difference between
  // two states that look identical in the store: a chat-origin entry is a
  // message the reader typed into THIS box ten seconds ago and the box stays
  // open behind it, while a calendar entry aimed at this session is a run the
  // scheduler is about to start here — and a line typed over THAT is two
  // messages racing into one turn, which is what the closed composer has always
  // been there to prevent. Absent on every entry stored before the field
  // existed, which reads as "scheduled", i.e. the cautious half.
  origin?: string;
  // Skipped to the head of its folder's line (`POST /api/tasks/queue/skip`, or a
  // held answer, which is always priority). Never interrupts the run in flight.
  priority?: boolean;
  // On a follow-up into a chat that has not run yet: the QUEUED ENTRY this
  // message was typed behind (`admitQueueSend`'s `follow_of`). The entry groups
  // under that leader's task instead of minting one of its own, and takes its
  // session from whatever the leader's run opens. Absent on everything else —
  // one-offs, occurrences, and every entry stored before the field existed.
  follow_of?: string;
  // On an occurrence: this is the ONE catch-up run of a rule whose anchor was
  // already in the past when it was created. Its `due` is the LATEST slot at or
  // before the moment it was made (the anchor sets the pattern; the run that
  // goes is this morning's, not last Saturday's), so it is overdue the instant
  // it exists and goes on the next tick — the same thing a past-dated one-off
  // does. The slots it collapsed past are never materialized and never run.
  catch_up?: boolean;
  // On a `recurring` template in GET /api/schedule only: projected occurrence
  // times (UTC ISO) over the next two weeks — server-side cron math, so the
  // calendar can draw future runs without a client cron parser. Not stored.
  upcoming?: string[];
  // The user's own one-liner for the task this message belongs to. Optional and
  // usually absent: left blank, the tasks endpoint falls back to Claude Code's
  // own `ai-title` record and then to the first line of the message, so a task
  // is named whether or not anyone named it. An explicit title beats both.
  title?: string;
  // Free text the user added when scheduling. Never auto-filled — Claude Code
  // writes a title into its transcripts but no summary, so there is nothing
  // honest to prefill this from.
  description?: string;
  // On a `recurring` template: mint a FRESH task for every run instead of
  // appending to one thread. The default (absent/false) is to append, which is
  // what a task being a session already means — the template's `session_id`
  // copies to each occurrence, so every run resumes the same conversation.
  // Ticking this copies "" instead, so each run starts its own.
  new_task_each_run?: boolean;
  // Created to RUN, not to be planned: the New task form sets this when the card
  // was opened from the List or the Board and the when-row was never touched, so
  // `due` is only the form's own default of "now". The scheduler ignores it
  // entirely; the calendar reads it, and draws nothing for a task nobody
  // scheduled. Never true on a repeating entry.
  immediate?: boolean;
}

export interface ScheduleResult {
  entries: ScheduledMessage[];
  // The catch-up bound, in seconds (FUSED_RENDER_SCHEDULE_MAX_LATE server-side).
  // **null is the default now**: a missed one-off queues and runs however old,
  // so there is no bound to report. A number means an operator set the env var
  // and chose to reinstate one — which is the only case where a `missed` entry
  // needs explaining, and the only case where this is worth printing.
  max_late_seconds: number | null;
  permission_modes: string[];
}

export function getSchedule(): Promise<ScheduleResult> {
  return getJson<ScheduleResult>("/api/schedule");
}

// Exactly one of `due` (ISO 8601) or `delay_seconds` — the server refuses both,
// so a caller offering "in 30 minutes" never has to do timezone arithmetic.
// `repeats` (a 5-field cron line) replaces both: it already says every time it
// means, and the server refuses it alongside either.
export function scheduleMessage(body: {
  target: string;
  message: string;
  due?: string;
  delay_seconds?: number;
  repeats?: string;
  // Structured recurrence: requires `due` (the anchor/first run), exclusive
  // with `repeats` and `delay_seconds`.
  rule?: RecurrenceRule;
  session_id?: string;
  // Only ever sent alongside a `session_id` the entry being re-created had
  // LEARNED (an edit is cancel + re-create, so the marker has to be re-stated
  // or it dies with the old entry). Never sent for a chat handoff: the server
  // does not invent this, and a false claim here would let a repeating task
  // resume the conversation it was scheduled from.
  session_learned?: boolean;
  permission_mode?: string;
  // The run's model (`--model`: one of the CLI's family aliases, "fable" /
  // "opus" / "sonnet" / "haiku" — an older entry may still carry a full id like
  // "claude-fable-5-1", which the pickers read as its alias) and its thinking
  // budget (`--effort`: low…max). Omitted
  // rather than sent empty, like everything else optional here — the server
  // stores "" for "pass no flag", so an absent key and a blank one already mean
  // the same thing and the shorter body is the honest one.
  //
  // Neither is validated client-side. The CLI is the authority on what it
  // accepts, and a list duplicated here would go stale the day it learns a new
  // model; see the note at the create endpoint.
  model?: string;
  effort?: string;
  // WHICH AGENT the entry's runs use (docs/COPILOT_BACKEND.md D2). The server
  // refuses one switched off in Preferences (400) and, for an entry that
  // continues a session, keeps the session's own.
  backend?: string;
  // All three are omitted rather than sent empty: blank means "no opinion", and
  // for `title` that is a meaningful answer — the server names the task itself.
  title?: string;
  description?: string;
  // Only meaningful alongside `rule` or `repeats`; a one-off has no runs to
  // split apart.
  new_task_each_run?: boolean;
  // "The user never picked a time" — sent only by the New task form, and only
  // for a one-off opened from the List or the Board with the when-row untouched.
  // `due` is still sent (it is "now"); this is what tells the calendar the time
  // was a default rather than a plan. See ScheduledMessage.immediate.
  immediate?: boolean;
  // The id of the entry this one REPLACES — set only by an edit, which is
  // cancel + re-create and therefore mints a brand new entry id. A task that has
  // not run yet is NUMBERED on that entry id (`pending:<entry-id>`), so without
  // this the server allocated a second number and the task was renamed under the
  // user: TASK-078 became TASK-079 on a time change, with no duplicate left
  // behind to explain it. Sent so the number MOVES onto the new id instead.
  //
  // A no-op where there is nothing to move — a task whose session exists is
  // numbered on the session id, and that key is untouched by an edit.
  replaces?: string;
  // Paths returned by uploadTaskShot — any file type, any count (D618). The
  // server refuses anything not living under its own task-shots dir, so this
  // can only name files this form itself uploaded. Still spelled `images`
  // because every stored entry spells it that way.
  images?: string[];
  // The same uploads with `name` and `kind` (D619). What the FIRED RUN needs:
  // its message carries the claude page's own `<pane-shot>` block, and that
  // block's receipt rows show a thumbnail or 📄 plus the file's name — neither
  // of which a minted path can supply. Sent alongside `images`, never instead
  // of it, so an entry keeps the shape every existing reader expects.
  attachments?: TaskAttachment[];
  // THE DRAFT THIS TASK WAS COMPOSED IN, when it was composed in one: the New
  // task form's own uuid (`PUT /api/drafts/task/<id>`). The server deletes that
  // draft as part of creating the task, so the two can never both exist — a
  // delete the client made separately could be the half that failed, leaving a
  // draft row beside the task it had already become.
  draft_id?: string;
  // THE CHAT RECORD THIS TASK IS, when the card was editing one (`new:<file>`
  // for a chat with no session yet, a session id otherwise). The server deletes
  // it as part of creating the task and moves its TASK number onto the entry —
  // `draft_id`'s twin for the other kind of record (contract §5).
  //
  // NOT covered by `session_id`: a brand-new chat has no session id at all, and
  // its record is keyed `new:<file>` precisely because of it.
  draft_key?: string;
}): Promise<{ entry: ScheduledMessage; skipped?: boolean }> {
  // `skipped: true` (with `entry: null`) is a usage-limit comeback asked for
  // five hours or more out: nothing was stored (`editNotBooked`).
  return postJson<{ entry: ScheduledMessage; skipped?: boolean }>("/api/schedule", body);
}

// Un-skip a skipped recurring run: cancelled occurrence -> pending again.
// 404s unless it is a skipped run of a still-active schedule whose time has
// not passed — a skip is the one cancel that can honestly be walked back.
export function restoreScheduledMessage(id: string): Promise<{ entry: ScheduledMessage }> {
  return postJson<{ entry: ScheduledMessage }>("/api/schedule/restore", { id });
}

// Send a pending message NOW — what dragging a card from Upcoming to In
// Progress means on the Board.
//
// It does NOT move the entry's `due`. The schedule time is a fact about what
// was asked for, so the row reads as having run early (due then, fired now)
// rather than as having been scheduled for this minute — which is also what
// keeps its calendar chip on the day the user picked.
//
// Rejects rather than silently doing nothing: 404 when there is no such entry,
// 409 with a reason when there is one that cannot run — already sent, already
// sending, or cancelled. The reason is written to be shown.
//
// A conversation with a turn open right now HOLDS it (`reason: "held"`, a 200
// with the sentence in `note`, D1716): it goes when that turn ends.
//
// `ok: false` WITH A REASON IS NOT A REFUSAL. Under the project queue a folder
// that is busy with another task holds this message instead of sending it — the
// entry stays pending, gains `priority` (running something now IS a skip) and
// the row reads `queued` at position 1. The caller paints that rather than
// raising it: nothing went wrong and nothing was lost.
export function runScheduledNow(entryId: string): Promise<RunNowResult> {
  return postJson<RunNowResult>("/api/schedule/run-now", { entry_id: entryId });
}

export interface RunNowResult {
  ok: boolean;
  entry: ScheduledMessage;
  /** `"queued"` (the project queue holds it) or `"held"` (behind a live turn,
   *  D1716) — both "held, not refused". Absent on `ok: true` and on an older
   *  server. */
  reason?: string;
  /** With `"held"`: the server's sentence to show. */
  note?: string;
  position?: number;
  ahead?: string;
  ahead_title?: string;
  /** The number the task is called, on a `queued` answer — the same field the
   *  admission carries, for the same reason: running something now can CREATE
   *  the task (the entry is the task), and a row that has just appeared has no
   *  listing to be read out of yet. Absent on an older server. */
  task_id?: string;
}

// Ask again — the other half of Re-run, for the case run-now cannot serve.
//
// A run that already went and broke leaves NO pending entry to claim, so
// runScheduledNow has nothing to fire. This sends the same message as a NEW
// one: an ordinary one-off due now, resuming the session the original actually
// ran in, so the re-ask lands in the same thread. The original entry is left
// exactly as it was — its state, its due time and its error all stand, because
// that run really did happen and really did break.
//
// `entry` is the NEW message, not the original. `note` is a sentence to show
// beside a SUCCESS: the message may be queued rather than away (its
// conversation can be mid-turn), which is news but not a failure.
//
// Rejects with the server's own sentence: 404 for no such entry, 409 for one
// that cannot be re-sent — still pending or sending (use run-now, or wait),
// cancelled or missed (it never went, so there is nothing to send again).
export function resendScheduledMessage(
  entryId: string,
): Promise<{ ok: boolean; entry: ScheduledMessage; note?: string }> {
  return postJson<{ ok: boolean; entry: ScheduledMessage; note?: string }>(
    "/api/schedule/resend",
    { entry_id: entryId },
  );
}

// Say a typed message again — Retry on a chat whose typed message's run broke.
// The server makes the message and sends it now, joining a re-ask of the same
// words already waiting, going out or just sent (another window, the
// background job — D1717). `note` is the server's sentence while it waits
// ("" when it went).
export function resayMessage(body: {
  session_id: string;
  target: string;
  message: string;
  // The prompt's transcript uuid: the server says its full words, or the
  // resume prompt when Claude had already worked in that turn (D1717).
  anchor?: string;
  backend?: string;
  model?: string;
  effort?: string;
}): Promise<{ ok: boolean; entry: ScheduledMessage; note?: string }> {
  return postJson<{ ok: boolean; entry: ScheduledMessage; note?: string }>("/api/schedule/resay", body);
}

// Rejects with the server's 404 message when the entry is no longer pending —
// a message that sent while the user was reaching for Cancel cannot be withdrawn.
export function cancelScheduledMessage(id: string): Promise<{ entry: ScheduledMessage }> {
  return postJson<{ entry: ScheduledMessage }>("/api/schedule/cancel", { id });
}

// The running narration of what scheduled messages DID — polled app-wide by
// useScheduleEvents and turned into toasts. A separate endpoint from the listing
// for the reason the mount-health log is separate: this poll runs forever in
// every shell and must not carry the page's payload.
//
// Append-only with monotonically increasing ids, so a poller both dedups and
// orders by tracking a high-water mark. Bounded server-side: it is a narration,
// not history — the schedule store holds every outcome durably.
//
// NOTHING IS NARRATED FOR A RUN PARKED ON A CARD, deliberately (Akshil,
// 2026-09-03): the Tasks page says it on its own — the row wears the Needs
// attention ring and sorts to the top — and a toast for it would interrupt the
// reader for a run that has not finished doing anything yet.
export type ScheduleEventKind = "started" | "done" | "failed" | "missed";

export interface ScheduleEvent {
  id: number;
  kind: ScheduleEventKind;
  entry_id: string;
  target: string;
  // The prompt, not a summary: a toast saying "a scheduled message failed" sends
  // the user hunting, and the first words of what they asked for identify it.
  message: string;
  detail: string;
  // The entry was RUN, not scheduled — a New task with its when-row untouched,
  // or a new app's scaffolding task. Absent on an older server: read as false,
  // which is the "scheduled" wording that was the only one before.
  immediate?: boolean;
  ts: number;
}

// Undelivered events only — the SERVER remembers which those are, so a reload is
// quiet without the client guessing, and a `missed` verdict emitted by the
// scheduler's first tick (before any shell had loaded) still gets narrated.
export function getScheduleEvents(): Promise<{ events: ScheduleEvent[] }> {
  return getJson<{ events: ScheduleEvent[] }>("/api/schedule/events");
}

// Confirm every event up to `id` has been shown. Called AFTER narrating, so a
// client that dies in between gets a duplicate toast rather than a silent miss.
// A POST, not a drain-on-read: a GET with that side effect would let any page
// silently consume the user's notifications with a no-cors fetch.
export function ackScheduleEvents(id: number): Promise<{ delivered: number }> {
  return postJson<{ delivered: number }>("/api/schedule/events/ack", { id });
}

/** Does this server offer Bots? Only an explicit `false` hides them, so a server
 *  that predates the flag keeps its Bots page. */
export function botsAvailable(config: Pick<Config, "bots_available"> | null | undefined): boolean {
  return config?.bots_available !== false;
}

/** Can this process show the launcher panel (the ⌥Space search over the
 *  apps)? Only an explicit `true`: a plain server has no panel. */
export function launcherAvailable(config: Pick<Config, "launcher_available"> | null | undefined): boolean {
  return config?.launcher_available === true;
}

/** Can this machine run the status-bar terminal? Only an explicit `false`
 *  removes it, so a server that predates the flag keeps its terminal. */
export function terminalAvailable(
  config: Pick<Config, "terminal_available"> | null | undefined,
): boolean {
  return config?.terminal_available !== false;
}

// ---- Browser tab history (SPEC §58 BT-14; fused_render/shell/browser_history.py) ----
//
// The web pages browser tabs have shown and what the reader picked in the
// address field for a typed text: what the field's suggestions rank on
// (shell/workspace/browser/omnibox-data). Kept by the server, never in the
// page's storage (D1386). Every write carries the X-Fused guard (postJson).

/** A page a browser tab showed; `last` is unix seconds. */
export interface BrowserVisit {
  url: string;
  title: string;
  count: number;
  /** How many of those visits the reader typed (or picked) in the field. */
  typed: number;
  last: number;
}

export type BrowserShortcutKind = "url" | "app" | "appfile" | "canvas" | "file" | "folder";

/** A row picked after typing `text` (lower case); `path` "" for a web page. */
export interface BrowserShortcut {
  text: string;
  kind: BrowserShortcutKind;
  href: string;
  name: string;
  sub?: string;
  path?: string;
  n: number;
  last: number;
}

export interface BrowserHistory {
  visits: BrowserVisit[];
  shortcuts: BrowserShortcut[];
  /** The hosts that exist only to sign in: GET leaves their pages out, and
   *  the page leaves its own fresh visits to them out too (D1742). */
  signin_hosts?: string[];
}

/** Both lists, newest first (at most 2000 visits, 500 shortcuts). Never
 *  from the HTTP cache: another tab's visit must show on the next read.
 *  `profile` (D1743, BT-17): that browser profile's own, while profiles are
 *  live; the server answers the shared list otherwise. */
export async function getBrowserHistory(opts?: { signal?: AbortSignal; profile?: string | null }): Promise<BrowserHistory> {
  const q = opts?.profile ? "?profile=" + encodeURIComponent(opts.profile) : "";
  const res = await fetch("/api/browser/history" + q, { cache: "no-store", headers: ambientSourceHeaders(), signal: opts?.signal });
  const data = await res.json();
  if (!res.ok) throw httpError(data, res.status);
  return data as BrowserHistory;
}

/** A page a profile's History page lists: a visit and its site's key. */
export interface BrowserHistoryRow extends BrowserVisit {
  site: string;
}

export interface BrowserHistoryPage {
  visits: BrowserHistoryRow[];
  /** The `before` of the next page; null at the end. */
  next: number | null;
}

/** One page of a profile's History page (D1743, BT-17), newest first:
 *  `q` searches addresses and titles, `before` (unix seconds) pages. */
export async function getBrowserHistoryPage(
  profile: string,
  opts: { q?: string; before?: number | null; limit?: number; signal?: AbortSignal } = {},
): Promise<BrowserHistoryPage> {
  const p = new URLSearchParams({ profile, limit: String(opts.limit ?? 100) });
  if (opts.q) p.set("q", opts.q);
  if (opts.before != null) p.set("before", String(opts.before));
  const res = await fetch("/api/browser/history?" + p.toString(), { cache: "no-store", headers: ambientSourceHeaders(), signal: opts.signal });
  const data = await res.json();
  if (!res.ok) throw httpError(data, res.status);
  return data as BrowserHistoryPage;
}

/** Clear a profile's browsing history since `since` (unix seconds; all
 *  time when null): its visits and its learned picks. */
export function clearBrowserHistory(profile: string, since: number | null): Promise<{ ok: boolean; removed: number }> {
  return postJson<{ ok: boolean; removed: number }>("/api/browser/history/clear", since == null ? { profile } : { profile, since });
}

/** Sign a profile out everywhere: its engine store goes, the profile stays
 *  (the page closed its tabs first). `store` "pending": the next start. */
export function resetBrowserProfileStore(id: string): Promise<{ reset: string; store: "removed" | "pending" }> {
  return postJson<{ reset: string; store: "removed" | "pending" }>("/api/browser/profiles/" + encodeURIComponent(id) + "/reset-store", {});
}

/** A page finished loading in a browser tab (`typed`: the reader sent it
 *  from the field). `bump: false` only retitles a page already kept. */
export function postBrowserVisit(visit: { url: string; title?: string; typed?: boolean; bump?: boolean }): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/browser/history/visit", visit);
}

/** Forget a page, and every shortcut to it (in `profile`, when given). */
export function forgetBrowserVisit(url: string, profile?: string | null): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/browser/history/forget", profile ? { url, profile } : { url });
}

/** The reader picked a row after typing `text`. */
export function postBrowserShortcut(entry: {
  text: string;
  kind: BrowserShortcutKind;
  href: string;
  name: string;
  sub?: string;
  path?: string;
  /** The browser profile it is learned in (D1743); none: the shared list. */
  profile?: string;
}): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/browser/history/shortcut", entry);
}

// -- Browser profiles (D1741, SPEC BT-15) --------------------------------------
// Chrome-style profiles for the in-app browser tabs: each a folder under
// `<fused_dir>/browser/`, with its own sign-ins. The store over these calls is
// platform/lib/browser-profiles.ts.

/** The fixed colours a profile can wear (the server checks the same list). */
export const BROWSER_PROFILE_COLOURS = ["green", "blue", "orange", "purple", "red", "teal", "pink", "grey"] as const;
export type BrowserProfileColour = (typeof BROWSER_PROFILE_COLOURS)[number];

export interface BrowserProfile {
  id: string;
  name: string;
  colour: BrowserProfileColour | string;
  /** The avatar's letter (the name's first, upper case). */
  letter: string;
  /** The profile's folder. */
  path: string;
  /** The sites its store is signed in to, as labels ("Google", "GitHub"):
   *  the bots' cookie reader pointed at the profile's cookie jar. */
  sites: string[];
  /** How many site files (`*.fusedsite`) its folder holds. */
  site_count: number;
  /** Its folder is gone (moved or deleted outside the app). */
  missing: boolean;
  /** Chats started in it, when the server counts them. */
  chat_count?: number;
}

export interface BrowserProfiles {
  /** False: profiles are not live in this run (no engine that keeps them
   *  apart, or the switch is off) — tabs work as before. */
  supported: boolean;
  /** The switch was turned on after this run's engine started: profiles
   *  wait for the next start (Settings says so). */
  restart?: boolean;
  default: string | null;
  last_used: string | null;
  profiles: BrowserProfile[];
}

export function getBrowserProfiles(): Promise<BrowserProfiles> {
  return getJson<BrowserProfiles>("/api/browser/profiles");
}

export function createBrowserProfile(body: { name: string; colour?: string }): Promise<BrowserProfile> {
  return postJson<BrowserProfile>("/api/browser/profiles", body);
}

export function updateBrowserProfile(id: string, body: { name?: string; colour?: string }): Promise<BrowserProfile> {
  return mutateJson<BrowserProfile>("PATCH", "/api/browser/profiles/" + encodeURIComponent(id), body);
}

/** `store`: "removed" (the engine let go of it) or "pending" (removed at the
 *  next start); `trashed_to`: where the folder went. */
export function deleteBrowserProfile(id: string): Promise<{ deleted: string; store: "removed" | "pending"; trashed_to?: string }> {
  return mutateJson<{ deleted: string; store: "removed" | "pending"; trashed_to?: string }>("DELETE", "/api/browser/profiles/" + encodeURIComponent(id));
}

/** A browser tab of `id` was opened or shown: the server's last used (the
 *  one the + menu's Browser row opens). */
export function markBrowserProfileUsed(id: string): Promise<{ last_used: string }> {
  return postJson<{ last_used: string }>("/api/browser/profiles/" + encodeURIComponent(id) + "/used", {});
}

/** Where sign-ins can be copied from into a profile (D1744, SPEC BT-18): one
 *  of your Chrome profiles (`id` = its folder) or a bot's browser (`id` = its
 *  browser id). `label` is the server's ("Chrome · Me · me@x.com",
 *  "Bot browser · Scout"). */
export interface SigninSource {
  kind: "chrome" | "bot";
  id: string;
  name: string;
  label: string;
  email?: string;
  sites?: string[];
}

export function getSigninSources(): Promise<{ sources: SigninSource[] }> {
  // X-Fused: this list carries Chrome profile names and account emails, so the
  // route is guarded like the mutations — a foreign page can't read it blind.
  return getJson<{ sources: SigninSource[] }>("/api/browser/signin-sources", { headers: { "X-Fused": "1" } });
}

/** Copy a source's sign-ins into profile `id`: how many cookies landed and
 *  the sites they sign in to. Never a cookie value. */
export function copyBrowserSignins(id: string, body: { kind: SigninSource["kind"]; id: string }): Promise<{ copied: number; sites: string[] }> {
  return postJson<{ copied: number; sites: string[] }>("/api/browser/profiles/" + encodeURIComponent(id) + "/copy-signins", body);
}

// -- Site files (D1742, SPEC BT-16) -------------------------------------------
// `<profile>/<site key>.fusedsite`: one web site a profile has loaded. The
// server cleans every string (they come from web pages): they are data here,
// shown as text, never as markup.

export interface BrowserSiteVisit {
  url: string;
  title: string;
  count: number;
  typed: number;
  /** Unix seconds. */
  last: number;
}

export interface BrowserSiteChat {
  started: number;
  origin_url: string;
  last_url: string;
  trail: { url: string; title: string; t: number }[];
}

export interface BrowserSiteFile {
  v: number;
  site: string;
  /** The site's name: its front page's title, else the site key. */
  title: string;
  /** True when `title` came from the front page; false: it is the site key. */
  title_root?: boolean;
  first: number;
  last: number;
  last_url: string;
  visits: BrowserSiteVisit[];
  chats: Record<string, BrowserSiteChat>;
  /** The profile whose folder holds the file; null for a file elsewhere. */
  profile: { id: string; name: string; colour: string } | null;
}

/** A site file, read and cleaned by the server (a broken one reads as empty). */
export function getBrowserSiteFile(path: string): Promise<BrowserSiteFile> {
  return getJson<BrowserSiteFile>("/api/browser/site-file?path=" + encodeURIComponent(path));
}

// -- Chats on web tabs, domain files (D1742, SPEC BT-16) ----------------------
// Routes in fused_render/server/routers/browser_profiles.py. The page never
// computes a site key: it sends the profile id and the web address, and the
// server answers with the site and its file.

/** A web chat's facts, as a task row carries them (`Task.web`). */
export interface TaskWeb {
  profile: string | null;
  /** Null when the profile is gone. */
  profile_name: string | null;
  profile_colour: string | null;
  /** The ORIGIN site's key (no extension), e.g. `en.wikipedia.org`. */
  site: string | null;
  /** The last page the chat's tab was on ("" before any). */
  last_url: string;
  /** Every site the chat's tab visited, oldest first. */
  sites: string[];
  /** Still on the search page it was started on (origin google.com). */
  provisional: boolean;
}

/** A site and its domain file. */
export interface BrowserSiteRef {
  key: string;
  path: string;
}

/** `POST /api/browser/visit`: a settled page of a browser tab in `profile`,
 *  with its attached chat. Null `site`: a page with no site. */
export function postProfileVisit(body: {
  profile: string | null;
  url: string;
  title?: string;
  typed?: boolean;
  bump?: boolean;
  chat?: string | null;
}): Promise<{ site: BrowserSiteRef | null; origin?: { path: string; provisional: boolean; changed?: boolean } }> {
  const { chat, profile, ...rest } = body;
  return postJson("/api/browser/visit", { ...rest, ...(profile ? { profile } : {}), ...(chat ? { chat } : {}) });
}

/** `GET /api/browser/site`: the site a web address belongs to in `profile`. */
export function getBrowserSite(profile: string | null, url: string): Promise<{ key: string | null; path: string | null; exists: boolean }> {
  const q = new URLSearchParams({ url, ...(profile ? { profile } : {}) });
  return getJson("/api/browser/site?" + q.toString());
}

/** `POST /api/browser/chat/attach`: the chat `session` was started on a tab
 *  in `profile` on `url` (null: a blank tab). */
export function attachBrowserChat(body: { session: string; profile: string | null; url: string | null }): Promise<{ origin: { path: string; provisional: boolean } }> {
  return postJson("/api/browser/chat/attach", {
    session: body.session,
    ...(body.profile ? { profile: body.profile } : {}),
    url: body.url ?? "",
  });
}
