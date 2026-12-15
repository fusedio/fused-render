// Data hooks for the widgets whose content is fetched. The apps and sessions
// effects are Home's former strip effects, moved here unchanged apart from
// `rows`: a 2x2 widget draws two rows, so it asks for twice the cards a row fits.
import { useCallback, useEffect, useRef, useState } from "react";
import { pauseWhileHidden } from "@platform/lib/pause-while-hidden";
import {
  getAppsPage,
  getHomeApps,
  getHomeClaudeSessionFolders,
  type AppInfo,
  type ClaudeSessionFolder,
  type Task,
} from "@platform/lib/api";
import { useCurrentAppsChanged, TASKS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { api as botsApi, type Bot } from "@apps/bots/lib/api";
import { BOTS_ACTIVITY_KEY, BOTS_CHANGED_EVENT } from "@platform/lib/botsPulse";
import {
  getCanvasesStatus,
  isKnownEnv,
  listCanvases,
  type CanvasEntry,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { listDir, onPrefsWrittenElsewhere, type FsEntry } from "@platform/lib/api";
import { remoteBuckets, remoteRemoveIndex, remoteSyncNow, type RemoteBucketsResult } from "@platform/lib/remote";
import type { AppsSort } from "./layout";
import { MAX_ROW } from "./strip";
import { isDraftTask, sortForList } from "../tasks-lib";
import { readListingOnce } from "../tasksPulse";

export const APPS_PAGE = 48;

/** True once every catalog app is loaded: the running count reaches the
    server's total, or a page came back empty. */
export function pageDone(loaded: number, received: number, total: number): boolean {
  return received === 0 || loaded + received >= total;
}

/** The app catalog (recency-then-name order) for the icons strip, paged
    lazily. Nothing is fetched on mount; the strip calls `loadMore` when it is
    scrolled near its end (or does not yet overflow), and each call appends the
    next APPS_PAGE apps. Calls while a request is pending, while disabled, or
    once `done` are no-ops. A failed page leaves state unchanged. An
    apps-changed announcement resets to empty so the strip asks again. */
export function usePagedApps(enabled: boolean) {
  const [all, setAll] = useState<AppInfo[]>([]);
  const [done, setDone] = useState(false);
  const loaded = useRef<AppInfo[]>([]);
  const doneRef = useRef(false);
  const inFlight = useRef(false);
  const gen = useRef(0);
  useCurrentAppsChanged(() => {
    gen.current += 1;
    inFlight.current = false;
    loaded.current = [];
    doneRef.current = false;
    setAll([]);
    setDone(false);
  });
  const loadMore = useCallback(() => {
    if (!enabled || doneRef.current || inFlight.current) return;
    inFlight.current = true;
    const g = gen.current;
    getAppsPage({ offset: loaded.current.length, limit: APPS_PAGE }).then(
      (r) => {
        if (g !== gen.current) return;
        inFlight.current = false;
        const fin = pageDone(loaded.current.length, r.apps.length, r.total);
        loaded.current = [...loaded.current, ...r.apps];
        doneRef.current = fin;
        setAll(loaded.current);
        setDone(fin);
      },
      () => {
        if (g === gen.current) inFlight.current = false;
      },
    );
  }, [enabled]);
  return { all, loadMore, done };
}

/** Fused apps — hydrate the recent row first. The server only scans the full
    workspace when valid recents do not fill it, preserving discovery without
    charging returning visits for an exhaustive walk.
    Both row fetches ask for `limit * rows + 1`: one extra item so the cards
    strip has a next card to peek in at its right edge. Never a fixed MAX_ROW —
    that reintroduces the exhaustive workspace walk documented in strip.ts. */
export function useHomeApps(limit: number | null, rows: number, sort: AppsSort = "opened") {
  const [apps, setApps] = useState<AppInfo[] | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  // Bumped on the desk-changed announcement (an icon picked from the sidebar
  // while this row is on screen) so the cards redraw with the new icon.svg.
  // Refetch in place: `apps` is not cleared, so the row never flashes back to
  // skeletons.
  const [appsNonce, setAppsNonce] = useState(0);
  // Bumped by the Retry button of the error state.
  const [retry, setRetry] = useState(0);
  useCurrentAppsChanged(() => setAppsNonce((n) => n + 1));
  useEffect(() => {
    if (limit === null) return;
    let alive = true;
    getHomeApps(Math.min(limit * rows + 1, MAX_ROW), sort).then(
      (r) => {
        if (!alive) return;
        // Empty on a brand-new install is the answer: the Community page is
        // where a new user gets apps (the startup showcase clone this used
        // to wait for is gone, 2026-10-29).
        setAppsError(null);
        setApps(r.apps.slice(0, MAX_ROW));
      },
      (e: Error) => {
        if (!alive) return;
        setApps([]);
        setAppsError(e.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [limit, rows, sort, appsNonce, retry]);
  return { apps, appsError, retry: () => (setApps(null), setAppsError(null), setRetry((n) => n + 1)) };
}

/** Claude session folders — Home's endpoint orders transcript mtimes first,
    then opens only enough newest JSONL files to fill the row. */
export function useHomeSessions(limit: number | null, rows: number) {
  const [sessions, setSessions] = useState<ClaudeSessionFolder[] | null>(null);
  useEffect(() => {
    if (limit === null) return;
    let alive = true;
    getHomeClaudeSessionFolders(Math.min(limit * rows + 1, MAX_ROW)).then(
      (r) => alive && setSessions(r.folders.slice(0, MAX_ROW)),
      () => alive && setSessions([]),
    );
    return () => {
      alive = false;
    };
  }, [limit, rows]);
  return sessions;
}

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  retry: () => void;
  /** Refetch, keeping the data and error already shown. */
  refresh: () => void;
}

/** Fetch on mount, refetch every `pollMs` (0: never), on the optional
    window `event` and on a `storage` write to the optional `storageKey` (the
    same change made in another document), and again whenever `key` changes (what `load` reads).
    A failed fetch sets `error`, keeps the data already shown and keeps polling.
    `retry` clears both, then refetches.

    `load` is told whether this fetch answers something that just CHANGED —
    the `event`, a `retry` or a `refresh` — rather than the mount or the clock.
    A loader reading a copy that something else keeps fresh (the tasks listing
    feed) can then take the copy on the clock and wait for a new read after a
    change; every other loader ignores it. */
function useAsyncResource<T>(
  load: (changed: boolean) => Promise<T>,
  opts: { pollMs: number; event?: string; storageKey?: string; errorText: string; key?: string },
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  /** Set by a bump that announces a change, spent by the fetch it causes. */
  const changedRef = useRef(false);
  const { pollMs, event, storageKey, errorText, key } = opts;
  useEffect(() => {
    const bump = () => setNonce((n) => n + 1);
    const onEvent = () => {
      changedRef.current = true;
      bump();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === storageKey) onEvent();
    };
    if (event) window.addEventListener(event, onEvent);
    if (storageKey) window.addEventListener("storage", onStorage);
    // Hidden windows skip the tick and catch up once on return.
    const gated = pauseWhileHidden(bump);
    const t = pollMs > 0 ? setInterval(gated, pollMs) : undefined;
    return () => {
      if (event) window.removeEventListener(event, onEvent);
      if (storageKey) window.removeEventListener("storage", onStorage);
      if (t !== undefined) clearInterval(t);
      gated.cancel();
    };
  }, [pollMs, event, storageKey]);
  useEffect(() => {
    let alive = true;
    const changed = changedRef.current;
    changedRef.current = false;
    loadRef.current(changed).then(
      (r) => {
        if (!alive) return;
        setError(null);
        setData(r);
      },
      (e: Error) => alive && setError(e.message || errorText),
    );
    return () => {
      alive = false;
    };
  }, [nonce, errorText, key]);
  return {
    data,
    error,
    retry: () => {
      setData(null);
      setError(null);
      changedRef.current = true;
      setNonce((n) => n + 1);
    },
    refresh: () => {
      changedRef.current = true;
      setNonce((n) => n + 1);
    },
  };
}

export interface HomeTasks {
  tasks: Task[];
  drafts: number;
  archived: number;
}

/** Split the task list for the Home Tasks widget: what it shows (everything but
    archived and drafts, done included) plus the counts of what it left out, so
    an empty widget can say why. In the TASKS PAGE'S LIST ORDER (tasks-lib
    .sortForList: lane by lane — upcoming, queued, in progress, needs you,
    done — each lane by its own clock, drafts and waiting cards hoisted), not
    a plain last-active sort: a widget that ordered the same rows differently
    from the page its "See all" opens read as shuffled (Akshil, 2026-10-27). */
export function splitHomeTasks(all: Task[]): HomeTasks {
  const archived = all.filter((t) => t.status === "archived").length;
  const drafts = all.filter((t) => t.status !== "archived" && isDraftTask(t)).length;
  const tasks = sortForList(all.filter((t) => t.status !== "archived" && !isDraftTask(t)));
  return { tasks, drafts, archived };
}

export function homeTasks(all: Task[]): Task[] {
  return splitHomeTasks(all).tasks;
}

/** The document's held listing (`tasksPulse.readListingOnce`), not a download
    of its own: on the 15 s clock the rows the feed already keeps fresh; after
    a change (the event, a row's own action, Retry) a read that starts now. */
const loadHomeTasks = (changed: boolean) =>
  readListingOnce({ fresh: changed }).then(splitHomeTasks);
const loadHomeBots = () => botsApi.status({ cursors: {}, shot_for: "", fast: true }).then((r) => r.bots ?? []);

/** Recent tasks (everything but archived and drafts), newest first — refetched when anything
    announces a task change, and on a slow beat so a run finishing in the
    background shows up. */
export function useHomeTasks(): AsyncState<HomeTasks> {
  return useAsyncResource(loadHomeTasks, {
    pollMs: 15000,
    event: TASKS_CHANGED_EVENT,
    errorText: "Couldn't load tasks.",
  });
}

/** Bots from the bots status endpoint, polled gently while mounted — and read
    again the moment a bot changes here or in another window (a pin, a read
    mark, an Ignore: botsPulse `announceBotsChanged`, D1698), so the card's
    order agrees with the Bots page and the left bar's faces. */
export function useHomeBots(): AsyncState<Bot[]> {
  return useAsyncResource(loadHomeBots, {
    pollMs: 10000,
    event: BOTS_CHANGED_EVENT,
    storageKey: BOTS_ACTIVITY_KEY,
    errorText: "Couldn't reach bots.",
  });
}

/** One request in flight at a time, shared by every caller: the add sheet
    draws each widget once per format, and two previews must not mean two
    identical fetches. */
function shared<T>(load: () => Promise<T>): () => Promise<T> {
  let flight: Promise<T> | null = null;
  return () => {
    if (!flight) flight = load().finally(() => (flight = null));
    return flight;
  };
}

/** Dot-names are hidden, folders come first, then by name (Finder's order). */
export function visibleEntries<E extends { name: string; is_dir: boolean }>(entries: E[]): E[] {
  return entries
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.is_dir ? -1 : 1));
}

/** Single-flight `shared` per folder, built once per folder (not per render). */
const dirLoaders = new Map<string, () => Promise<FsEntry[]>>();
function dirLoader(dir: string): () => Promise<FsEntry[]> {
  let load = dirLoaders.get(dir);
  if (!load) {
    load = shared(() => listDir(dir).then((r) => visibleEntries(r.entries)));
    dirLoaders.set(dir, load);
  }
  return load;
}

/** One listing page of a local folder (the Local files widget: the home
    folder). Re-read on a slow beat so a new download shows up. The caller
    mounts this only once `dir` is known. */
export function useHomeDirListing(dir: string): AsyncState<FsEntry[]> {
  return useAsyncResource(dirLoader(dir), {
    pollMs: 60000,
    errorText: "Couldn't list this folder.",
    key: dir,
  });
}

/** Fired to re-read the S3 bucket list now (the S3 page's Refresh all). */
export const S3_BUCKETS_CHANGED_EVENT = "fused:s3-buckets-changed";

/** How long after "sync now" to re-read the list: long enough for the
    server to have marked the buckets it is syncing. */
const S3_REFRESH_RELOAD_MS = 1500;

/** "Refresh now": ask the server to re-sync every selected index, then
    re-read the list (every `useS3Buckets` hears it). With `id`, that index is
    added to the selection first (a row's Sync on the S3 page). Resolves once
    the re-read is asked for; rejects with the server's error when the sync
    could not start. */
export function refreshS3Buckets(id?: string): Promise<void> {
  return remoteSyncNow(id).then(rereadS3BucketsSoon);
}

/** Remove one index from this computer (the S3 page's row Remove), then
    re-read the list. Rejects with the server's error. */
export function removeS3Index(id: string): Promise<void> {
  return remoteRemoveIndex(id).then(rereadS3BucketsSoon);
}

function rereadS3BucketsSoon(): Promise<void> {
  return new Promise<void>((resolve) =>
    window.setTimeout(() => {
      window.dispatchEvent(new Event(S3_BUCKETS_CHANGED_EVENT));
      resolve();
    }, S3_REFRESH_RELOAD_MS),
  );
}

const loadS3Buckets = shared(() => remoteBuckets());

/** The indexed S3 buckets, public first (the server's order). Re-read on a
    slow beat so a new index shows up, on a quick one while any bucket is
    syncing (so "syncing…" turns into a count), at once on
    S3_BUCKETS_CHANGED_EVENT, and when the default environment moves. */
export function useS3Buckets(): AsyncState<RemoteBucketsResult> {
  const [busy, setBusy] = useState(false);
  const res = useAsyncResource(loadS3Buckets, {
    pollMs: busy ? 4000 : 30000,
    event: S3_BUCKETS_CHANGED_EVENT,
    errorText: "Couldn't reach S3.",
  });
  // The whole list fetching counts too: a newly chosen default environment's
  // first pass answers `state: "fetching"` with no buckets yet.
  const nowBusy =
    res.data?.state === "fetching" || !!res.data?.buckets.some((b) => b.syncing || b.state === "fetching");
  useEffect(() => setBusy(nowBusy), [nowBusy]);
  // S3 lists the DEFAULT environment's buckets: when a prefs write (the
  // Preferences row, in this window or any other — the broadcast reaches the
  // writing page too) names another one than the list on screen came from,
  // re-read now and again once the sync the server started by itself has
  // marked its buckets (an empty, not-yet-syncing list would otherwise wait
  // out the slow poll). Not refreshS3Buckets: that would ask for a second sync.
  // The env last listed or announced. A ref, so a re-read landing does not
  // re-subscribe and cancel the delayed re-read below.
  const seenEnvRef = useRef<string | null>(null);
  const listedEnv = res.data?.env ?? null;
  useEffect(() => {
    if (listedEnv) seenEnvRef.current = listedEnv;
  }, [listedEnv]);
  useEffect(() => {
    const timers: number[] = [];
    const reload = () => window.dispatchEvent(new Event(S3_BUCKETS_CHANGED_EVENT));
    const off = onPrefsWrittenElsewhere((p) => {
      const next = p.workbench?.env;
      if (!next || next === seenEnvRef.current) return;
      seenEnvRef.current = next;
      reload();
      timers.push(window.setTimeout(reload, S3_REFRESH_RELOAD_MS));
    });
    return () => {
      off();
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, []);
  return res;
}

export type HomeCanvases =
  | { kind: "ok"; env: WorkbenchEnv; canvases: CanvasEntry[]; stale: boolean }
  | { kind: "no-cli" }
  | { kind: "signed-out" }
  | { kind: "no-env" };

/** Canvases in the default workbench environment (the Canvases page's own
    first pick), newest update first. A missing CLI or sign-in is a state the
    widget explains, not an error. */
let canvasesFreshNext = false;

async function loadHomeCanvases(): Promise<HomeCanvases> {
  const status = await getCanvasesStatus();
  if (!status.cli_found) return { kind: "no-cli" };
  const env = isKnownEnv(status, status.workbench_env) ? status.workbench_env : null;
  if (!env) return { kind: "no-env" };
  if (!status.logged_in) return { kind: "signed-out" };
  // Stale-while-revalidate, as the Canvases page does: the disk baseline
  // paints first, and a `stale` answer makes the next read ask with fresh=1.
  const fresh = canvasesFreshNext;
  canvasesFreshNext = false;
  const { canvases, stale } = await listCanvases(env, fresh);
  const sorted = canvases.slice().sort((a, b) => (b.updated_at ?? b.mtime ?? 0) - (a.updated_at ?? a.mtime ?? 0));
  return { kind: "ok", env, canvases: sorted, stale: stale && !fresh };
}

const loadHomeCanvasesShared = shared(loadHomeCanvases);

/** Polls slowly (a fresh read costs a control-plane round trip): each beat
    paints the baseline, then re-reads fresh when it was stale. */
export function useHomeCanvases(): AsyncState<HomeCanvases> {
  const state = useAsyncResource(loadHomeCanvasesShared, { pollMs: 5 * 60000, errorText: "Couldn't load canvases." });
  const { data, refresh } = state;
  useEffect(() => {
    if (data?.kind === "ok" && data.stale) {
      canvasesFreshNext = true;
      refresh();
    }
    // `refresh` is a new function every render; only a new answer matters.
  }, [data]);
  return state;
}
