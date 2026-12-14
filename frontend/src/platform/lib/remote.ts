// Remote (S3) locations: typed wrappers over /api/remote/* and
// /api/remote-index/*, plus the address helpers the explorer's location
// plumbing shares. A folder opens in every bucket the signed-in account has
// an index for (`remoteBuckets` lists them), any other is `unsupported_bucket`;
// a file opens in any bucket while signed in (the Fused server signs it). An `s3://bucket/key` string is an explorer LOCATION (the
// thing the address bar, tab title and history hold), never a filesystem
// path — no local route (/api/fs/*, listing, index, git) may receive one.
// Opening a remote file downloads it into the server's cache; the viewer then
// renders `RemoteStat.path`, the cached local copy.
//
// Same transport as every other wrapper (`getJson`/`postJson` in ./api), so the
// ambient headers and the X-Fused write guard come for free. A failure is
// rethrown as a `RemoteApiError` carrying the server's `code` — the view page
// picks its message by code, not by parsing text.
import { getJson, postJson } from "./api";
import type { HttpError, TemplateEntry } from "./api";
import { isRemoteLocation } from "./path-url";

/** The server's size threshold above which an uncached file asks first
 *  (`remote_fetch.WARN_BYTES`). `RemoteStat.warn_bytes` is authoritative;
 *  this is the fallback for a stat that predates the field. */
export const REMOTE_WARN_BYTES = 100 * 1024 * 1024;

type RemoteErrorCode =
  | "disabled"
  | "bad_url"
  | "not_found"
  | "not_public"
  | "network"
  | "unsupported_bucket"
  // No Fused sign-in to look indexes up with (split from unsupported_bucket:
  // this one has a fix, the sign-in screen).
  | "signed_out"
  | "index_not_ready"
  | "no_space"
  | "unknown_download"
  | "internal";

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "disabled",
  "bad_url",
  "not_found",
  "not_public",
  "network",
  "unsupported_bucket",
  "signed_out",
  "index_not_ready",
  "no_space",
  "unknown_download",
  "internal",
]);

/** A remote route's refusal (or a request that never reached the server, as
 *  `network`). `code` is the server's `code` field when it sent one. */
export class RemoteApiError extends Error {
  readonly code: RemoteErrorCode;
  readonly status: number | null;
  constructor(code: RemoteErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = "RemoteApiError";
    this.code = code;
    this.status = status;
  }
}

function codeForStatus(status: number): RemoteErrorCode {
  if (status === 400) return "bad_url";
  if (status === 404) return "not_found";
  if (status === 429 || status === 502 || status === 503 || status === 504) return "network";
  return "internal";
}

// Folds whatever `getJson`/`postJson` threw into a RemoteApiError. An
// HttpError carries the parsed body (`{error, code}`); a non-JSON body (a route
// this server does not have yet answering an HTML 404) makes `res.json()`
// reject with a SyntaxError, which becomes `internal`; only a fetch that never
// connected becomes `network`. An abort is rethrown untouched so callers can
// ignore it.
function toRemoteError(err: unknown): unknown {
  if (err instanceof RemoteApiError) return err;
  if (err instanceof Error && err.name === "AbortError") return err;
  const http = err as HttpError | null;
  if (http && typeof http === "object" && typeof http.status === "number") {
    const body = http.body as { code?: unknown } | null | undefined;
    const raw = body && typeof body.code === "string" ? body.code : "";
    const code = KNOWN_CODES.has(raw) ? (raw as RemoteErrorCode) : codeForStatus(http.status);
    return new RemoteApiError(code, http.message || `HTTP ${http.status}`, http.status);
  }
  // The server answered, but not with JSON (a proxy's HTML error page, a route
  // this server lacks): the request reached something, so this is not a
  // connection problem.
  if (err instanceof SyntaxError) return new RemoteApiError("internal", "Unexpected answer from the app", null);
  const message = err instanceof Error && err.message ? err.message : "The request did not reach the server";
  return new RemoteApiError("network", message, null);
}

async function wrap<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    throw toRemoteError(err);
  }
}

// -- Address helpers ---------------------------------------------------------

