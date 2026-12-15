// The S3 home: the explorer's bare `s3://` location (platform/lib/remote.ts
// REMOTE_HOME, URL `/explorer/view/s3%3A`). A folder view (D1672): each S3
// index attached to the signed-in account is a folder row in the explorer's
// own row markup (s3-home-lib.ts decides name, order and whether it opens),
// searched from the crumb bar's own box, as a bucket's folder is (the
// merged search field, SearchField.tsx). After the rows, one fold holds the
// dashboard: which bucket (or prefix of one), who can read it, its counts,
// how its local copy stands against the server's, and "Refresh all".
//
// Which indexes this computer keeps is a selection (picked in the setup
// wizard's index step; prefs `remote_index_selected`). "Refresh all" and a
// row's Retry sync the selection; an index left out of it reads "Not on this
// computer" with its download size, and its own Sync adds it and starts its
// download. A kept one has Remove (asked once, in the row), which drops it
// from the selection and deletes its copy. Each row's Open and keep/remove
// slot sit in the same place on every row. The totals are the server's sums
// over copies on disk, so a removal lowers them.
//
// App.tsx mounts this instead of RemoteView for that one location, in the same
// column frame and under the same crumb bar, whose S3 crumbs
// (listing/remote-crumbs.tsx) lead back here from every S3 address.
//
// Data: shell/home/data.ts `useS3Buckets` (the Home S3 tile's own hook: a
// quick poll while anything syncs, a slow one otherwise, re-read on
// S3_BUCKETS_CHANGED_EVENT) and `refreshS3Buckets`. A row's sync state is
// platform/lib/remote-sync.ts. Search asks every bucket at once (useRemoteHits,
// apps/explorer/RemoteHitsGroup.tsx) and draws the hits as a folder search
// draws its own (Listing.tsx), under the scope switch with "All S3" selected.
// A bucket's "All S3" lands here with its query (`?q=`) and itself as `?sel=`
// (search-scope.ts allS3Hop), which adds that folder's chip to lead back, as a
// local folder's chip does from "This Mac". The `⋮`, the bar's right-click
// and the background's hold a bucket's folder menu: Open in New Tab, Copy
// path, Refresh (every bucket); a bucket row's right-click, an S3 folder
// row's: Open in New Tab, Copy path (D1702).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { Button, buttonVariants } from "@platform/shadcn/ui/button";
import { Badge } from "@platform/shadcn/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/shadcn/ui/collapsible";
import { iconForEntry } from "@platform/ui/FileIcons";
import { acquireOverlay, isOverlayOpen, releaseOverlay } from "@platform/lib/ui-overlay";
import { formatMtime, formatMtimeFull, formatSize, timeAgo } from "@platform/lib/format";
import { useDocumentTitle } from "@platform/lib/hooks";
import { IS_WS_FRAME, navigate, navigateUrl, replaceSearch, spaLinkProps, urlForFsPath } from "@platform/lib/router";
import { openInNewTab } from "@platform/lib/workspace-bridge";
import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { notify } from "@platform/lib/notifications";
import { useCanvasesFlag } from "@platform/lib/canvases-flag";
import { getPrefsShared, onPrefsWrittenElsewhere } from "@platform/lib/api";
import { REMOTE_HOME, RemoteApiError, type RemoteBucket, type RemoteBucketsResult } from "@platform/lib/remote";
import { remoteSync, type RemoteSyncKind } from "@platform/lib/remote-sync";
import { BreadcrumbBar } from "@apps/explorer/Breadcrumb";
import { OverflowMenu } from "@apps/explorer/BarMenu";
import { InBarActionsLast } from "@apps/explorer/Listing";
import { entryMenu } from "@apps/explorer/lib/bar-menus";
import { copyToClipboard } from "@apps/explorer/lib/fs-actions";
import { publishTopbarMenu } from "@apps/explorer/topbar-menu";
import { renderHighlightPath, ScopeSwitch } from "@apps/explorer/listing/bits";
import { globalScopeLabel, s3HomeOrigin } from "@apps/explorer/listing/search-scope";
import { statusLine } from "@apps/explorer/listing/status-line";
import { SEARCH_RESULT_CAP, URL_SYNC_MS } from "@apps/explorer/listing/types";
import { RemoteErrorBody } from "@apps/explorer/RemoteView";
import { SearchField } from "@apps/explorer/SearchField";
import { claimFolderChrome } from "@apps/explorer/listing/folder-chrome";
import { inSearchSlot, searchSlot, subscribeSearchSlot } from "@apps/explorer/search-slot";
import { isPristineQuery } from "@apps/explorer/listing/query-pristine";
import { isPathShapedQuery } from "@apps/explorer/listing/path-shaped-query";
import { useTypedPathAddress } from "@apps/explorer/listing/useTypedPathAddress";
import { useCompletion } from "@apps/explorer/listing/useCompletion";
import { remoteHighlightTerm, useRemoteHits } from "@apps/explorer/RemoteHitsGroup";
import { MIN_QUERY_CHARS } from "@apps/explorer/lib/home-search";
import { useRankedSearchEnabled } from "@apps/explorer/lib/ranked-search-pref";
import { envInfo } from "@apps/canvases/api";
import { useWorkbenchEnvs } from "@apps/canvases/EnvChip";
import { refreshS3Buckets, removeS3Index, useS3Buckets } from "./home/data";
import { DEFAULT_ENV_PREFS_URL, hasEnvChoice } from "./settings/registry";
import {
  bucketFolderRows,
  dashboardStartsOpen,
  dashboardSummary,
  remoteHitRows,
  searchPin,
  type BucketFolderRow,
  type RemoteHitRow,
} from "./s3-home-lib";

