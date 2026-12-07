// Canvases listing — the sub-app's front door (/canvases).
//
// Local development on legacy-workbench canvases: sign in with the CLI's
// `fused login` provider (distinct from the `fused cloud login` account the
// Preferences page manages), list the account's canvases as a card gallery
// (search, create, sign out), and open one — which clones it under
// ~/Fused/canvas/<env>/<name> and lands on the workspace page
// (/canvases/<env>/<name>: Claude-editable local files, watch-and-push sync,
// embedded live workbench). Styling lives in styles/canvases.css.
//
// The Environment dropdown picks WHICH environment's canvases are listed; a
// prod canvas and an unstable one can be open and syncing at once, so a pick
// stops nothing. It offers the environments turned on in Preferences
// (Fused Workbench) and is not drawn when there is one. Its state
// is the `?env=` query (browser storage holds no facts, D1386), defaulting to
// the `workbench_env` preference. A pick is THIS PAGE'S VIEW, never the
// default (owner, 2026-12-01: the default is set only in Preferences >
// Integrations > Default environment, since it also moves the `fused`
// command line, sharing and S3's buckets): it is remembered in the server-held
// view state (platform/lib/viewstate, beside each folder's sort), together
// with the default it was made under, and a later visit with no `?env=` opens
// on it while that default and that environment's switch still stand.
// Precedence: the pin, then `?env=`, then the remembered pick, then the
// default. FUSED_RENDER_WORKBENCH_ENV pins it (`status.locked`): the dropdown
// is disabled and the query ignored, since the server 423s any other env.
//
// Team and Public (the hosted workbench home's other two sections): line tabs
// under the head, in `?tab=`, listing the team's canvases and the public
// catalog through the same listing (`scope=`). Each is loaded in the
// background once the account's own list is up, and a tab whose list is empty
// is not drawn (no tab row at all when both are). Their cards are read-only:
// a click copies the canvas into the account as `<name>_copy` (the hosted
// rule: `_copy`, `_copy_1`, …) and opens the copy, asking first when
// `<name>` or `<name>_copy` is already there (Open existing / Create new
// copy), as the hosted home does.
import {
  type DragEvent as ReactDragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { keepQueryEmbed, navigateUrl, replaceSearch } from "@platform/lib/router";
import { getViewState, setViewState } from "@platform/lib/viewstate";
import { openInNewTab, workspaceHost } from "@platform/lib/workspace-bridge";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { FixButton } from "@platform/ui/FixButton";
import { fixOf, type FixId } from "@platform/lib/fixes";
import { Modal } from "@platform/ui/modal/Modal";
import { Check, ChevronDown, Loader2, Plus, RefreshCw, Search, Upload, Workflow } from "lucide-react";
import { timeAgo } from "@platform/lib/format";
import { useRefreshOnPageReturn } from "@platform/lib/hooks";
import { contractHome, useHome } from "@platform/lib/home-path";
import { NewCanvasDialog } from "./NewCanvasDialog";
import { sanitizeCanvasName, validateCanvasName } from "./canvas-name";
import {
  CanvasOwnedError,
  DEPLOYMENTS_PREFS_URL,
  LEGACY_ENV,
  canvasWorkspacePath,
  catalogPath,
  cancelLogin,
  cloneCanvas,
  copyCanvas,
  createCanvas,
  deleteCanvas,
  importCanvas,
  deleteFusedSettings,
  getCanvasesStatus,
  getCanvasFavourites,
  getCanvasPreviews,
  listCanvases,
  loginOutcome,
  startLogin,
  startSync,
  envInfo,
  isEnvSlug,
  isKnownEnv,
  isCanvasScope,
  loginBusyEnvOf,
  orderedEnvs,
  sameLoginStore,
  signingInText,
  setCanvasFavourite,
  type CanvasEntry,
  type CanvasScope,
  type CanvasesStatus,
  type WorkbenchEnv,
} from "./api";
import { CanvasCard, CanvasCardSkeleton, canvasDisplayName } from "./CanvasCard";
import { canvasHeroFor, cancelCanvasHero } from "./canvas-hero";
import { FusedSettingsModal } from "./FusedSettingsModal";
import { DeploymentDialog } from "./DeploymentDialog";
import { EnvChip } from "./EnvChip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";
import { LayoutNotice, MirrorChip, useReferenceMirror } from "./MirrorStatus";

/** sync/start before opening a canvas. Another process owning the clone
 *  (409 `owned`) is not a reason to stay on the list: the workspace shows
 *  who owns it and picks the canvas up when that process quits. */
async function startSyncForOpen(env: WorkbenchEnv, name: string): Promise<void> {
  try {
    await startSync(env, name);
  } catch (e) {
    if (e instanceof CanvasOwnedError) return;
    throw e;
  }
}

/** The view-state key the picker's last pick is kept under: a route, not a
 *  folder, so it can never be a folder's sort entry. */
const PICK_KEY = "route:/canvases";

/** The last pick, and the default environment it was made under. */
interface RememberedPick {
  env: WorkbenchEnv;
  under: string;
}

function rememberedPick(): RememberedPick | null {
  const q = new URLSearchParams(getViewState(PICK_KEY));
  const env = q.get("env");
  const under = q.get("default");
  return isEnvSlug(env) && under ? { env, under } : null;
}

/** Keep a pick that differs from the default; a pick of the default itself
 *  (or null) forgets it, since opening there needs no memory. */
function rememberPick(env: WorkbenchEnv | null, under: string): void {
  setViewState(
    PICK_KEY,
    env && env !== under ? "?" + new URLSearchParams({ env, default: under }).toString() : "",
  );
}

/** The `?env=` the URL carries, if it names an environment; anything else
 *  falls back to the default rather than erroring. */
function envFromQuery(): WorkbenchEnv | null {
  const v = new URLSearchParams(location.search).get("env");
  return isEnvSlug(v) ? v : null;
}

/** The environment the page lists: the pin when one is set (the server
 *  refuses every other env), else the pick (the URL's, a dropdown pick, or
 *  the remembered one), else the default. Null when
 *  that is not one of the choices — FUSED_RENDER_WORKBENCH_ENV can pin a
 *  stg/dev/PR env the canvases have no folder or endpoint set for, and the
 *  page says so instead of listing under a name it cannot serve. */
function effectiveEnv(s: CanvasesStatus, picked: WorkbenchEnv | null): WorkbenchEnv | null {
  const fallback = isKnownEnv(s, s.workbench_env) ? s.workbench_env : null;
  // A pick the server does not know (a deployment removed since, a typo in
  // `?env=`) is no pick: the server would 400 every call about it.
  return s.locked ? fallback : (picked && isKnownEnv(s, picked) ? picked : fallback);
}

// `fused login`'s own browser callback times out server-side; polling any
// slower than this makes a completed sign-in feel stuck.
const LOGIN_POLL_MS = 1500;

// A wait shorter than this draws nothing; one that is drawn stays this long.
// Without the pair a fast answer flashes the indicator on and off.
const BUSY_SHOW_AFTER_MS = 300;
const BUSY_HOLD_MS = 600;
// How long the result of a check ("1 new", the ring on new cards) stays up.
const LANDED_MS = 6000;
// Skeleton cards on a first load: two rows of the four-across grid.
const SKELETON_CARDS = 8;

/** `busy`, drawn late and held: see the two constants above. */
function useHeldBusy(busy: boolean, holdMs: number = BUSY_HOLD_MS): boolean {
  const [shown, setShown] = useState(false);
  const sinceRef = useRef(0);
  useEffect(() => {
    if (busy === shown) return;
    const wait = busy
      ? BUSY_SHOW_AFTER_MS
      : Math.max(0, holdMs - (Date.now() - sinceRef.current));
    const t = window.setTimeout(() => {
      if (busy) sinceRef.current = Date.now();
      setShown(busy);
    }, wait);
    return () => window.clearTimeout(t);
  }, [busy, shown, holdMs]);
  return shown;
}

/** The `?tab=` the URL carries; anything else is the account's own. */
function tabFromQuery(): CanvasScope {
  const v = new URLSearchParams(location.search).get("tab");
  return isCanvasScope(v) ? v : "self";
}

/** The tabs other than the account's own: read-only lists a click copies from. */
type OtherScope = Exclude<CanvasScope, "self">;
const OTHER_SCOPES: OtherScope[] = ["team", "public"];
const TAB_LABELS: Record<CanvasScope, string> = {
  self: "Your canvases",
  team: "Team",
  public: "Public",
};

// The server's canvas-name rule (`_NAME_RE`): a copy's name stays inside it.
const NAME_MAX = 128;

/** The hosted home's copy name: `<name>_copy`, else `<name>_copy_1`, `_2`, …
 *  — the first not in the account (`own`, lower-cased: the server refuses a
 *  near-miss in case too). */
/** A hosted name outside that rule (a dash, a space) keeps its shape in it. */
const copyBase = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

function copyName(name: string, own: Set<string>): string {
  const base = copyBase(name);
  for (let i = 0; ; i++) {
    const suffix = i === 0 ? "_copy" : `_copy_${i}`;
    const candidate = base.slice(0, NAME_MAX - suffix.length) + suffix;
    if (!own.has(candidate.toLowerCase())) return candidate;
  }
}

/** A team or public card's identity across lists and the copy in flight. */
const otherKey = (scope: OtherScope, c: CanvasEntry) => `${scope}:${c.id ?? c.name}`;

/** The grid's order: the caption's Sort menu. */
type CanvasSort = "edited" | "name" | "udfs";

/** What a fresh listing changed against the one that was on screen. */
interface Landed {
  added: Set<string>;
  removed: number;
}

export default function Canvases() {
  const [status, setStatus] = useState<CanvasesStatus | null>(null);
  const [canvases, setCanvases] = useState<CanvasEntry[] | null>(null);
  // True while the list on screen is the disk baseline and the fresh one is
  // still on its way.
  const [refreshing, setRefreshing] = useState(false);
  // When the control plane last answered with this list (epoch seconds); null
  // while only the disk baseline is on screen.
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  // The last check's result, up for LANDED_MS: the status line's counts and
  // the ring on the cards it added.
  const [landed, setLanded] = useState<Landed | null>(null);
  // The list on screen, for the header button's diff.
  const canvasesRef = useRef<CanvasEntry[] | null>(null);
  useEffect(() => {
    canvasesRef.current = canvases;
  }, [canvases]);
  // Re-renders the "Updated 2m ago" stamp as it ages.
  const [, setAgeTick] = useState(0);
  // The banner's words, and the fix its cause named (platform/lib/fixes —
  // `fix` on the server's 409, e.g. "not signed in to Fused" on a clone):
  // kept together so a later plain-text error can never inherit a button.
  const [errorState, setErrorState] = useState<{ text: string; fix: FixId | null } | null>(null);
  const error = errorState?.text ?? null;
  const setError = useCallback((text: string | null, cause?: unknown) => {
    setErrorState(text === null ? null : { text, fix: fixOf(cause) });
  }, []);
  const [busy, setBusy] = useState<string | null>(null); // canvas being opened
  // `?create=<name>`: the launcher's "Create canvas <name>" row (launcher.py
  // `new_canvas_row`) opens this page to make that canvas with no dialog.
  // Read once at mount; the name being made while it is (the status line).
  const createParamRef = useRef<string | null>(new URLSearchParams(location.search).get("create"));
  const [autoCreating, setAutoCreating] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<CanvasSort>("edited");
  // The open tab (`?tab=`). One whose list turns out empty falls back to the
  // account's own (`shownTab`), since its tab is not drawn.
  const [tab, setTab] = useState<CanvasScope>(tabFromQuery);
  // The team's and the public catalog's canvases: null until listed. A failed
  // read lands as [] — the tab is hidden, not a banner over the page.
  const [others, setOthers] = useState<Record<OtherScope, CanvasEntry[] | null>>({
    team: null,
    public: null,
  });
  // A fresh read of that list is out (the caption's "Checking…").
  const [othersChecking, setOthersChecking] = useState<Record<OtherScope, boolean>>({
    team: false,
    public: false,
  });
  // Per-scope request sequence, as listSeqRef: only the latest read lands.
  const otherSeqRef = useRef<Record<OtherScope, number>>({ team: 0, public: 0 });
  // The team/public card being copied (otherKey) and the step its scrim
  // names: "Copying…", then "Opening <name>…".
  const [copying, setCopying] = useState<{ key: string; step: string } | null>(null);
  // The clash dialog: a copy of `canvas` would land beside `existing`, the
  // account's own `<name>` or `<name>_copy`.
  const [clash, setClash] = useState<{
    scope: OtherScope;
    canvas: CanvasEntry;
    existing: CanvasEntry;
  } | null>(null);
  // `/` focuses it, as in the workbench and most list pages.
  const searchRef = useRef<HTMLInputElement>(null);
  // The New canvas dialog is open (NewCanvasDialog owns its draft and errors).
  const [creating, setCreating] = useState(false);
  // The canvas zip "Upload zip" picked: the same dialog, in upload mode.
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  // A file dragged over the page: the page's on-screen box, which the drop
  // overlay covers (fixed, so it stays put while the list scrolls). Null
  // when nothing is being dragged. The counter rides out the enter/leave
  // pairs every child fires.
  const [dropRect, setDropRect] = useState<DOMRect | null>(null);
  const dragDepthRef = useRef(0);
  // The account's favourite collection ids (the hosted home's star, same
  // control-plane list). Null until read — or when the read failed — and the
  // cards hide their star rather than show every canvas as unstarred.
  const [favourites, setFavourites] = useState<Set<string> | null>(null);
  // Bumped when a toggle starts: drops favourites reads that left before it.
  const favSeqRef = useRef(0);
  // Ids with a star write on the wire: a second press waits it out, so a PUT
  // and a DELETE for one canvas never race (and a failed first write cannot
  // roll back a second one).
  const favInFlightRef = useRef<Set<string>>(new Set());
  // The canvas whose card's trash was pressed: the confirm dialog's target.
  const [deleteTarget, setDeleteTarget] = useState<CanvasEntry | null>(null);
  const [deleteCanvasBusy, setDeleteCanvasBusy] = useState(false);
  const [deleteCanvasErr, setDeleteCanvasErr] = useState("");
  // The fix the delete's refusal named: `canvas-owned:…` (open the canvas,
  // which takes sync over) or `fused-login`.
  const [deleteCanvasFix, setDeleteCanvasFix] = useState<FixId | null>(null);
  const pollRef = useRef<number | null>(null);
  // creds_stamp at the moment login started: a re-login over a stale-but-
  // present store never flips logged_in, so completion = the stamp changing.
  const loginStampRef = useRef<number | null | undefined>(undefined);
  // When this page started the browser sign-in: tells a child that died at
  // the server's deadline from one that ended early (refused, tab closed).
  const loginStartedRef = useRef<number | null>(null);
  // The dropdown's pick (null = none, use the default). Mirrored in a ref so
  // `refresh` reads the current pick without re-creating itself on a change.
  // With no `?env=`, the remembered pick stands in on trust until the first
  // status says whether it still holds (`fromMemoryRef`, see `refresh`).
  const [initialPick] = useState(() => {
    const fromQuery = envFromQuery();
    return fromQuery ? { env: fromQuery, memory: null } : { env: null, memory: rememberedPick() };
  });
  const [picked, setPicked] = useState<WorkbenchEnv | null>(initialPick.env ?? initialPick.memory?.env ?? null);
  const pickedRef = useRef(picked);
  const fromMemoryRef = useRef<RememberedPick | null>(initialPick.memory);
  // Bumped on every environment change: a listing or preview batch that
  // departed under the old env must not land in the new env's page.
  const envGenRef = useRef(0);
  // Shown in a workspace tab (a host for this window's life): Shift on a card
  // opens a new tab of the host (SPEC §56 WS-45).
  const inWorkspace = workspaceHost() !== null;
  // Sequence of listing requests within an env generation: see `refresh`.
  const listSeqRef = useRef(0);
  // The ~/.fused/settings.toml editor. It opens by itself the first time a
  // status says custom is picked and unconfigured (a dropdown pick or a
  // `?env=custom` load alike); a dismissal is remembered until the pick
  // changes, and the inline prompt reopens it on demand.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsDismissedRef = useRef(false);
  // "Delete config" is two presses: the first arms it in place (the second
  // button's words say what goes), the next deletes. No `confirm()`.
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const env = status ? effectiveEnv(status, picked) : null;
  // What the environment picker offers: the environments turned on, and the
  // one on show even when it is off (a link or the sidebar can name it). An
  // older server sends no list: every environment then.
  const envChoices = orderedEnvs(status).filter(
    (e) => e === env || !status?.enabled_envs || status.enabled_envs.includes(e),
  );
  // The Add/Edit deployment dialog: a deployment with a problem offers Edit.
  const [deploymentEdit, setDeploymentEdit] = useState<string | null>(null);
  // The reference canvases of the env on show: the head's chip, and the
  // notice for clones the folder-layout move left behind.
  const referenceMirror = useReferenceMirror(env, status, setError);

  // Presigned preview URLs, keyed by collection id — the second, slower half
  // of the listing (D364). Kept beside `canvases` rather than merged into it so
  // a refresh that re-lists doesn't drop thumbs we already resolved.
  const [previews, setPreviews] = useState<Record<string, string>>({});
  // Ids already asked about (resolved OR came back empty), so a re-list doesn't
  // re-sign what we have. A ref, not the `previews` state: reading the state
  // here would make `fillPreviews` — and through it `refresh` — a new function
  // on every thumb that lands, and refresh's own effect would re-run forever.
  const previewsAskedRef = useRef<Set<string>>(new Set());

  // Sign the pending previews for a listing that has already been painted.
  // Failures are silent by design: a card without a thumb shows its monogram,
  // which is exactly what a canvas with no preview shows anyway — not worth
  // an error banner over the listing that did load.
  const fillPreviews = useCallback(async (env: WorkbenchEnv, entries: CanvasEntry[]) => {
    const gen = envGenRef.current;
    const ids = entries
      .filter((c) => c.preview_pending && c.id)
      .map((c) => c.id as string)
      .filter((id) => !previewsAskedRef.current.has(id));
    if (ids.length === 0) return;
    for (const id of ids) previewsAskedRef.current.add(id);
    try {
      const { previews: signed } = await getCanvasPreviews(env, ids);
      if (gen !== envGenRef.current) return;
      const resolved: Record<string, string> = {};
      for (const [id, url] of Object.entries(signed)) {
        if (typeof url === "string" && url) resolved[id] = url;
      }
      if (Object.keys(resolved).length > 0) {
        setPreviews((prev) => ({ ...prev, ...resolved }));
      }
    } catch {
      // No thumbs this time; monograms stand in. Un-mark them so the next
      // refresh retries — a transient 502 shouldn't cost thumbs until reload.
      for (const id of ids) previewsAskedRef.current.delete(id);
    }
  }, []);

  // Read the favourites alongside the listing, never in front of it. A
  // failure just leaves the stars hidden (an external CLI has no shim; an old
  // control plane has no endpoint) — not worth a banner over the cards.
  const fillFavourites = useCallback(async (env: WorkbenchEnv) => {
    const gen = envGenRef.current;
    // A read that left before a toggle answers with the list as it was: it
    // must not land over the toggle (favSeqRef moves on every toggle).
    const seq = favSeqRef.current;
    try {
      const { collection_ids } = await getCanvasFavourites(env);
      if (gen !== envGenRef.current || seq !== favSeqRef.current) return;
      setFavourites(new Set(collection_ids));
    } catch {
      if (gen !== envGenRef.current || seq !== favSeqRef.current) return;
      setFavourites(null);
    }
  }, []);

  // The team's or the public catalog's canvases, beside the account's own and
  // never in front of them: the disk baseline first, then the fresh list when
  // that was stale (refresh's own stale-while-revalidate). `fresh`: the
  // caption's refresh button on that tab — straight to the control plane, and
  // a failure is said, where a background read's just hides the tab.
  const loadOther = useCallback(
    async (env: WorkbenchEnv, scope: OtherScope, fresh = false) => {
      const gen = envGenRef.current;
      const seq = ++otherSeqRef.current[scope];
      const current = () => gen === envGenRef.current && seq === otherSeqRef.current[scope];
      const land = (list: CanvasEntry[]) => {
        setOthers((prev) => ({ ...prev, [scope]: list }));
        void fillPreviews(env, list);
      };
      const checking = (on: boolean) => setOthersChecking((prev) => ({ ...prev, [scope]: on }));
      // As `refresh`: the read this one supersedes may have set the hint and
      // can no longer clear it, and this one may never reach its fresh half.
      checking(false);
      try {
        let stale = true;
        if (!fresh) {
          const first = await listCanvases(env, false, scope);
          if (!current()) return;
          land(first.canvases);
          stale = first.stale;
        }
        if (!stale) return;
        checking(true);
        try {
          const second = await listCanvases(env, true, scope);
          if (!current()) return;
          land(second.canvases);
        } finally {
          if (current()) checking(false);
        }
      } catch (e) {
        if (!current()) return;
        if (fresh) setError((e as Error).message, e);
        else setOthers((prev) => ({ ...prev, [scope]: prev[scope] ?? [] }));
      }
    },
    [fillPreviews, setError],
  );

  // A fresh listing landed: stamp it, and say what it changed against the
  // list it replaced (`prev` null = nothing was on screen to compare).
  const noteFresh = useCallback((prev: CanvasEntry[] | null, next: CanvasEntry[]) => {
    setUpdatedAt(Date.now() / 1000);
    if (prev === null) {
      setLanded(null);
      return;
    }
    // By collection id where there is one: a rename is not a new canvas.
    const key = (c: CanvasEntry) => c.id ?? c.name;
    const before = new Set(prev.map(key));
    const after = new Set(next.map(key));
    setLanded({
      added: new Set(next.filter((c) => !before.has(key(c))).map((c) => c.name)),
      removed: prev.filter((c) => !after.has(key(c))).length,
    });
  }, []);

  useEffect(() => {
    if (!landed) return;
    const t = window.setTimeout(() => setLanded(null), LANDED_MS);
    return () => window.clearTimeout(t);
  }, [landed]);

  useEffect(() => {
    if (updatedAt === null) return;
    const t = window.setInterval(() => setAgeTick((n) => n + 1), 30_000);
    return () => window.clearInterval(t);
  }, [updatedAt]);

  const refresh = useCallback(async () => {
    const gen = envGenRef.current;
    // Two list reads for the SAME env can overlap (a settings save, a delete,
    // the header button): the env generation does not move, so the older
    // one's answers — above all its slow fresh one — must not land over the
    // newer one's. Only the latest sequence writes. Taken HERE, before the
    // status read, so an older fresh answer cannot land in that window (a
    // just-deleted canvas popping back). The spinner goes with it: its owner
    // is now superseded and may no longer clear it.
    const seq = ++listSeqRef.current;
    setRefreshing(false);
    try {
      // The PICKED env's login (custom has its own `[auth]`, D1412); with no
      // pick yet, the default env's — the same env `effectiveEnv` lands on.
      let s = await getCanvasesStatus(pickedRef.current);
      // Another env picked while this read was out: its answer describes
      // the old env's login, and the new pick's own refresh is on its way.
      if (gen !== envGenRef.current) return;
      const memory = fromMemoryRef.current;
      fromMemoryRef.current = null;
      if (
        memory &&
        pickedRef.current === memory.env &&
        (s.locked || s.workbench_env !== memory.under || (s.enabled_envs && !s.enabled_envs.includes(memory.env)))
      ) {
        // The remembered pick no longer holds: the default was changed in
        // Preferences since, or its environment was switched off. Start at
        // the default, and forget it.
        pickedRef.current = null;
        setPicked(null);
        rememberPick(null, s.workbench_env);
        s = await getCanvasesStatus(null);
        if (gen !== envGenRef.current) return;
      }
      setStatus(s);
      if (!s.logged_in && s.login_in_flight) {
        // This env's browser sign-in is still open — one `onPickEnv`
        // stopped watching on the way out, or one started elsewhere. Watch
        // it again, from the store as it is now (`login_in_flight` is
        // already per store on the server).
        loginStampRef.current = s.creds_stamp;
        // Started elsewhere, or before this page stopped watching: when it
        // began is unknown, and a stale stamp from an earlier sign-in would
        // call any early end a timeout.
        loginStartedRef.current = null;
        setLoggingIn(true);
      }
      if (s.logged_in) {
        setLoggingIn(false);
        const env = effectiveEnv(s, pickedRef.current);
        if (env === null) {
          // Nothing to list: the render below explains the unsupported pin.
          setError(null);
          return;
        }
        if (s.envs?.[env]?.available === false) {
          // An unconfigured custom run is a hosted-prod run under another
          // name (FUSED_ENV unset, no base_url) — and its "login" may well be
          // the shared hosted store. Listing would show prod canvases as
          // custom ones; the settings prompt stands in instead. A named
          // deployment with a config problem (or a CLI too old for it) has
          // nothing to list either: its notice stands in.
          setCanvases(null);
          setError(null);
          return;
        }
        const { canvases, stale } = await listCanvases(env);
        if (gen !== envGenRef.current || seq !== listSeqRef.current) return;
        setCanvases(canvases);
        // Deliberately NOT awaited: the cards render on the line above, and
        // the thumbs (and stars) pop in when their batches land.
        void fillPreviews(env, canvases);
        void fillFavourites(env);
        for (const scope of OTHER_SCOPES) void loadOther(env, scope);
        if (!stale) noteFresh(null, canvases);
        if (stale) {
          // The baseline painted; now the real list (stale-while-revalidate,
          // like the workbench home). Same generation check: an env switch
          // while this was out must not write the old env's list.
          setRefreshing(true);
          try {
            const second = await listCanvases(env, true);
            if (gen !== envGenRef.current || seq !== listSeqRef.current) return;
            setCanvases(second.canvases);
            noteFresh(canvases, second.canvases);
            void fillPreviews(env, second.canvases);
          } finally {
            // Only the refresh that is still current may clear the hint: a
            // newer one may have set it for its own fresh request.
            if (gen === envGenRef.current && seq === listSeqRef.current) {
              setRefreshing(false);
            }
          }
        }
      }
      setError(null);
    } catch (e) {
      if (gen !== envGenRef.current) return;
      const err = e as Error & { status?: number };
      // 401: the credentials file exists but is unrefreshable (the CLI says
      // re-authenticate) — show the sign-in flow, not a dead error page.
      if (err.status === 401) {
        setStatus((prev) => (prev ? { ...prev, logged_in: false } : prev));
        setError(`Your Fused sign-in expired — sign in again. (${err.message})`);
        return;
      }
      setError(err.message, err);
    }
  }, [fillPreviews, fillFavourites, loadOther, noteFresh]);

  // The header's refresh button: straight to the control plane (`fresh`),
  // the cards on screen stay live under the spinner. Takes a list sequence
  // like `refresh`, so a background revalidation still out cannot land over
  // this answer, and a later refresh or env switch drops this one.
  const onRevalidate = async () => {
    if (!env || refreshing) return;
    const gen = envGenRef.current;
    const seq = ++listSeqRef.current;
    setRefreshing(true);
    try {
      const { canvases: next } = await listCanvases(env, true);
      if (gen !== envGenRef.current || seq !== listSeqRef.current) return;
      noteFresh(canvasesRef.current, next);
      setCanvases(next);
      setError(null);
      void fillPreviews(env, next);
      void fillFavourites(env);
    } catch (e) {
      if (gen !== envGenRef.current || seq !== listSeqRef.current) return;
      const err = e as Error & { status?: number };
      // Same as `refresh`: an unrefreshable sign-in shows the sign-in flow.
      if (err.status === 401) {
        setStatus((prev) => (prev ? { ...prev, logged_in: false } : prev));
        setError(`Your Fused sign-in expired — sign in again. (${err.message})`);
        return;
      }
      setError(err.message, err);
    } finally {
      if (gen === envGenRef.current && seq === listSeqRef.current) {
        setRefreshing(false);
      }
    }
  };

  // The dropdown: rewrite the query in place (no history entry — Back leaves
  // the catalog, it doesn't step through environments), drop everything the
  // old environment's listing held, and list the new one.
  const onPickEnv = (next: WorkbenchEnv) => {
    if (next === env) return;
    envGenRef.current += 1;
    pickedRef.current = next;
    setPicked(next);
    fromMemoryRef.current = null;
    // A framed catalog (`?embed=1`, the sidebar's + Canvas card) keeps saying so.
    replaceSearch(keepQueryEmbed(catalogPath(next, tab)));
    // Remembered as this page's view, NOT written as the default: that is
    // Preferences' Default environment row's alone.
    if (status && !status.locked) rememberPick(next, status.workbench_env);
    setCanvases(null);
    setRefreshing(false);
    setUpdatedAt(null);
    setLanded(null);
    // Collection ids and signed URLs belong to the environment they came from.
    setPreviews({});
    previewsAskedRef.current = new Set();
    setFavourites(null);
    // The team and public lists are the old env's too.
    setOthers({ team: null, public: null });
    setOthersChecking({ team: false, public: false });
    setClash(null);
    setError(null);
    // So does the New canvas dialog: its suggestion and its duplicate verdict
    // were judged against the old env's listing.
    setCreating(false);
    // Stop watching the old env's browser sign-in: its stamp is the old
    // env's store (custom's is its own, D1412), so judging the new env by it
    // would call the sign-in done or failed wrongly. The sign-in itself
    // carries on; switching back finds it in this env's status.
    setLoggingIn(false);
    setDeleteArmed(false);
    void refresh();
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Back on this page — from another app, another browser tab, another
  // workspace tab — re-read as on mount: a canvas made or deleted elsewhere
  // (the workbench, a terminal, a teammate) shows up without the refresh
  // button, and a sign-in finished elsewhere is picked up. The cards on
  // screen stay up while the fresh list is fetched (`refresh`'s baseline).
  useRefreshOnPageReturn(() => void refresh());

  // Custom picked with nothing to point it at: open the editor rather than
  // offer a "deployment" sign-in that, with FUSED_ENV unset and no settings
  // file, would be a hosted-prod sign-in under another name. Gated on the
  // CLI too: with none installed the page says so, and an editor over that
  // message would be the wrong first thing to fix.
  const customUnconfigured =
    status?.cli_found === true &&
    env === LEGACY_ENV &&
    status.envs?.[LEGACY_ENV]?.available === false;
  // A named deployment that cannot be used: a config problem in its
  // `[envs.<key>]` table, or a fused CLI too old for named deployments. Its
  // notice stands in for the listing and the sign-in.
  const envEntry = env ? status?.envs?.[env] : undefined;
  const isDeployment =
    !!env && (envEntry?.kind === "deployment" || (status?.deployments ?? []).includes(env));
  const deploymentBlocked =
    status?.cli_found === true &&
    isDeployment &&
    (status.named_envs_supported === false || !!envEntry?.problem || envEntry?.available === false);
  // Either: nothing to list, and no sign-in to offer.
  const envUnusable = customUnconfigured || deploymentBlocked;
  // Another env's browser sign-in is out (only one at a time): this one's
  // Sign in waits on it.
  const loginWaitsOn =
    !loggingIn && env && status?.login_env && !sameLoginStore(status.login_env, env) ? status.login_env : null;
  const envName = env ? envInfo(env, status) : null;
  // Another env's sign-in ends where this page does not watch it (another
  // window, a timeout): re-read the status until `login_env` clears, so Sign
  // in comes back by itself.
  useEffect(() => {
    if (!loginWaitsOn) return;
    const timer = window.setInterval(() => {
      const gen = envGenRef.current;
      void getCanvasesStatus(pickedRef.current)
        .then((s) => {
          if (gen === envGenRef.current) setStatus(s);
        })
        .catch(() => undefined);
    }, LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loginWaitsOn]);
  useEffect(() => {
    if (!customUnconfigured) {
      settingsDismissedRef.current = false;
      return;
    }
    if (!settingsDismissedRef.current) setSettingsOpen(true);
  }, [customUnconfigured]);

  // Remove ~/.fused/settings.toml. The page then shows the inline prompt,
  // not the editor: a reader who just deleted a config did not ask to write
  // one, so the auto-open is suppressed for this pick.
  const onDeleteSettings = async () => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setError(null);
    try {
      await deleteFusedSettings();
      settingsDismissedRef.current = true;
      setDeleteArmed(false);
      await refresh();
    } catch (e) {
      setError((e as Error).message, e);
    } finally {
      setDeleteBusy(false);
    }
  };

  // While a login is in flight, poll status until logged_in flips — or the
  // browser child exits without ever flipping it (closed tab, denied, or the
  // flow otherwise failed), which must also drop `loggingIn` or the button
  // stays stuck on "Waiting for browser sign-in…" forever.
  useEffect(() => {
    if (!loggingIn) return;
    // A poll tick already in flight when this effect is torn down (e.g. a
    // deliberate sign-out) must not act on its result — clearInterval only
    // stops future ticks, not a request that's already on the wire.
    let cancelled = false;
    pollRef.current = window.setInterval(() => {
      // A tick already on the wire when the env changes answers for the old
      // env's login; drop it like `refresh` does.
      const gen = envGenRef.current;
      void getCanvasesStatus(pickedRef.current).then((s) => {
        if (cancelled || gen !== envGenRef.current) return;
        setStatus(s);
        const completed =
          s.logged_in && s.creds_stamp !== loginStampRef.current;
        if (completed) {
          setLoggingIn(false);
          setError(null);
          void refresh();
        } else if (!s.login_in_flight) {
          setLoggingIn(false);
          setError(loginOutcome(loginStartedRef.current));
        }
      });
    }, LOGIN_POLL_MS);
    return () => {
      cancelled = true;
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    };
  }, [loggingIn, refresh]);

  // Both continuations are dropped if the env changed while the request was
  // out: the sign-in started (a server-side child, not cancelled here) is
  // the OLD env's, and `onPickEnv` has already stopped watching it.
  const onLogin = async () => {
    setError(null);
    const gen = envGenRef.current;
    try {
      loginStampRef.current = status?.creds_stamp ?? null;
      await startLogin(env);
      if (gen !== envGenRef.current) return;
      loginStartedRef.current = Date.now();
      setLoggingIn(true);
    } catch (e) {
      if (gen !== envGenRef.current) return;
      // ONE SIGN-IN AT A TIME: another env's is out (409 `login_busy`).
      const other = loginBusyEnvOf(e);
      if (other) {
        setError(signingInText(other, status));
        void refresh();
        return;
      }
      setError((e as Error).message, e);
    }
  };

  // Drop `loggingIn` FIRST (the Settings row's order, for its reason): once the
  // child is terminated a tick already on the wire would see
  // `login_in_flight: false` and report "not completed" for a cancel the
  // reader asked for.
  const onCancelLogin = async () => {
    setLoggingIn(false);
    setError(null);
    try {
      await cancelLogin();
    } catch (e) {
      setError((e as Error).message, e);
    }
  };

  // Open a canvas page. Off a workspace this page navigates away; in tabs
  // mode the host opens it in a new tab, or shows the tab already on that
  // canvas (D1585), and THIS page stays — so every open path must put its
  // busy state back. True when this page is still here after the hop (also
  // when its leave guard refused it). `stay`: the open stays in this tab
  // (the card's open transition, router `navigateUrl`).
  const goToCanvas = async (name: string, stay = false): Promise<boolean> => {
    if (!env) return false;
    const from = window.location.pathname;
    await navigateUrl(canvasWorkspacePath(env, name), stay ? { stay: true } : undefined);
    return window.location.pathname === from;
  };

  const onOpen = async (canvas: CanvasEntry) => {
    if (!env) return;
    setBusy(canvas.name);
    setError(null);
    try {
      // Clone only the first time: `pull --force` resets the folder to the
      // remote state, and an already-cloned canvas may hold local edits the
      // watcher hasn't pushed yet (e.g. after a server restart).
      if (!canvas.cloned) await cloneCanvas(env, canvas.name);
      await startSyncForOpen(env, canvas.name);
      // The card's open transition (canvas-hero.tsx) grows the card into the
      // canvas in THIS tab, so in a workspace its open stays here instead of
      // being a new tab (D1585's one exception, `stay`). When the canvas is
      // already another tab's, that tab is shown and this page stays: the
      // hero goes and the card is usable again.
      const hero = canvasHeroFor(canvas.name);
      if (!(await goToCanvas(canvas.name, hero))) return;
      if (hero) cancelCanvasHero();
      if (!canvas.cloned) {
        setCanvases((prev) =>
          prev ? prev.map((c) => (c.name === canvas.name ? { ...c, cloned: true } : c)) : prev,
        );
      }
    } catch (e) {
      cancelCanvasHero();
      setError((e as Error).message, e);
    }
    setBusy(null);
  };

  // The card's "Open canvas in new tab": a cloned canvas's workspace opens
  // as-is; an uncloned one is cloned (and its sync armed) first, since that
  // page cannot open a canvas with no folder. If the window cannot be opened
  // after the clone's await (a popup policy that wants a fresh gesture), the
  // canvas opens here instead — the clone is done either way. `wsTab` (a
  // workspace host's Shift, WS-45): a new tab of the host, not a window. In
  // a workspace every other new-tab press (⌘, middle, the card's button) is a
  // tab of the host too (WS-51), after the same clone.
  const onOpenInNewTab = async (canvas: CanvasEntry, wsTab = false) => {
    if (!env) return;
    const path = canvasWorkspacePath(env, canvas.name);
    const host = wsTab ? workspaceHost() : null;
    // A blocked window (null) opens the canvas here instead. No "noopener"
    // feature: with it window.open always returns null and a block could not
    // be told apart; the opener link is cut on the handle instead.
    const openWindow = () => {
      if (host) {
        host.openPage(path, { newTab: true });
        return true;
      }
      if (openInNewTab(path)) return true;
      const w = window.open(path, "_blank");
      if (w) w.opener = null;
      else navigateUrl(path);
      return w !== null;
    };
    if (canvas.cloned) {
      openWindow();
      return;
    }
    const gen = envGenRef.current;
    setBusy(canvas.name);
    setError(null);
    try {
      await cloneCanvas(env, canvas.name);
      await startSyncForOpen(env, canvas.name);
      // The env changed while the clone was out: the listing on screen is
      // another env's, whose same-named canvas this clone says nothing about.
      if (gen !== envGenRef.current) return;
      setCanvases((prev) =>
        prev ? prev.map((c) => (c.name === canvas.name ? { ...c, cloned: true } : c)) : prev,
      );
      if (!openWindow()) return;
    } catch (e) {
      if (gen !== envGenRef.current) return;
      setError((e as Error).message, e);
    }
    setBusy(null);
  };

  // Optimistic, rolled back on failure — the hosted star's behaviour. One
  // write per canvas at a time (favInFlightRef); a press while one is out is
  // ignored, which is also what the user sees (the star already flipped).
  const onToggleFavourite = async (canvas: CanvasEntry) => {
    if (!env || !canvas.id || favourites === null) return;
    const id = canvas.id;
    if (favInFlightRef.current.has(id)) return;
    favInFlightRef.current.add(id);
    favSeqRef.current += 1;
    const gen = envGenRef.current;
    const on = !favourites.has(id);
    const flip = (want: boolean) =>
      setFavourites((prev) => {
        if (prev === null) return prev;
        const next = new Set(prev);
        if (want) next.add(id);
        else next.delete(id);
        return next;
      });
    flip(on);
    try {
      await setCanvasFavourite(env, id, on);
    } catch (e) {
      if (gen !== envGenRef.current) return;
      flip(!on);
      setError(`${on ? "Adding" : "Removing"} favourite failed: ${(e as Error).message}`);
    } finally {
      favInFlightRef.current.delete(id);
    }
  };

  // A team or public card's click: copy it in and open the copy — unless the
  // account already has `<name>_copy` (or `<name>`), which asks first. Judged
  // against the account's own list on screen; the server re-checks the name
  // on a fresh one before it pushes.
  const onCopy = (scope: OtherScope, canvas: CanvasEntry) => {
    if (!env || !canvas.id || canvases === null || busy !== null || copying !== null) return;
    const own = new Map(canvases.map((c) => [c.name.toLowerCase(), c]));
    const base = copyBase(canvas.name).toLowerCase();
    const existing = own.get(`${base}_copy`) ?? own.get(base);
    if (existing) {
      setClash({ scope, canvas, existing });
      return;
    }
    void runCopy(scope, canvas);
  };

  const runCopy = async (scope: OtherScope, canvas: CanvasEntry) => {
    if (!env || !canvas.id || canvases === null) return;
    const key = otherKey(scope, canvas);
    const id = canvas.id;
    const freeName = (list: CanvasEntry[]) =>
      copyName(canvas.name, new Set(list.map((c) => c.name.toLowerCase())));
    let name = freeName(canvases);
    setError(null);
    setCopying({ key, step: "Copying…" });
    try {
      try {
        await copyCanvas(env, id, name);
      } catch (e) {
        // 409: the name is taken after all — the list on screen was the disk
        // baseline, or a canvas appeared since. Pick again from a fresh list,
        // once.
        if ((e as { status?: number }).status !== 409) throw e;
        const { canvases: fresh } = await listCanvases(env, true);
        setCanvases(fresh);
        name = freeName(fresh);
        await copyCanvas(env, id, name);
      }
    } catch (e) {
      setCopying(null);
      setError(`Could not copy ${canvasDisplayName(canvas.name)}: ${(e as Error).message}`, e);
      return;
    }
    // From here the copy exists: a failed open leaves it on the Your canvases
    // tab, to open from its card.
    setCopying({ key, step: `Opening ${canvasDisplayName(name)}…` });
    try {
      await cloneCanvas(env, name);
      await startSyncForOpen(env, name);
    } catch (e) {
      setCopying(null);
      setError(`Copied to ${name}, but it could not be opened: ${(e as Error).message}`, e);
      void refresh();
      return;
    }
    if (!(await goToCanvas(name))) return;
    setCopying(null);
    void refresh();
  };

  // The clash dialog's Open existing: the account's own canvas, opened as
  // its card would open it, with the team/public card's scrim saying so.
  const onOpenExisting = async (scope: OtherScope, canvas: CanvasEntry, existing: CanvasEntry) => {
    if (!env) return;
    setError(null);
    setCopying({ key: otherKey(scope, canvas), step: `Opening ${canvasDisplayName(existing.name)}…` });
    try {
      if (!existing.cloned) await cloneCanvas(env, existing.name);
      await startSyncForOpen(env, existing.name);
      if (await goToCanvas(existing.name)) setCopying(null);
    } catch (e) {
      setCopying(null);
      setError((e as Error).message, e);
    }
  };

  // The tab row: the query names the tab (no history entry, like the env
  // pick). The search carries over: it filters whichever list is shown.
  const onPickTab = (next: CanvasScope) => {
    if (!env) return;
    setTab(next);
    replaceSearch(keepQueryEmbed(catalogPath(env, next)));
  };

  // The confirmed delete: server AND this machine (the clone folder goes too).
  // The server drops its listing cache, so the re-list is the truth.
  const onConfirmDelete = async () => {
    if (!env || !deleteTarget || deleteCanvasBusy) return;
    setDeleteCanvasBusy(true);
    setDeleteCanvasErr("");
    setDeleteCanvasFix(null);
    try {
      await deleteCanvas(env, deleteTarget.name);
      const gone = deleteTarget.name;
      setCanvases((prev) => (prev ? prev.filter((c) => c.name !== gone) : prev));
      setDeleteTarget(null);
      void refresh();
    } catch (e) {
      // 409 `owned` (another fused-render process syncs the clone) and CLI
      // failures alike: the server's sentence, inside the dialog.
      setDeleteCanvasErr((e as Error).message);
      setDeleteCanvasFix(fixOf(e));
    } finally {
      setDeleteCanvasBusy(false);
    }
  };

  // The share link's origin: the env's workbench (`base_url`), as the hosted
  // card's `getPublicOrigin()`.
  const shareOrigin = useMemo(() => {
    const base = env && status?.envs?.[env]?.base_url;
    if (!base) return null;
    try {
      return new URL(base).origin;
    } catch {
      return null;
    }
  }, [env, status]);

  // Names the duplicate rule checks against: the LIVE listing, so a canvas
  // that appears while the box is open (poll, another session) is caught by
  // onCreate's re-check even if the keystroke validation missed it.
  // null until the listing has loaded: there is no duplicate rule to apply
  // against nothing, so the form stays closed (button disabled) rather than
  // suggesting `canvas_1` and letting a taken name through.
  const existingNames = useMemo(
    () => (canvases === null ? null : canvases.map((c) => c.name)),
    [canvases],
  );

  // The dialog's Create: the name has passed its rules against the live
  // listing. A throw lands under the dialog's field, not in the page banner,
  // and leaves the dialog open for a retry.
  const onCreate = async (name: string) => {
    if (!env) throw new Error("No environment selected");
    setError(null);
    await createCanvas(env, name);
    await cloneCanvas(env, name);
    await startSyncForOpen(env, name);
    if (!(await goToCanvas(name))) return;
    setCreating(false);
    void refresh();
  };

  // The launcher's create (`?create=`): once the listing is in, the name is
  // checked against it as the dialog would, then made exactly as the
  // dialog's Create makes it. The parameter goes from the URL first, so a
  // reload or Back never makes it twice; a refusal lands in the page banner.
  useEffect(() => {
    const raw = createParamRef.current;
    if (raw === null || !env || existingNames === null) return;
    createParamRef.current = null;
    const url = new URL(location.href);
    url.searchParams.delete("create");
    replaceSearch(url.pathname + url.search + url.hash);
    const name = sanitizeCanvasName(raw.trim());
    const bad = validateCanvasName(name, existingNames);
    if (bad) {
      setError(`Couldn't create “${raw}”: ${bad}.`);
      return;
    }
    setAutoCreating(name);
    onCreate(name)
      .catch((e) => setError(`Couldn't create ${name}: ${(e as Error).message}`, e))
      .finally(() => setAutoCreating(null));
    // onCreate is a fresh closure per render; env and the listing are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [env, existingNames]);

  // Upload mode's Create: the zip becomes canvas `name` on the server, then
  // the same clone → sync → open as a new canvas.
  const onImport = async (name: string) => {
    if (!env) throw new Error("No environment selected");
    if (!uploadFile) throw new Error("No zip selected");
    setError(null);
    await importCanvas(env, name, uploadFile);
    // From here the canvas exists: a retry from the dialog would import it
    // again and hit "already exists". A failed open closes the dialog and
    // leaves the canvas on the page to open from its card.
    try {
      await cloneCanvas(env, name);
      await startSyncForOpen(env, name);
    } catch (e) {
      setUploadFile(null);
      setError(`Uploaded ${name}, but it could not be opened: ${(e as Error).message}`);
      void refresh();
      return;
    }
    if (!(await goToCanvas(name))) return;
    setUploadFile(null);
    void refresh();
  };

  // Where this env's clones land, as the dialog prints it (`~/…`).
  const home = useHome();
  const canvasesDir = env ? status?.envs?.[env]?.canvases_dir ?? null : null;

  // The tab on show: the one picked, unless its list came back empty — then
  // its tab is not drawn and the account's own stand in. While its list is
  // still on its way it stays (the caption says it is loading).
  const shownTab: CanvasScope = tab === "self" || others[tab]?.length !== 0 ? tab : "self";
  const otherTab: OtherScope | null = shownTab === "self" ? null : shownTab;
  const shownList = otherTab ? others[otherTab] : canvases;
  const shownChecking = otherTab ? othersChecking[otherTab] : refreshing;
  // The tabs drawn: Your canvases, and Team / Public when they hold any (or
  // are the one on show, still loading). No row at all with neither.
  const tabsShown: CanvasScope[] = [
    "self",
    ...OTHER_SCOPES.filter((s) => (others[s]?.length ?? 0) > 0 || (s === shownTab && others[s] === null)),
  ];

  const filtered = useMemo(() => {
    if (shownList === null) return null;
    const canvases = shownList;
    // Cards print names with spaces for underscores: match in that form, so a
    // query typed from the title ("map query") and one typed from the folder
    // name ("map_query") both find the canvas.
    const q = canvasDisplayName(query.trim().toLowerCase());
    const shown = q
      ? canvases.filter((c) => canvasDisplayName(c.name.toLowerCase()).includes(q))
      : canvases.slice();
    // Last edited: newest first (local clone mtime, else the server's
    // last_updated); canvases we know nothing about last, alphabetically.
    // Name: as the cards print it. UDFs: most first (the card's own count),
    // ties newest first.
    const modified = (c: CanvasEntry) => c.mtime ?? c.updated_at;
    const byModified = (a: CanvasEntry, b: CanvasEntry) => {
      const am = modified(a);
      const bm = modified(b);
      if (am !== null && bm !== null) return bm - am;
      if (am !== null) return -1;
      if (bm !== null) return 1;
      return a.name.localeCompare(b.name);
    };
    const udfs = (c: CanvasEntry) => c.n_udfs ?? c.n_code_udfs ?? -1;
    shown.sort(
      sort === "name"
        ? (a, b) =>
            canvasDisplayName(a.name).localeCompare(canvasDisplayName(b.name), undefined, {
              sensitivity: "base",
            })
        : sort === "udfs"
          ? (a, b) => udfs(b) - udfs(a) || byModified(a, b)
          : byModified,
    );
    return shown;
  }, [shownList, query, sort]);

  // `/` anywhere on the page (not while typing elsewhere) jumps to search.
  // Only while the field is on screen: a workspace keeps hidden tabs mounted.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const input = searchRef.current;
      if (!input || input.offsetParent === null) return;
      e.preventDefault();
      input.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // The listing's own states. `cold`: nothing to show yet (no disk baseline),
  // so skeleton cards stand in. `checking`: cards are up and the fresh list
  // is on its way. Both draw the hairline; neither blocks the page.
  const listing = !!status?.logged_in && !!env && !envUnusable;
  const cold = listing && filtered === null && !error;
  // The disk baseline answers in a few ms: skeletons only for a wait worth
  // drawing, and no hold, so real cards are never kept back.
  const coldShown = useHeldBusy(cold, 0) && cold;
  const checking = useHeldBusy(shownChecking);
  const barBusy = useHeldBusy(shownChecking || cold);
  // What the caption counts: "canvases", "team canvases", "public canvases".
  const noun = (n: number) => `${otherTab ? `${otherTab} ` : ""}${n === 1 ? "canvas" : "canvases"}`;
  const changes = landed && !otherTab
    ? [
        landed.added.size > 0 ? `${landed.added.size} new` : "",
        landed.removed > 0 ? `${landed.removed} removed` : "",
      ].filter(Boolean)
    : [];
  // The age of the account's own list: not said on a Team or Public tab.
  const updated = otherTab ? null : timeAgo(updatedAt);

  // Drag and drop a canvas zip anywhere on the page: same dialog as the
  // Upload zip button, and only when that button would be live.
  const canDropZip =
    listing && !!status?.cli_found && existingNames !== null && !creating && !uploadFile;
  // A drag in flight when dropping turns off (the listing reloads, a dialog
  // opens) never sees its leave: start the next one from zero.
  useEffect(() => {
    if (!canDropZip) {
      dragDepthRef.current = 0;
      setDropRect(null);
    }
  }, [canDropZip]);
  const isFileDrag = (e: ReactDragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  const endDrag = () => {
    dragDepthRef.current = 0;
    setDropRect(null);
  };
  const dropHandlers = canDropZip
    ? {
        onDragEnter: (e: ReactDragEvent<HTMLDivElement>) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          if (dragDepthRef.current === 1) setDropRect(e.currentTarget.getBoundingClientRect());
        },
        onDragOver: (e: ReactDragEvent) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        },
        onDragLeave: (e: ReactDragEvent) => {
          if (!isFileDrag(e)) return;
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDropRect(null);
        },
        onDrop: (e: ReactDragEvent) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          endDrag();
          const file = e.dataTransfer.files[0];
          if (!file) return;
          if (!/\.zip$/i.test(file.name)) {
            setError(`${file.name} is not a .zip — drop a canvas zip to upload it`);
            return;
          }
          setError(null);
          setUploadFile(file);
        },
      }
    : {};

  return (
    <div className="canvases-page" {...dropHandlers}>
      {dropRect && canDropZip && (
        <div
          className="canvases-drop"
          style={{
            top: dropRect.top,
            left: dropRect.left,
            width: dropRect.width,
            height: dropRect.height,
          }}
          aria-hidden
        >
          <div className="canvases-drop-panel">
            <span className="canvases-drop-icon">
              <Upload />
            </span>
            <span className="canvases-drop-title">Drop to upload a canvas</span>
            <span className="canvases-drop-hint">A .zip exported from Fused Workbench</span>
          </div>
        </div>
      )}
      {/* Zero-height and sticky, so the bar rides the top edge of the scroller
          without moving the page. */}
      {barBusy && (
        <div className="canvases-progress" aria-hidden>
          <span className="canvases-progress-bar" />
        </div>
      )}
      <div className="canvases-inner">
        <div className="canvases-head">
          <h1 className="canvases-title">Workbench Canvases</h1>
          {/* The environment reads as part of the title ("Workbench Canvases
              Unstable ▾"): the list is OF one environment, so it is a quiet
              text menu, not a labelled box. It shows signed out too: each env
              can be its own login (custom's `[auth]`, D1412), so a signed-out
              pick must still be able to switch back. Only the environments
              turned on in Preferences (Fused Workbench), plus the one on show
              when a link named another; with one to offer there is nothing to
              pick. Pinned: no chevron, and the tooltip says why. */}
          {status?.cli_found && env && envChoices.length > 1 && (
            <span
              className={"canvases-env" + (status.locked ? " is-locked" : "")}
              title={status.locked ? "Pinned by FUSED_RENDER_WORKBENCH_ENV" : undefined}
            >
              {/* A menu, not a native select: each environment shows its
                  chip and its host (or "signed out"), and the last entry
                  leads to Preferences' deployments. An unconfigured custom
                  or a deployment with a problem is never disabled here:
                  picking it shows its notice (envUnusable). */}
              <DropdownMenu>
                <DropdownMenuTrigger
                  id="canvases-env"
                  className="canvases-env-value canvases-env-trigger"
                  aria-label={`Environment: ${envInfo(env, status).label}`}
                  disabled={status.locked || busy !== null || copying !== null}
                >
                  <EnvChip env={env} status={status} />
                  {envInfo(env, status).label}
                  {!status.locked && <ChevronDown className="canvases-env-chevron" />}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={4} className="w-auto min-w-64 max-w-96">
                  {envChoices.map((e) => {
                    const info = envInfo(e, status);
                    const signedOut = status.envs?.[e]?.signed_in === false;
                    return (
                      <DropdownMenuItem key={e} onClick={() => onPickEnv(e)} aria-current={e === env || undefined}>
                        <span className="canvases-env-item">
                          <EnvChip env={e} status={status} />
                          <span className="canvases-env-item-label">{info.label}</span>
                          <span className="canvases-env-item-host">{signedOut ? "signed out" : info.host}</span>
                          {e === env && <Check className="size-3.5 flex-none" aria-hidden />}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void navigateUrl(DEPLOYMENTS_PREFS_URL)}>
                    Manage deployments…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          )}
          {/* The rest needs that env's login. Sign out is Settings' (the
              Fused account row), not a page action. */}
          {status?.cli_found && env && status.logged_in && !envUnusable && (
            <div className="canvases-head-actions">
              <label className="canvases-search">
                <Search className="canvases-search-icon" aria-hidden />
                <input
                  ref={searchRef}
                  type="search"
                  aria-label="Search canvases"
                  placeholder="Search canvases"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <kbd aria-hidden>/</kbd>
              </label>
              {/* A canvas zip (an export, or a zipped canvas folder) as a
                  new canvas: pick the file, then name it in the dialog.
                  Quiet beside New canvas; dropping a zip on the page does
                  the same. */}
              <button
                type="button"
                className="canvases-upload"
                onClick={() => uploadInputRef.current?.click()}
                disabled={existingNames === null}
                aria-label="Upload canvas .zip"
                title="Upload a canvas .zip (or drop one on the page)"
              >
                <Upload aria-hidden />
              </button>
              {/* Disabled until the listing loads: the dialog's suggestion
                  and duplicate rule need the names. */}
              <button
                className="btn btn-primary canvases-new"
                onClick={() => setCreating(true)}
                disabled={existingNames === null}
              >
                <Plus className="canvases-new-icon" aria-hidden />
                New canvas
              </button>
              <input
                ref={uploadInputRef}
                type="file"
                accept=".zip,application/zip"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  // Cleared so picking the same file again still fires.
                  e.target.value = "";
                  if (file) setUploadFile(file);
                }}
              />
            </div>
          )}
        </div>
        {listing && tabsShown.length > 1 && (
          <div
            className="canvases-tabs"
            role="tablist"
            aria-label="Whose canvases"
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              const at = tabsShown.indexOf(shownTab);
              const next =
                tabsShown[(at + (e.key === "ArrowRight" ? 1 : -1) + tabsShown.length) % tabsShown.length];
              e.preventDefault();
              onPickTab(next);
              (e.currentTarget.querySelector(`[data-tab="${next}"]`) as HTMLElement | null)?.focus();
            }}
          >
            {/* No counts on the tabs: the caption under them already says
                how many the open tab holds. */}
            {tabsShown.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                data-tab={t}
                className="canvases-tab"
                aria-selected={t === shownTab}
                tabIndex={t === shownTab ? 0 : -1}
                onClick={() => onPickTab(t)}
              >
                {TAB_LABELS[t]}
              </button>
            ))}
          </div>
        )}
        {errorState && <ErrorBanner fix={errorState.fix}>{errorState.text}</ErrorBanner>}
        {autoCreating && (
          <p className="canvases-status is-checking" role="status">
            <Loader2 className="canvases-status-icon is-spinning" aria-hidden />
            Creating {autoCreating}…
          </p>
        )}
        <LayoutNotice layout={referenceMirror.layout} />
        {status && !status.cli_found && (
          <p>
            The fused CLI is not available in this server&rsquo;s environment.
            Install it with <code>pip install &quot;fused-render[fused]&quot;</code>{" "}
            or set <code>FUSED_RENDER_FUSED_BIN</code>.
          </p>
        )}
        {status && status.cli_found && customUnconfigured && (
          <div className="canvases-settings-prompt">
            <p className="canvases-sub">
              The custom environment follows <code>{status.settings_path}</code>, which
              does not name a Fused deployment yet. Paste your deployment&rsquo;s config to
              continue.
            </p>
            <button
              className="btn btn-primary"
              onClick={() => {
                settingsDismissedRef.current = false;
                setSettingsOpen(true);
              }}
            >
              Add settings.toml
            </button>
          </div>
        )}
        {status && status.cli_found && deploymentBlocked && env && (
          <div className="canvases-settings-prompt canvases-env-problem">
            {status.named_envs_supported === false ? (
              <p className="canvases-sub">
                Named deployments need a newer fused CLI. Update it with{" "}
                <code>pip install -U &quot;fused-render[fused]&quot;</code>, then come back.
              </p>
            ) : (
              <>
                <ErrorBanner>
                  {env}: {envEntry?.problem || "this deployment's settings are not usable."}
                </ErrorBanner>
                <button className="btn btn-primary" onClick={() => setDeploymentEdit(env)}>
                  Edit
                </button>
              </>
            )}
          </div>
        )}
        {status && status.cli_found && !status.logged_in && !envUnusable && (
          <div className="canvases-signin">
            {loggingIn ? (
              <Loader2 className="canvases-signin-icon is-spinning" aria-hidden />
            ) : (
              <Workflow className="canvases-signin-icon" aria-hidden />
            )}
            <h2 className="canvases-signin-title">
              {loggingIn ? "Waiting for browser sign-in…" : "Sign in to see your canvases"}
            </h2>
            {loggingIn && status.login_url && (
              <p className="canvases-signin-text">
                {(
                  <>
                    No window?{" "}
                    <a href={status.login_url} target="_blank" rel="noreferrer">
                      Open the sign-in page
                    </a>
                    .
                  </>
                )}
              </p>
            )}
            <div className="canvases-signin-actions">
            {loggingIn ? (
              <button className="btn" onClick={() => void onCancelLogin()}>
                Cancel
              </button>
            ) : loginWaitsOn ? (
              <button className="btn btn-primary" disabled title="One sign-in at a time">
                {signingInText(loginWaitsOn, status)}
              </button>
            ) : (
              <button className="btn btn-primary" onClick={onLogin}>
                {!envName || envName.kind === "hosted" ? "Sign in to Fused" : `Sign in to ${envName.label}`}
              </button>
            )}
            {env === LEGACY_ENV && !loggingIn && (
              deleteArmed ? (
                <>
                  <span className="canvases-sub">
                    Delete <code>{status.settings_path}</code>?
                  </span>
                  <button
                    className="btn btn-danger"
                    onClick={() => void onDeleteSettings()}
                    disabled={deleteBusy}
                  >
                    {deleteBusy ? "Deleting…" : "Yes, delete"}
                  </button>
                  <button className="btn" onClick={() => setDeleteArmed(false)} disabled={deleteBusy}>
                    Cancel
                  </button>
                </>
              ) : (
                <button className="btn" onClick={() => setDeleteArmed(true)}>
                  Delete config
                </button>
              )
            )}
            </div>
          </div>
        )}
        {status?.logged_in && env === null && !envUnusable && (
          <p className="canvases-empty">
            {status.locked
              ? `Canvases are pinned to ${status.workbench_env} by FUSED_RENDER_WORKBENCH_ENV, which is not one of ${orderedEnvs(status).join("/")}.`
              : `The default environment ${status.workbench_env} is not one of ${orderedEnvs(status).join("/")}.`}
          </p>
        )}
        {/* The grid's caption, on the grid's own edges: where the list
            stands (loading, checking, what the check changed, else the count
            with the refetch beside it and its age in the tooltip), and the
            sort on the right. */}
        {listing && (cold ? coldShown : shownList !== null) && (
          <div className="canvases-caption">
            <p
              className={
                "canvases-status" +
                (cold || checking ? " is-checking" : landed && !otherTab ? " is-landed" : "")
              }
              // A live region only while it has news: the count at rest is
              // not something to read out.
              role={cold || checking || (landed && !otherTab) ? "status" : undefined}
            >
              {cold ? (
                <>
                  <Loader2 className="canvases-status-icon is-spinning" aria-hidden />
                  Loading {otherTab ?? "your"} canvases from Fused…
                </>
              ) : checking ? (
                <>
                  <Loader2 className="canvases-status-icon is-spinning" aria-hidden />
                  Checking Fused for changes…
                </>
              ) : (
                <>
                  {landed && !otherTab && <Check className="canvases-status-icon" aria-hidden />}
                  {[
                    query.trim() && filtered
                      ? `${filtered.length} of ${shownList?.length ?? 0} ${noun(shownList?.length ?? 0)}`
                      : `${shownList?.length ?? 0} ${noun(shownList?.length ?? 0)}`,
                    changes.join(", "),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  {/* Idle: the on-demand refetch, straight to the control
                      plane; the cards on screen stay live under it. */}
                  <button
                    type="button"
                    className="canvases-refresh"
                    aria-label={updated ? `Refresh the list, updated ${updated}` : "Refresh the list"}
                    title={updated ? `Updated ${updated}` : "Refresh the list"}
                    onClick={() =>
                      void (otherTab && env ? loadOther(env, otherTab, true) : onRevalidate())
                    }
                  >
                    <RefreshCw className="canvases-refresh-icon" aria-hidden />
                  </button>
                </>
              )}
            </p>
            <label className="canvases-sort">
              Sort:
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as CanvasSort)}
              >
                <option value="edited">Last edited</option>
                <option value="name">Name</option>
                <option value="udfs">UDFs</option>
              </select>
              <ChevronDown className="canvases-sort-chevron" aria-hidden />
            </label>
          </div>
        )}
        {coldShown && (
          <div className="canvases-grid" aria-hidden>
            {Array.from({ length: SKELETON_CARDS }, (_, i) => (
              <CanvasCardSkeleton key={i} />
            ))}
          </div>
        )}
        {status?.logged_in && env && !envUnusable && filtered !== null && filtered.length === 0 && (
          <p className="canvases-empty">
            {query || otherTab
              ? `No ${noun(2)} match your search.`
              : `No canvases in ${envInfo(env, status).label} yet. A canvas you create here is a folder${
                  canvasesDir ? ` in ${contractHome(canvasesDir, home)}` : ""
                }: edit its files with Claude Code and every save syncs to your Fused workbench.`}
          </p>
        )}
        {status?.logged_in && env && !envUnusable && otherTab && filtered !== null && filtered.length > 0 && (
          <div className="canvases-grid">
            {filtered.map((canvas) => {
              const key = otherKey(otherTab, canvas);
              return (
                <CanvasCard
                  key={key}
                  canvas={canvas}
                  href=""
                  readOnly
                  thumb={
                    canvas.preview_url ?? (canvas.id ? previews[canvas.id] : undefined) ?? null
                  }
                  loading={copying?.key === key}
                  loadingLabel={copying?.key === key ? copying.step : null}
                  disabled={(busy !== null || copying !== null || canvases === null) && copying?.key !== key}
                  isFavourite={undefined}
                  shareUrl={
                    canvas.share_token && shareOrigin
                      ? `${shareOrigin}/canvas/${encodeURIComponent(canvas.share_token)}`
                      : null
                  }
                  onOpen={() => onCopy(otherTab, canvas)}
                />
              );
            })}
          </div>
        )}
        {status?.logged_in && env && !envUnusable && !otherTab && filtered !== null && filtered.length > 0 && (
          <div className="canvases-grid">
            {filtered.map((canvas) => (
              <CanvasCard
                key={canvas.name}
                canvas={canvas}
                href={canvasWorkspacePath(env, canvas.name)}
                // Either the free public URL from the listing, or the signed
                // one the previews batch filled in afterwards (D364).
                thumb={
                  canvas.preview_url ?? (canvas.id ? previews[canvas.id] : undefined) ?? null
                }
                loading={busy === canvas.name}
                disabled={(busy !== null && busy !== canvas.name) || copying !== null}
                isNew={landed?.added.has(canvas.name) ?? false}
                isFavourite={
                  canvas.id && favourites !== null ? favourites.has(canvas.id) : undefined
                }
                shareUrl={
                  canvas.share_token && shareOrigin
                    ? `${shareOrigin}/canvas/${encodeURIComponent(canvas.share_token)}`
                    : null
                }
                onOpen={() => void onOpen(canvas)}
                onOpenInNewTab={() => void onOpenInNewTab(canvas)}
                onOpenInWorkspaceTab={inWorkspace ? () => void onOpenInNewTab(canvas, true) : undefined}
                onDelete={() => {
                  setDeleteCanvasErr("");
                  setDeleteTarget(canvas);
                }}
                onToggleFavourite={() => void onToggleFavourite(canvas)}
              />
            ))}
          </div>
        )}
        {/* The reference canvases' chip, under everything: a footnote to the
            page, not part of the grid's caption. */}
        {listing && (cold ? coldShown : canvases !== null) && (
          <div className="canvases-foot">
            <MirrorChip
              mirror={referenceMirror.mirror}
              starting={referenceMirror.starting}
              onRun={() => void referenceMirror.run()}
            />
          </div>
        )}
      </div>
      {clash && (
        <Modal
          title="Open existing or create new copy"
          onClose={() => setClash(null)}
          footer={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setClash(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  const { scope, canvas, existing } = clash;
                  setClash(null);
                  void onOpenExisting(scope, canvas, existing);
                }}
              >
                Open existing
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const { scope, canvas } = clash;
                  setClash(null);
                  void runCopy(scope, canvas);
                }}
              >
                Create new copy
              </button>
            </>
          }
        >
          <p>
            You already have a canvas called <b>{clash.existing.name}</b>. Open it, or make a new
            copy called{" "}
            <b>{copyName(clash.canvas.name, new Set((canvases ?? []).map((c) => c.name.toLowerCase())))}</b>.
          </p>
        </Modal>
      )}
      {deleteTarget && (
        <Modal
          title={`Delete ${canvasDisplayName(deleteTarget.name)}?`}
          busy={deleteCanvasBusy}
          onClose={() => {
            if (!deleteCanvasBusy) setDeleteTarget(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={deleteCanvasBusy}
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                aria-disabled={deleteCanvasBusy}
                onClick={() => void onConfirmDelete()}
              >
                {deleteCanvasBusy ? "Deleting…" : "Delete canvas"}
              </button>
            </>
          }
        >
          <p>
            This deletes the canvas from your Fused account
            {deleteTarget.cloned ? " and removes its local folder on this machine" : ""}.
          </p>
          <p>
            <b>This is permanent and cannot be undone.</b>
          </p>
          {deleteCanvasErr && (
            <div role="alert">
              <p className="deploy-error">{deleteCanvasErr}</p>
              <FixButton fix={deleteCanvasFix} />
            </div>
          )}
        </Modal>
      )}
      {creating && env && (
        <NewCanvasDialog
          envLabel={envInfo(env, status).tag}
          canvasesDir={canvasesDir ? contractHome(canvasesDir, home) : null}
          existingNames={existingNames}
          onCreate={onCreate}
          onClose={() => setCreating(false)}
        />
      )}
      {uploadFile && env && (
        <NewCanvasDialog
          envLabel={envInfo(env, status).tag}
          canvasesDir={canvasesDir ? contractHome(canvasesDir, home) : null}
          existingNames={existingNames}
          upload={uploadFile}
          onCreate={onImport}
          onClose={() => setUploadFile(null)}
        />
      )}
      {settingsOpen && (
        <FusedSettingsModal
          onClose={() => {
            settingsDismissedRef.current = true;
            setSettingsOpen(false);
          }}
          onSaved={() => {
            setSettingsOpen(false);
            setError(null);
            void refresh();
          }}
        />
      )}
      {deploymentEdit && (
        <DeploymentDialog
          envKey={deploymentEdit}
          status={status}
          onClose={() => setDeploymentEdit(null)}
          onSaved={() => {
            setDeploymentEdit(null);
            setError(null);
            void refresh();
          }}
          onRemoved={() => {
            setDeploymentEdit(null);
            setError(null);
            // Its key is gone: back to the default environment.
            const fallback = status && isKnownEnv(status, status.workbench_env) ? status.workbench_env : "prod";
            if (fallback !== env) onPickEnv(fallback);
            else void refresh();
          }}
        />
      )}
    </div>
  );
}