// `isRemoteLocation` lives in ./path-url (dependency-free, so the URL codec can
// use it without importing this module's transport); re-exported here as part
// of the remote surface.
export { isRemoteLocation };

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// The contract's three HTTPS spellings: `s3.<region>.amazonaws.com/<bucket>/…`,
// `<bucket>.s3.amazonaws.com/…` and `<bucket>.s3.<region>.amazonaws.com/…`.
const PATH_STYLE_HOST_RE = /^s3\.[a-z0-9-]+\.amazonaws\.com$/;
const VHOST_RE = /^(.+)\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Canonicalises typed or pasted text to `s3://<bucket>/<key>`, or null when it
 * is not an S3 address. Accepts the canonical form (a bare `s3://bucket` gains
 * its root `/`) and the contract's three HTTPS spellings. A key's trailing `/`
 * (a prefix) is kept. Does not decide file vs folder — the server's stat does.
 */
export function canonicalRemoteUrl(input: string): string | null {
  // Leading whitespace only, for an s3:// address: a key may legally END in a
  // space, and trimming it would make that object unaddressable. A pasted
  // HTTPS link has its key percent-encoded, so trimming both ends is safe.
  let text = input.replace(/^\s+/, "");
  if (!text) return null;
  if (/^s3:\/\//i.test(text)) {
    const rest = text.slice(5);
    const slash = rest.indexOf("/");
    const bucket = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
    const key = slash < 0 ? "" : rest.slice(slash + 1);
    return BUCKET_RE.test(bucket) ? `s3://${bucket}/${key}` : null;
  }
  text = text.trim();
  if (!/^https:\/\//i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  // `pathname` is percent-encoded; S3 keys are not.
  const path = safeDecode(url.pathname.replace(/^\/+/, ""));
  let bucket: string;
  let key: string;
  if (PATH_STYLE_HOST_RE.test(host)) {
    const slash = path.indexOf("/");
    bucket = slash < 0 ? path : path.slice(0, slash);
    key = slash < 0 ? "" : path.slice(slash + 1);
  } else {
    const m = VHOST_RE.exec(host);
    if (!m) return null;
    bucket = m[1];
    key = path;
  }
  bucket = bucket.toLowerCase();
  return BUCKET_RE.test(bucket) ? `s3://${bucket}/${key}` : null;
}

/** The S3 home: the bare `s3://` location (no bucket), the page that lists
 *  every index the account has. The URL codec already spells it
 *  `/explorer/view/s3%3A` (path-url.ts rootedFsPath). Not a
 *  `canonicalRemoteUrl` answer: that one names an object or a prefix. */
export const REMOTE_HOME = "s3://";

/** Is this the S3 home location, or typed text that means it (`s3://` in
 *  any case, surrounding space ignored)? */
export function isRemoteHome(text: string | null | undefined): boolean {
  return typeof text === "string" && /^s3:\/\/$/i.test(text.trim());
}

/** Splits a canonical `s3://bucket/key` into its parts. Null if not remote. */
export function parseRemoteLocation(loc: string): { bucket: string; key: string } | null {
  if (!isRemoteLocation(loc)) return null;
  const rest = loc.slice(5);
  const slash = rest.indexOf("/");
  return slash < 0 ? { bucket: rest, key: "" } : { bucket: rest.slice(0, slash), key: rest.slice(slash + 1) };
}

/** The folder one up from an S3 location (the crumb bar's Up): the prefix
 *  above it (`s3://b/a/`), the S3 home above a bucket's root, and null at
 *  the S3 home itself or for a non-S3 location. A file's is its folder. */
export function remoteParent(loc: string): string | null {
  const p = parseRemoteLocation(loc);
  if (!p || !p.bucket) return null;
  const segs = p.key.split("/").filter((s) => s.length > 0);
  if (segs.length === 0) return REMOTE_HOME;
  const up = segs.slice(0, -1);
  return `s3://${p.bucket}/` + (up.length ? up.join("/") + "/" : "");
}

// -- Wire types --------------------------------------------------------------

export interface RemoteStat {
  url: string;
  bucket: string;
  key: string;
  name: string;
  kind: "file" | "dir";
  size: number | null;
  mtime: number | null;
  etag: string | null;
  cached: boolean;
  /** The cached local copy — only when `cached`. */
  path: string | null;
  warn_bytes: number;
  /** The modes the object opens in before it is downloaded (D1492): the
   *  registry's list for its name, without native or non-streaming gated modes. `stream`
   *  marks a template that reads the `s3://` address itself (its
   *  pyproject.toml `[tool.fused-render.template] stream`); the others open
   *  on a downloaded copy. Absent from an older server; empty for a folder. */
  templates?: RemoteTemplateEntry[];
}

export interface RemoteTemplateEntry extends TemplateEntry {
  stream: boolean;
}

/** One row of a folder listing. A folder's `size` and `mtime` are its whole
 *  subtree's (bytes, newest file); null from a server older than that. */
export interface RemoteEntry {
  url: string;
  name: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
}

interface RemoteListResult {
  url: string;
  entries: RemoteEntry[];
  cursor: string | null;
}

interface RemoteFetchStart {
  id: string;
  state: "running" | "done";
}

export interface RemoteFetchState {
  state: "running" | "done" | "error" | "cancelled";
  done: number;
  total: number | null;
  path: string | null;
  error: string | null;
  code: RemoteErrorCode | null;
}

export interface RemoteRankHit {
  url: string;
  /** A folder hit's `key` and `url` end in "/"; its size and mtime are null. */
  key: string;
  is_dir: boolean;
  size: number | null;
  mtime: number | null;
}

export interface RemoteRankResult {
  ready: boolean;
  hits: RemoteRankHit[];
  total: number;
  truncated: boolean;
}

/** One index the signed-in account can read: a whole bucket (`prefix` "")
 *  or one prefix of it (ends in "/"). `url` is where it opens. `rows`,
 *  `version`, `bytes`, `newest`, `store_bytes` and `synced_at` (times in
 *  epoch seconds) are set only while `state` is "ready"; `syncing` can be
 *  true on a ready index (a newer copy is coming); `error` is the last
 *  sync's failure, if any. `server_version` is what the server is at (a
 *  copy that is behind holds a smaller `version`); `crawled` is false while
 *  the server has not finished its first listing of the bucket;
 *  `store_bytes` is what the copy takes on this disk. */
export interface RemoteBucket {
  id: string;
  bucket: string;
  prefix: string;
  url: string;
  is_public: boolean;
  state: "absent" | "fetching" | "ready" | "error";
  syncing: boolean;
  rows: number;
  version: number | null;
  server_version?: number | null;
  crawled?: boolean;
  bytes?: number | null;
  newest?: number | null;
  store_bytes?: number | null;
  synced_at: number | null;
  checked_at?: number | null;
  error: string | null;
  /** Kept on this computer: the selection (prefs `remote_index_selected`)
   *  names it, or there is no selection ("all"). An unselected index is
   *  never downloaded or updated; a copy it already has stays on disk.
   *  Absent from an older server: read as true. */
  selected?: boolean;
  /** What its first download costs: the size of the server's snapshot file
   *  and the files it lists. Null while the index has no snapshot yet
   *  (still being indexed); absent from an older server. */
  download_bytes?: number | null;
  download_rows?: number | null;
}

/** Public indexes first (the server's order). Signed out: `signed_in` false
 *  and no buckets. `error` is a sync problem that is not one bucket's. The
 *  totals (`rows`, `bytes`, `store_bytes`) sum the ready indexes; `env` is
 *  the Fused environment the indexes come from; `checked_at` is the last
 *  check for changes (epoch seconds). `selection` is "all" until a list of
 *  indexes has been picked (the setup wizard, a row's Sync), "custom" after;
 *  `held` is true while a Workbench first run has not picked yet, when the
 *  server reads which indexes exist and downloads nothing. Both absent from
 *  an older server ("all", not held). */
export interface RemoteBucketsResult {
  signed_in: boolean;
  selection?: "all" | "custom";
  held?: boolean;
  state?: "absent" | "fetching" | "ready" | "error";
  error: string | null;
  env?: string | null;
  rows?: number | null;
  bytes?: number | null;
  store_bytes?: number | null;
  checked_at?: number | null;
  buckets: RemoteBucket[];
}

// -- Routes ------------------------------------------------------------------

export function remoteStat(url: string, opts: { signal?: AbortSignal } = {}): Promise<RemoteStat> {
  return wrap(getJson<RemoteStat>("/api/remote/stat?url=" + encodeURIComponent(url), { signal: opts.signal }));
}

export function remoteList(
  url: string,
  opts: { cursor?: string | null; signal?: AbortSignal } = {},
): Promise<RemoteListResult> {
  const params = new URLSearchParams({ url });
  if (opts.cursor) params.set("cursor", opts.cursor);
  return wrap(getJson<RemoteListResult>("/api/remote/list?" + params.toString(), { signal: opts.signal }));
}

/** Starts (or joins) the download of one object into the cache. */
export function remoteFetch(url: string): Promise<RemoteFetchStart> {
  return wrap(postJson<RemoteFetchStart>("/api/remote/fetch", { url }));
}

export function remoteFetchStatus(id: string): Promise<RemoteFetchState> {
  return wrap(getJson<RemoteFetchState>("/api/remote/fetch/status?id=" + encodeURIComponent(id)));
}

export function remoteFetchCancel(id: string): Promise<{ ok: boolean }> {
  return wrap(postJson<{ ok: boolean }>("/api/remote/fetch/cancel", { id }));
}

/** Ranked search over every indexed bucket (each hit's `url` names its own
 *  bucket; `s3://` lists the buckets, `s3://<bucket>/<text>` searches inside
 *  one). Flag off or no store answers 200 `{ready:false, hits:[]}`, not an
 *  error. `under` (an `s3://` folder
 *  address) scopes it to that folder's subtree — the S3 folder view's own
 *  search box; hit keys stay whole bucket keys. */
export function remoteRank(
  query: string,
  opts: { signal?: AbortSignal; limit?: number; ranked?: boolean; under?: string } = {},
): Promise<RemoteRankResult> {
  const params = new URLSearchParams({ q: query });
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.ranked !== undefined) params.set("ranked", String(opts.ranked));
  if (opts.under) params.set("under", opts.under);
  return wrap(getJson<RemoteRankResult>("/api/remote-index/rank?" + params.toString(), { signal: opts.signal }));
}