/** Where signing in to Fused happens (the Canvases page; the Home Canvases
 *  tile's "Sign in to Fused" link goes there too). */
const SIGN_IN_URL = "/canvases";
const DASH = "–";

function envLabel(env: string | null | undefined): string | null {
  if (!env) return null;
  return envInfo(env).tag;
}

/** Whether a default environment can be chosen (two or more turned on): the
 *  subtitle's environment name then links to that setting. Read once, then
 *  kept up with prefs writes from any window. */
function useEnvChoice(): boolean {
  const [choice, setChoice] = useState(false);
  useEffect(() => {
    let alive = true;
    getPrefsShared().then(
      (p) => alive && setChoice(hasEnvChoice(p)),
      () => undefined,
    );
    const off = onPrefsWrittenElsewhere((p) => setChoice(hasEnvChoice(p)));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return choice;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

// -- pieces ---------------------------------------------------------------------

/** The state's marker. Shape differs per state (filled dot, spinner, ring,
 *  square, hollow square) so the state never rests on colour alone; the
 *  label beside it says it in words. */
const MARK: Record<RemoteSyncKind, string> = {
  current: "rounded-full bg-[var(--success)]",
  syncing: "rounded-full border-2 border-[var(--fg-muted)] border-t-transparent animate-spin",
  indexing: "rounded-full border-2 border-[var(--series-1)]",
  behind: "rounded-[2px] bg-[var(--warning)]",
  absent: "rounded-[2px] border-2 border-[var(--fg-muted)]",
  unselected: "rounded-full border-2 border-dashed border-[var(--fg-muted)]",
};

function SyncMark({ kind }: { kind: RemoteSyncKind }) {
  return <span aria-hidden="true" className={"inline-block size-2.5 shrink-0 box-border " + MARK[kind]} />;
}

function Card({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="metadata-stack">
      <div className="metadata-card">
        <p className="m-0 font-medium">{title}</p>
        {children}
      </div>
    </div>
  );
}

function Totals({ data }: { data: RemoteBucketsResult }) {
  const size = formatSize(data.bytes ?? null);
  const store = formatSize(data.store_bytes ?? null);
  const items: [string, string, string?][] = [
    ["Files", typeof data.rows === "number" ? data.rows.toLocaleString() : DASH],
    ["Total size", size || DASH],
    ["Index on this Mac", store || DASH],
    ["Last check", timeAgo(data.checked_at) ?? DASH, formatMtimeFull(data.checked_at ?? null) || undefined],
  ];
  return (
    <dl className="m-0 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
      {items.map(([label, value, title]) => (
        <div key={label} className="flex min-w-0 flex-col gap-1 bg-background px-5 py-4">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="m-0 truncate text-xl font-semibold tabular-nums" title={title}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const TH = "px-3 py-2.5 text-xs font-medium text-muted-foreground whitespace-nowrap";
const TD = "px-3 py-3.5 align-top";

/** What a row's own request is doing: its Sync or its Remove is out. */
type RowAction = "sync" | "remove";

function BucketRow({
  b,
  busy,
  acting,
  error,
  onRetry,
  onSync,
  onRemove,
}: {
  b: RemoteBucket;
  /** "Refresh all" is running (it also drives Retry). */
  busy: boolean;
  acting: RowAction | undefined;
  /** This row's last Sync or Remove failed. */
  error: string | undefined;
  onRetry: () => void;
  onSync: () => void;
  onRemove: () => void;
}) {
  const sync = remoteSync(b);
  const [confirming, setConfirming] = useState(false);
  // THE KEEP/REMOVE SLOT. Kept (selected) or holding a copy: Remove, which
  // drops it from the selection and deletes the copy. Left out: Sync. Left
  // out with an old copy ("Not kept up to date"): both. A kept index on its
  // FIRST download has nothing to remove yet: the slot shows that download.
  const ready = b.state === "ready";
  const firstDownload = !ready && b.selected !== false && (b.syncing || b.state === "fetching");
  const removable = ready || b.selected !== false;
  const link = sync.open ? spaLinkProps(b.url, { isDir: true }) : null;
  const size = formatSize(b.bytes ?? null);
  // An index not on this computer: what its first download would cost, from
  // the server's snapshot (none while Fused is still indexing it).
  const toDownload = sync.kind === "unselected" && !sync.counts ? formatSize(b.download_bytes ?? null) : "";
  const changed = timeAgo(b.newest ?? null);
  return (
    <tr className="border-t border-border">
      <td className={TD + " pl-5"}>
        {link ? (
          <a href={link.href} onClick={link.onClick} className="font-medium !text-foreground !no-underline hover:!underline" title={b.url}>
            {b.bucket}
          </a>
        ) : (
          <span className="font-medium text-muted-foreground" title={b.url}>
            {b.bucket}
          </span>
        )}
        <div className="mt-0.5 text-xs text-muted-foreground">
          {b.prefix ? <span className="font-mono">{b.prefix}</span> : "Whole bucket"}
        </div>
      </td>
      <td className={TD}>
        {b.is_public ? (
          <Badge variant="outline" title="A public bucket: anyone can read it">
            Public
          </Badge>
        ) : (
          <Badge variant="secondary" title="Readable by your Fused team">
            Team
          </Badge>
        )}
      </td>
      <td className={TD + " text-right tabular-nums" + (sync.counts ? "" : " text-muted-foreground")}>
        {sync.counts ? b.rows.toLocaleString() : DASH}
      </td>
      <td className={TD + " text-right tabular-nums whitespace-nowrap" + (sync.counts && size ? "" : " text-muted-foreground")}>
        {sync.counts && size ? size : toDownload ? `${toDownload} to download` : DASH}
      </td>
      <td className={TD}>
        <div className="flex items-center gap-2 font-medium">
          <SyncMark kind={sync.kind} />
          {sync.label}
        </div>
        {sync.detail && <div className="mt-0.5 max-w-[22rem] text-xs text-muted-foreground">{sync.detail}</div>}
      </td>
      <td
        className={TD + " whitespace-nowrap" + (sync.counts && changed ? "" : " text-muted-foreground")}
        title={sync.counts ? formatMtimeFull(b.newest ?? null) || undefined : undefined}
      >
        {sync.counts && changed ? changed : DASH}
      </td>
      <td className={TD + " pr-5 text-right whitespace-nowrap"}>
        {confirming ? (
          // The one question before a delete, in the row: it replaces the
          // row's buttons, in their place, until answered.
          <div className="inline-flex items-center gap-1">
            <span className="mr-1 text-xs text-muted-foreground">Remove the local index?</span>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                onRemove();
              }}
            >
              Remove
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          // Right-aligned with Open last, so Open and the keep/remove slot
          // beside it sit in the same place on every row whatever the slot
          // holds.
          <div className="inline-flex items-center gap-1">
            {sync.retry && (
              <Button size="sm" variant="ghost" disabled={busy || !!acting} onClick={onRetry}>
                Retry
              </Button>
            )}
            {acting ? (
              <Button size="sm" variant="outline" disabled>
                {acting === "remove" ? "Removing…" : "Syncing…"}
              </Button>
            ) : firstDownload ? (
              <Button size="sm" variant="outline" disabled>
                Syncing…
              </Button>
            ) : (
              <>
                {sync.sync && (
                  <Button size="sm" variant="outline" onClick={onSync}>
                    Sync
                  </Button>
                )}
                {removable && (
                  <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
                    Remove
                  </Button>
                )}
              </>
            )}
            {link ? (
              // The app's global link style (underline, link and visited
              // colours) outranks the button classes on an <a>, so they are
              // overridden here: this is a button that happens to navigate.
              <a
                href={link.href}
                onClick={link.onClick}
                className={buttonVariants({ size: "sm", variant: "outline" }) + " gap-1 !text-foreground !no-underline"}
              >
                Open
                <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </a>
            ) : (
              // Browsing reads the local index (no request per folder), so
              // an index not here yet cannot open. Drawn, disabled, so the
              // column keeps its shape and says why.
              <span title={sync.kind === "unselected" ? "Sync this bucket to browse it" : "Opens once its index is downloaded"}>
                <Button size="sm" variant="outline" disabled className="gap-1">
                  Open
                  <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                </Button>
              </span>
            )}
          </div>
        )}
        {error && (
          <div role="alert" className="mt-1 ml-auto max-w-[18rem] truncate text-xs text-destructive" title={error}>
            {error}
          </div>
        )}
      </td>
    </tr>
  );
}

function BucketTable({
  buckets,
  busy,
  onRetry,
  acting,
  errors,
  onSync,
  onRemove,
}: {
  buckets: RemoteBucket[];
  busy: boolean;
  onRetry: () => void;
  /** Rows whose own Sync or Remove is out: only those rows wait. A row
   *  whose Sync was pressed is drawn as syncing until the server's list says
   *  it is selected. */
  acting: ReadonlyMap<string, RowAction>;
  errors: ReadonlyMap<string, string>;
  onSync: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    // Sideways scroll inside its own box on a narrow window: the page frame
    // around it never widens.
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full min-w-[860px] border-collapse text-sm">
        <thead>
          <tr className="bg-muted/50 text-left">
            <th className={TH + " pl-5"}>Bucket</th>
            <th className={TH}>Access</th>
            <th className={TH + " text-right"}>Files</th>
            <th className={TH + " text-right"}>Size</th>
            <th className={TH}>Sync</th>
            <th className={TH}>Last change</th>
            <th className={TH + " pr-5"}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((b) => {
            const act = acting.get(b.id);
            return (
              <BucketRow
                key={b.id}
                b={act === "sync" ? { ...b, selected: true, syncing: true } : b}
                busy={busy}
                acting={act}
                error={errors.get(b.id)}
                onRetry={onRetry}
                onSync={() => onSync(b.id)}
                onRemove={() => onRemove(b.id)}
              />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// -- search -------------------------------------------------------------------

/** A search row's id: what the field's aria-activedescendant names. */
const hitRowId = (i: number) => `s3-home-hit-${i}`;
/** The hits' grid: what the search field controls (aria-controls). */
const HITS_ID = "s3-home-hits";

/** The search's answer as a folder search draws its own (Listing.tsx): one
 *  column headed by the scope switch ("All S3" selected, so no "Path in", as
 *  under "This Mac"), a row per hit (`bucket / path / name`, the match
 *  marked), and the waits and misses as the table's own status rows. A click
 *  opens a hit. `origin`: the folder an "All S3" press came from, whose chip
 *  goes back to it. */
function SearchTable({
  query,
  settled,
  rows,
  cappedAway,
  current,
  onOpen,
  origin,
  onOrigin,
}: {
  query: string;
  settled: boolean;
  rows: RemoteHitRow[];
  cappedAway: number;
  current: number | null;
  onOpen: (row: RemoteHitRow) => void;
  origin: string | null;
  onOrigin: () => void;
}) {
  const status = (text: ReactNode) => (
    <tr>
      <td className="status-message">{text}</td>
    </tr>
  );
  let body: ReactNode;
  // Each path is a real link (spaLinkProps): a plain click stays in the app,
  // Cmd/Ctrl-click, a middle click and the link menu open a new tab. The row
  // around it opens on a click anywhere else.
  if (query.length < MIN_QUERY_CHARS) body = status(`Type at least ${MIN_QUERY_CHARS} characters to search.`);
  else if (rows.length) {
    body = (
      <>
        {rows.map((r, i) => (
          <tr
            key={r.url}
            id={hitRowId(i)}
            data-hit-row={i}
            aria-selected={i === current}
            // The pointer, not the listing's drag `grab`: nothing drags here.
            className={"row !cursor-pointer" + (i === current ? " selected lead" : "")}
            title={r.url}
            onClick={(e) => {
              // The link's own click has already gone (defaultPrevented).
              if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              onOpen(r);
            }}
          >
            <td className="name">
              <span className="row-handle">
                <span className="icon">{iconForEntry(r.name, r.isDir)}</span>
                <a className="search-path text-inherit no-underline" {...spaLinkProps(r.url, { isDir: r.isDir })}>
                  {renderHighlightPath(r.rel, r.positions)}
                </a>
              </span>
            </td>
          </tr>
        ))}
        {cappedAway > 0 && status(`${cappedAway.toLocaleString()} more match${cappedAway === 1 ? "" : "es"} not shown`)}
      </>
    );
  } else body = status(settled ? "No matches" : "Searching…");
  // A single-select grid (rows carry aria-selected) that the field drives
  // through aria-activedescendant (CodeRabbit on #2946).
  return (
    <table className="listing-table" id={HITS_ID} role="grid" aria-label="Search results" aria-multiselectable={false}>
      <thead>
        <tr>
          <th className="col-name col-search-base">
            <ScopeSwitch
              globalLabel={globalScopeLabel(false, true)}
              folder={origin}
              global
              onPick={(global) => {
                if (!global) onOrigin();
              }}
            />
          </th>
        </tr>
      </thead>
      <tbody>{body}</tbody>
    </table>
  );
}

// -- the folder view (D1672) ----------------------------------------------------

/** Whether the dashboard was left open: this window's own memory
 *  (sessionStorage, SPEC §52's "tab" kind — a fold's state, like the Tasks
 *  list's group folds), so going into a bucket and back, or a reload, keeps
 *  it; a new window starts closed. */
const DASHBOARD_OPEN_KEY = "fused-render:s3-home-dashboard-open";

function readDashboardOpen(): boolean {
  try {
    return sessionStorage.getItem(DASHBOARD_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDashboardOpen(open: boolean) {
  try {
    if (open) sessionStorage.setItem(DASHBOARD_OPEN_KEY, "1");
    else sessionStorage.removeItem(DASHBOARD_OPEN_KEY);
  } catch {
    // Private mode / quota: the dashboard just starts closed next time.
  }
}

/** The linked buckets as the explorer's own folder rows (Listing.tsx's
 *  `listing-table` and `tr.row` markup): a click or Enter opens one, Up/Down
 *  move through them. No file operation at this level: no drag, no
 *  multi-select; a right-click opens the read-only row menu an S3 folder's
 *  row has (`onMenu`). A bucket that cannot open yet is a dimmed row with its
 *  state in words and, as its tooltip, how to get it. */
function BucketFolders({
  rows,
  selected,
  onOpen,
  onMenu,
}: {
  rows: BucketFolderRow[];
  selected: string | null;
  onOpen: (row: BucketFolderRow) => void;
  onMenu: (e: ReactMouseEvent, row: BucketFolderRow) => void;
}) {
  return (
    <table className="listing-table">
      <thead>
        <tr>
          <th className="col-name">
            <span className="col-label">Name</span>
          </th>
          <th className="col-size">
            <span className="col-label">Size</span>
          </th>
          <th className="col-mtime">
            <span className="col-label">Modified</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.id}
            data-bucket-row={r.id}
            // `row` only on a row that opens: it is what gives the pointer,
            // the hover wash and the underlined name. The selected row keeps
            // the pointer, not the listing's drag `grab` (nothing drags here).
            className={
              r.open ? "row !cursor-pointer" + (r.id === selected ? " selected lead" : "") : undefined
            }
            title={r.open ? r.url : r.hint}
            aria-disabled={r.open ? undefined : true}
            onClick={(e) => {
              if (!r.open || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              onOpen(r);
            }}
            onContextMenu={(e) => onMenu(e, r)}
          >
            <td className="name">
              {/* Dimmed by its content, not the row: the row's rule stays whole. */}
              <span className={"inline-flex min-w-0 items-center gap-2" + (r.open ? "" : " opacity-50")}>
                <span className="icon">{iconForEntry(r.name, true)}</span>
                <span className="name-text">{r.name}</span>
              </span>
              {r.label && (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <SyncMark kind={r.kind} />
                  {r.label}
                </span>
              )}
            </td>
            <td className="size">{formatSize(r.bytes)}</td>
            <td className="mtime" title={formatMtimeFull(r.newest) || undefined}>
              {formatMtime(r.newest)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The dashboard's closed header: what it holds at a glance, and a mark when
 *  a bucket needs a look. */
function DashboardHeader({ data, open }: { data: RemoteBucketsResult; open: boolean }) {
  const sum = dashboardSummary(data);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <>
      <Chevron className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="shrink-0 font-medium">Remote data</span>
      <span className="min-w-0 truncate text-muted-foreground">{sum.text}</span>
      {sum.attention > 0 && (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <SyncMark kind="behind" />
          {sum.attention === 1 ? "1 needs attention" : `${sum.attention.toLocaleString()} need attention`}
        </span>
      )}
      {sum.syncing && (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground">
          <SyncMark kind="syncing" />
          Syncing
        </span>
      )}
    </>
  );
}

// -- the page -----------------------------------------------------------------

function S3HomeBody({ home }: { home: string }) {
  // The environment's label follows a status read (a named deployment's).
  useWorkbenchEnvs(false);
  const on = useCanvasesFlag();
  const envChoice = useEnvChoice();
  const { data, error, retry } = useS3Buckets();
  const [busy, setBusy] = useState(false);
  // The query a hop brought (`?q=`, a bucket's "All S3"), kept in the URL as
  // a folder's is (useListingSearch), so Back finds it.
  const [query, setQueryState] = useState(() => new URLSearchParams(location.search).get("q") || "");
  const urlTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (urlTimer.current !== null) clearTimeout(urlTimer.current);
  }, []);
  const setQuery = (value: string) => {
    setQueryState(value);
    if (urlTimer.current !== null) clearTimeout(urlTimer.current);
    urlTimer.current = setTimeout(() => {
      const params = new URLSearchParams(location.search);
      if (value) params.set("q", value);
      else params.delete("q");
      const qs = params.toString();
      replaceSearch(location.pathname + (qs ? "?" + qs : ""));
    }, URL_SYNC_MS);
  };
  // The folder a bucket's "All S3" came from (`?sel=`): its chip leads back.
  const [origin] = useState(() => s3HomeOrigin(new URLSearchParams(location.search).get("sel")));
  const [highlight, setHighlight] = useState<number | null>(null);
  const ranked = useRankedSearchEnabled();
  // THE BAR'S BOX (D1672): the crumb bar's merged search field, as over a
  // bucket's own folder. Focused, it holds the page's own address (`s3://`)
  // until something is typed; that untouched text is no search. A local path
  // (`~/…`, `/…`) is an address, opened by Enter as in any folder; anything
  // else searches every bucket, live, with the results in place of the rows.
  const pathy = isPathShapedQuery(query, REMOTE_HOME, home);
  const trimmed = isPristineQuery(query, REMOTE_HOME, home) || pathy ? "" : query.trim();
  const typedAddress = useTypedPathAddress(pathy ? query : "", REMOTE_HOME, home);
  const completion = useCompletion(pathy ? query : "", REMOTE_HOME, home);
  const searching = trimmed.length >= MIN_QUERY_CHARS;
  const remote = useRemoteHits(trimmed, searching, ranked, on);
  // The hits as a folder search's rows, the first SEARCH_RESULT_CAP drawn
  // (the rest are counted, as a folder's are).
  const hitRows = useMemo(() => remoteHitRows(remote.hits, remoteHighlightTerm(trimmed)), [remote.hits, trimmed]);
  const shownHits = hitRows.slice(0, SEARCH_RESULT_CAP);
  const rows = shownHits.length;
  // The first hit is pre-selected, as a folder search's is: what a bare
  // Enter opens is the row that looks selected.
  const current = rows === 0 ? null : highlight !== null && highlight < rows ? highlight : 0;
  const pin = searchPin({
    settled: searching && remote.settled,
    total: hitRows.length,
    shown: rows,
    truncated: remote.truncated,
    elapsedMs: remote.elapsedMs,
  });
  const spinner = searching && !remote.settled;

  // A ROW'S OWN REQUEST. Sync: the server adds the index to the selection
  // and starts its download. Remove: the server drops it from the selection
  // and deletes its copy. Either way only that row waits, from the click
  // until a re-read shows the result (so it never flashes back to its old
  // state in between); a failure puts one line in the row and gives the
  // buttons back.
  const [acting, setActing] = useState<ReadonlyMap<string, RowAction>>(new Map());
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const settle = (id: string, error?: string) => {
    setActing((m) => {
      const n = new Map(m);
      n.delete(id);
      return n;
    });
    setRowErrors((m) => {
      const n = new Map(m);
      if (error) n.set(id, error);
      else n.delete(id);
      return n;
    });
  };
  // Landed: a Sync once the row reads selected; a Remove once it reads left
  // out with no copy. A row gone from the list has landed too.
  const landed = [...acting]
    .filter(([id, act]) => {
      const row = data?.buckets.find((b) => b.id === id);
      if (!row) return true;
      return act === "sync" ? row.selected !== false : row.selected === false && row.state !== "ready";
    })
    .map(([id]) => id)
    .join(" ");
  useEffect(() => {
    if (landed) for (const id of landed.split(" ")) settle(id);
  }, [landed]);
  const act = (id: string, kind: RowAction) => {
    setActing((m) => new Map(m).set(id, kind));
    setRowErrors((m) => {
      const n = new Map(m);
      n.delete(id);
      return n;
    });
    (kind === "sync" ? refreshS3Buckets(id) : removeS3Index(id)).catch((err: Error) =>
      settle(id, `Could not ${kind === "sync" ? "sync" : "remove"}: ${err.message || "the request failed"}`),
    );
  };

  const refreshAll = () => {
    setBusy(true);
    refreshS3Buckets().then(
      () => setBusy(false),
      (err: Error) => {
        setBusy(false);
        notify({ title: `Could not refresh S3: ${err.message || "the request failed"}`, tone: "error" });
      },
    );
  };

  // THE FOLDER ROWS (D1672). The keyboard is the listing's own
  // (useListingSelection): Up/Down/Home/End move the selected row, Enter opens
  // it, Escape drops it, a printable key starts a search. Bound to the
  // document, from the search box or with nothing focused, so a focused
  // control (a crumb, the dashboard's buttons) keeps its own keys. Only rows
  // that open take part.
  // A row whose Sync was just pressed reads as syncing here too, as it does
  // in the dashboard's table (BucketTable).
  const folderRows = data
    ? bucketFolderRows(data.buckets.map((b) => (acting.get(b.id) === "sync" ? { ...b, selected: true, syncing: true } : b)))
    : [];
  const navIds = folderRows.filter((r) => r.open).map((r) => r.id);
  const [selected, setSelected] = useState<string | null>(null);
  const sel = selected !== null && navIds.includes(selected) ? selected : null;
  const searchRef = useRef<HTMLInputElement>(null);
  // The bar is this page's, as a folder's is its Listing's: the path strip
  // stands down for the field above. A layout effect, so no frame shows the
  // unclaimed bar.
  useLayoutEffect(() => claimFolderChrome(), []);
  const barSlot = useSyncExternalStore(subscribeSearchSlot, searchSlot, () => null);
  const tableRef = useRef<HTMLDivElement>(null);
  const open = (r: BucketFolderRow) => navigate(r.url, { isDir: true });
  // THE DASHBOARD'S PRESSES ARE NOT THE LIST'S: Remove, Cancel and Sync unmount
  // the very button pressed, which drops focus to the page — where the list
  // owns Enter. A press inside the fold therefore takes the list's keys away
  // (and its selection) until the reader comes back to it: an arrow key, or a
  // press anywhere outside the fold.
  const inDash = useRef(false);
  const dashRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: PointerEvent) => {
      if (!dashRef.current?.contains(e.target as Node)) inDash.current = false;
    };
    document.addEventListener("pointerdown", out, true);
    return () => document.removeEventListener("pointerdown", out, true);
  }, []);
  const keysRef = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  keysRef.current = (e) => {
    if (e.isComposing || e.defaultPrevented || isOverlayOpen()) return;
    const el = document.activeElement as HTMLElement | null;
    const inSearch = !!el && el === searchRef.current;
    if (!(inSearch || !el || el === document.body || el === document.documentElement)) return;
    const mod = e.metaKey || e.ctrlKey || e.altKey;
    // A typed query: the keys walk its matches. The field's own handler
    // (SearchField) has already taken Escape, an S3 address's Enter and a
    // local path's; what reaches here is the rest.
    if (trimmed) {
      if (!inSearch || mod) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!rows) return;
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHighlight(((current ?? 0) + step + rows) % rows);
      } else if (e.key === "Enter") {
        const hit = current !== null ? shownHits[current] : undefined;
        if (!hit || remote.held) return;
        e.preventDefault();
        navigate(hit.url, { isDir: hit.isDir });
      }
      return;
    }
    // A local path typed into the box is the field's to open (SearchField),
    // never a key for the rows.
    if (inSearch && pathy) return;
    const at = sel === null ? -1 : navIds.indexOf(sel);
    const move = (i: number) => {
      e.preventDefault();
      inDash.current = false;
      setSelected(navIds[Math.max(0, Math.min(navIds.length - 1, i))]);
    };
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !mod && navIds.length) {
      const down = e.key === "ArrowDown";
      move(at === -1 ? (down ? 0 : navIds.length - 1) : at + (down ? 1 : -1));
    } else if ((e.key === "Home" || e.key === "End") && !mod && !inSearch && navIds.length) {
      move(e.key === "Home" ? 0 : navIds.length - 1);
    } else if (e.key === "Enter" && !mod && !inDash.current && navIds.length) {
      // With no row selected, Enter opens the FIRST one, as the explorer's
      // listing does (useListingSelection).
      const row = folderRows.find((r) => r.id === (sel ?? navIds[0]));
      if (!row) return;
      e.preventDefault();
      open(row);
    } else if (e.key === "Escape" && !inSearch && sel !== null) {
      e.preventDefault();
      setSelected(null);
    } else if (!inSearch && e.key.length === 1 && !mod) {
      searchRef.current?.focus(); // the keystroke falls through into the box
    }
  };
  useEffect(() => {
    const h = (e: globalThis.KeyboardEvent) => keysRef.current(e);
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, []);
  useEffect(() => {
    if (sel === null) return;
    tableRef.current?.querySelector(`tr[data-bucket-row="${CSS.escape(sel)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  useEffect(() => {
    if (current === null) return;
    tableRef.current?.querySelector(`tr[data-hit-row="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  // THE DASHBOARD's fold: closed at first, as the reader last left it after
  // that, and open whenever no bucket opens (its Sync is the way in).
  // Decided once, on the first list: a bucket that becomes openable later (its
  // Sync, pressed in the dashboard) must not fold the dashboard shut under the
  // reader's pointer.
  const [dashOpen, setDashOpen] = useState<boolean | null>(null);
  const dashboardOpen = dashOpen ?? (data ? dashboardStartsOpen(data.buckets, readDashboardOpen()) : false);
  const hasBuckets = !!data?.buckets.length;
  useEffect(() => {
    if (dashOpen === null && hasBuckets) setDashOpen(dashboardOpen);
  }, [dashOpen, hasBuckets, dashboardOpen]);

  // A new query starts its matches from the top.
  useEffect(() => setHighlight(null), [trimmed]);

  // THE FOLDER MENU, a bucket's own (Listing.tsx's buildFolderMenu over an S3
  // folder): the `⋮` at the bar's end, a right-click on the bar and on the
  // page's background. A bucket's ROW gets what an S3 folder's row gets
  // (useFileOps.rowMenu, read-only): Open in New Tab · Copy path (D1702).
  const addressMenu = (addr: string, opts?: { refresh?: boolean; closed?: string }): MenuEntry[] =>
    entryMenu("plain", {
      openIn: [
        {
          label: "New Tab",
          icon: MenuIcons.newTab,
          // A bucket not downloaded yet opens nowhere: its hint says how.
          disabled: !!opts?.closed,
          title: opts?.closed,
          onClick: () => {
            const url = urlForFsPath(addr);
            // A new tab, even when one shows that address already — this one
            // included (D1702).
            if (!openInNewTab(url, { copy: true })) window.open(url, "_blank", "noopener");
          },
        },
      ],
      copyPath: [
        {
          label: "Copy path",
          icon: MenuIcons.copyPath,
          onClick: () =>
            void copyToClipboard(addr).then((ok) => {
              if (ok) notify({ title: "Path copied", tone: "info" });
            }),
        },
      ],
      refresh: opts?.refresh ? [{ label: "Refresh", icon: MenuIcons.refresh, disabled: busy, onClick: refreshAll }] : [],
    });
  const folderMenu = (): MenuEntry[] => addressMenu(REMOTE_HOME, { refresh: true });
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const openMenuRef = useRef<(x: number, y: number) => void>(() => {});
  openMenuRef.current = (x, y) => setMenu({ x, y, items: folderMenu() });
  // The background's right-click: the folder menu, as a folder's listing
  // background has it. Not on a row (a bucket's has its own; a search hit,
  // like a folder search's, none) nor on a control.
  const onBackgroundMenu = (e: ReactMouseEvent) => {
    if ((e.target as Element | null)?.closest("tr, a, button, input, textarea")) return;
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: folderMenu() });
  };
  const onBucketMenu = (e: ReactMouseEvent, r: BucketFolderRow) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: addressMenu(r.url, { closed: r.open ? undefined : r.hint }) });
  };
  useEffect(() => publishTopbarMenu((x, y) => openMenuRef.current(x, y)), []);
  // An open menu owns the keyboard: the rows' keys stand down (isOverlayOpen).
  useLayoutEffect(() => {
    if (!menu) return;
    acquireOverlay();
    return () => releaseOverlay();
  }, [menu]);
  const kebab = <OverflowMenu items={folderMenu()} title="Folder actions" />;

  const field = inSearchSlot(
    barSlot,
    <SearchField
      active
      searchInputRef={searchRef}
      fsPath={REMOTE_HOME}
      home={home}
      query={query}
      q={query.trim()}
      setQuery={setQuery}
      searching={searching}
      isPathQuery={pathy}
      committed={searching}
      awaitingCommit={false}
      commitSearch={() => {}}
      prefetchIndex={() => {}}
      typedAddress={typedAddress}
      completion={completion}
      spinner={spinner}
      searchCount={pin.searchCount}
      searchCountFull={pin.searchCountFull}
      searchCountDetail={pin.searchCountDetail}
      hasPin={spinner || pin.searchCount !== null || pin.searchCountDetail !== null}
      widePin={pin.widePin}
      activeDescendant={trimmed && current !== null ? hitRowId(current) : undefined}
      controls={trimmed ? HITS_ID : undefined}
    >
      {/* In a workspace tab the `⋮` is the bar's last control, as a folder's
          is (Listing.tsx). */}
      {IS_WS_FRAME ? <InBarActionsLast>{kebab}</InBarActionsLast> : kebab}
    </SearchField>,
  );
  const wrap = (body: ReactNode) => (
    <>
      {field}
      {body}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );

  // Switch off: the route answers 403 `disabled`. The flag reads off until its
  // first read lands, so the off card waits for the list to fail too — a page
  // opened with the switch on never flashes it.
  if (error && !data) {
    return wrap(
      <Centered>
        {on ? (
          <Card title="Could not read your S3 buckets">
            <p className="m-0 pt-1 text-sm text-muted-foreground">{error}</p>
            <div className="flex gap-2 pt-3">
              <Button size="sm" variant="outline" onClick={retry}>
                Retry
              </Button>
            </div>
          </Card>
        ) : (
          <RemoteErrorBody error={new RemoteApiError("disabled", "")} />
        )}
      </Centered>
    );
  }
  if (!data) {
    return wrap(
      <div className="preview-body">
        <div className="preview-resolving">
          <span className="mode-icon-spinner" />
          Loading…
        </div>
      </div>
    );
  }
  if (!data.signed_in) {
    return wrap(
      <Centered>
        <Card title="Sign in to Fused to browse S3">
          <p className="m-0 pt-1 text-sm text-muted-foreground">
            The buckets your Fused account can read are indexed here once you are signed in.
          </p>
          <div className="flex gap-2 pt-3">
            <Button size="sm" variant="outline" onClick={() => void navigateUrl(SIGN_IN_URL)}>
              Sign in to Fused
            </Button>
          </div>
        </Card>
      </Centered>
    );
  }
  if (!data.buckets.length) {
    return wrap(
      <Centered>
        {data.error ? (
          <Card title="Could not read your S3 buckets">
            <p className="m-0 pt-1 text-sm text-muted-foreground">{data.error}</p>
            <div className="flex gap-2 pt-3">
              <Button size="sm" variant="outline" disabled={busy} onClick={refreshAll}>
                Retry
              </Button>
            </div>
          </Card>
        ) : (
          <Card title="No S3 buckets are indexed for you yet">
            <p className="m-0 pt-1 text-sm text-muted-foreground">
              Buckets are added by a Fused admin. Checked every 15 minutes.
            </p>
            <div className="flex gap-2 pt-3">
              <Button size="sm" variant="outline" disabled={busy} onClick={refreshAll}>
                {busy ? "Checking…" : "Check now"}
              </Button>
            </div>
          </Card>
        )}
      </Centered>
    );
  }

  const env = envLabel(data.env);
  const n = data.buckets.length;
  const footer = trimmed
    ? statusLine({
        total: 0,
        selected: current === null ? 0 : 1,
        selectedBytes: 0,
        folderCount: 0,
        truncated: false,
        searching: true,
        visibleHits: rows,
      })
    : plural(n, "bucket", "buckets");
  return wrap(
    // The explorer's folder frame (Listing.tsx: .listing > .listing-split >
    // .listing-main > .listing-scroll), so the rows sit where a bucket's own
    // rows do and going in and out reads as one file browser (D1672).
    <div className="listing">
      <div className="listing-split">
        <div className="listing-main">
          {/* Rows answering an earlier query are dimmed while the next
              answer is out, as a folder's are. */}
          <div
            className={"listing-scroll" + (trimmed && remote.held ? " listing-stale" : "")}
            ref={tableRef}
            onContextMenu={onBackgroundMenu}
          >
            {trimmed ? (
              <SearchTable
                query={trimmed}
                settled={remote.settled}
                rows={shownHits}
                cappedAway={hitRows.length - rows}
                current={current}
                onOpen={(r) => navigate(r.url, { isDir: r.isDir })}
                origin={origin?.label ?? null}
                onOrigin={() => origin && navigate(origin.url, { isDir: true, q: query })}
              />
            ) : (
              <>
                <BucketFolders rows={folderRows} selected={sel} onOpen={open} onMenu={onBucketMenu} />
                {/* The dashboard, folded at the end of the list. */}
                <Collapsible
                  open={dashboardOpen}
                  onOpenChange={(o) => {
                    setDashOpen(o);
                    writeDashboardOpen(o);
                  }}
                >
                  <CollapsibleTrigger className="flex w-full min-w-0 cursor-pointer items-center gap-2 border-0 border-b border-solid border-border bg-transparent px-4 py-2.5 text-left text-sm text-foreground hover:bg-[var(--bg-alt)]">
                    <DashboardHeader data={data} open={dashboardOpen} />
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div
                      ref={dashRef}
                      className="flex flex-col gap-6 px-4 pb-8 pt-4"
                      onClickCapture={() => {
                        inDash.current = true;
                        setSelected(null);
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-4">
                        <p className="m-0 min-w-0 flex-[1_1_320px] text-sm text-muted-foreground">
                          {plural(n, "bucket", "buckets")} indexed for your account
                          {env && (
                            <>
                              {" on "}
                              {envChoice ? (
                                // The default environment, chosen in Preferences: the name
                                // leads to that row, in the subtitle's own text style.
                                <a
                                  href={DEFAULT_ENV_PREFS_URL}
                                  className="text-inherit no-underline hover:underline"
                                  title="Change the default environment in Preferences"
                                  onClick={(e) => {
                                    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                                    e.preventDefault();
                                    navigateUrl(DEFAULT_ENV_PREFS_URL);
                                  }}
                                >
                                  {env}
                                </a>
                              ) : (
                                env
                              )}
                            </>
                          )}
                        </p>
                        <Button size="lg" variant="outline" disabled={busy} onClick={refreshAll}>
                          {busy ? "Refreshing…" : "Refresh all"}
                        </Button>
                      </div>

                      {/* A check that failed for no one bucket (a bucket's own failure is
                          already on its row). */}
                      {data.error && !data.buckets.some((b) => b.error === data.error) && (
                        <p className="m-0 text-sm text-muted-foreground" role="status">
                          {`The last check did not finish: ${data.error}`}
                        </p>
                      )}

                      <Totals data={data} />
                      <BucketTable
                        buckets={data.buckets}
                        busy={busy}
                        onRetry={refreshAll}
                        acting={acting}
                        errors={rowErrors}
                        onSync={(id) => act(id, "sync")}
                        onRemove={(id) => act(id, "remove")}
                      />
                      <p className="m-0 text-[13px] text-muted-foreground">
                        Buckets are added by a Fused admin. Checked every 15 minutes.
                      </p>
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </>
            )}
          </div>
          {/* The count strip a folder has under its rows (Listing.tsx); while
              searching, what is selected, as a folder search's says. */}
          {footer !== null && (
            <footer className="listing-status" title={footer}>
              {footer}
            </footer>
          )}
        </div>
      </div>
    </div>
  );
}

/** A card state (loading aside), in the page's centred column. */
function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-[min(1050px,calc(100%-48px))] py-8">{children}</div>
    </div>
  );
}

export function S3Home({ home }: { home: string }) {
  useDocumentTitle("S3");
  return (
    <div className="stat-split">
      <div className="stat-main">
        <BreadcrumbBar fsPath={REMOTE_HOME} home={home} renderedTitle="S3" />
        <div id="content">
          <S3HomeBody home={home} />
        </div>
      </div>
    </div>
  );
}