/** The server's cap on addresses per `/api/remote/exists` call (`EXISTS_MAX`). */
export const REMOTE_EXISTS_MAX = 200;

export interface RemoteExistsAnswer {
  exists: boolean;
  is_dir: boolean;
  /** A file address no index covers: not checked, assumed to open (any
   *  bucket's file does while signed in). */
  assumed?: boolean;
}

/** Which addresses the signed-in account's LOCAL indexes hold — no S3 read,
 *  no Fused call. Keyed by the address as sent. A file address no index
 *  covers answers `exists: true, assumed: true`. Switch off, signed out or a
 *  malformed address answer `exists: false`. At
 *  most `REMOTE_EXISTS_MAX` per call. */
export function remoteExists(urls: string[]): Promise<{ results: Record<string, RemoteExistsAnswer> }> {
  return wrap(postJson<{ results: Record<string, RemoteExistsAnswer> }>("/api/remote/exists", { urls }));
}

/** The indexes the signed-in account can read, each with its sync state. */
export function remoteBuckets(opts: { signal?: AbortSignal } = {}): Promise<RemoteBucketsResult> {
  return wrap(getJson<RemoteBucketsResult>("/api/remote/buckets", { signal: opts.signal }));
}

/** "Refresh now": the server re-reads which indexes exist and syncs every
 *  selected one that moved, in the background. With `id`, that index is
 *  added to the selection first (a no-op while the selection is "all"), so
 *  an index not on this computer starts its first download. Resolves as soon
 *  as that is started. */
export function remoteSyncNow(id?: string): Promise<{ ok: boolean }> {
  return wrap(postJson<{ ok: boolean }>("/api/remote-index/sync", id ? { id } : {}));
}

/** Drop one index from this computer: it leaves the selection (so it is
 *  never downloaded or updated again until it is synced) and its local copy
 *  is deleted. Resolves once that is done. */
export function remoteRemoveIndex(id: string): Promise<{ ok: boolean }> {
  return wrap(postJson<{ ok: boolean }>("/api/remote-index/remove", { id }));
}

/** Write the whole selection: only these indexes are downloaded and kept up
 *  to date (unknown ids are dropped server-side; an empty list keeps none).
 *  Copies already on disk stay. Starts a sync. */
export function remoteSelectIndexes(ids: string[]): Promise<{ ok: boolean }> {
  return wrap(postJson<{ ok: boolean }>("/api/remote-index/select", { ids }));
}
