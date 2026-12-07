// The S3 home: the explorer's bare `s3://` location (platform/lib/remote.ts
// REMOTE_HOME, URL `/explorer/view/s3%3A`). One row per S3 index attached to
// the signed-in account — which bucket (or prefix of one), who can read it,
// its counts, and how its local copy stands against the server's — with a
// search over every bucket and "Refresh all".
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
// platform/lib/remote-sync.ts. Search is the Home search's bucket group
// (apps/explorer/RemoteHitsGroup.tsx) on its own.
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Search } from "lucide-react";
import { Button, buttonVariants } from "@platform/shadcn/ui/button";
import { Badge } from "@platform/shadcn/ui/badge";
import { formatMtimeFull, formatSize, timeAgo } from "@platform/lib/format";
import { useDocumentTitle } from "@platform/lib/hooks";
import { navigate, navigateUrl, spaLinkProps } from "@platform/lib/router";
import { notify } from "@platform/lib/notifications";
import { useCanvasesFlag } from "@platform/lib/canvases-flag";
import { getPrefsShared, onPrefsWrittenElsewhere } from "@platform/lib/api";
import { REMOTE_HOME, RemoteApiError, type RemoteBucket, type RemoteBucketsResult } from "@platform/lib/remote";
import { remoteSync, type RemoteSyncKind } from "@platform/lib/remote-sync";
import { BreadcrumbBar } from "@apps/explorer/Breadcrumb";
import { RemoteErrorBody } from "@apps/explorer/RemoteView";
import { RemoteHitsGroup, remoteHighlightTerm, useRemoteHits } from "@apps/explorer/RemoteHitsGroup";
import { MIN_QUERY_CHARS } from "@apps/explorer/lib/home-search";
import { useRankedSearchEnabled } from "@apps/explorer/lib/ranked-search-pref";
import { envInfo } from "@apps/canvases/api";
import { useWorkbenchEnvs } from "@apps/canvases/EnvChip";
import { refreshS3Buckets, removeS3Index, useS3Buckets } from "./home/data";
import { DEFAULT_ENV_PREFS_URL, hasEnvChoice } from "./settings/registry";

/** Where signing in to Fused happens (the Canvases page; the Home Canvases
 *  tile's "Sign in to Fused" link goes there too). */
const SIGN_IN_URL = "/canvases";
const DASH = "–";
const LIST_ID = "s3-home-hits";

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

/** The search box's answer: the Home search's "S3" group (useRemoteHits +
 *  RemoteHitsGroup), on its own in its own listbox. */
function SearchResults({
  query,
  remote,
  current,
  onHover,
}: {
  query: string;
  remote: ReturnType<typeof useRemoteHits>;
  current: number | null;
  onHover: (row: number) => void;
}) {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_CHARS) {
    return <p className="m-0 text-sm text-muted-foreground">Type at least {MIN_QUERY_CHARS} characters to search.</p>;
  }
  if (remote.hits.length === 0) {
    return (
      <p className="m-0 text-sm text-muted-foreground" role="status">
        {remote.settled ? "No matches in your buckets." : "Searching…"}
      </p>
    );
  }
  return (
    <ul className="fh-results" role="listbox" id={LIST_ID} aria-label="Matches in your buckets">
      <RemoteHitsGroup
        remote={remote}
        query={remoteHighlightTerm(trimmed)}
        rowOffset={0}
        current={current}
        onHover={onHover}
      />
    </ul>
  );
}

// -- the page -----------------------------------------------------------------

function S3HomeBody() {
  // The environment's label follows a status read (a named deployment's).
  useWorkbenchEnvs(false);
  const on = useCanvasesFlag();
  const envChoice = useEnvChoice();
  const { data, error, retry } = useS3Buckets();
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<number | null>(null);
  const ranked = useRankedSearchEnabled();
  const trimmed = query.trim();
  const remote = useRemoteHits(query, trimmed.length >= MIN_QUERY_CHARS, ranked, on);
  const rows = remote.shown.length;
  // Only bucket rows here, so the first is pre-selected: what a bare Enter
  // opens is the row that looks selected.
  const current = rows === 0 ? null : highlight !== null && highlight < rows ? highlight : 0;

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

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!rows) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setHighlight(((current ?? 0) + step + rows) % rows);
    } else if (e.key === "Enter") {
      const hit = current !== null ? remote.shown[current] : undefined;
      if (!hit || remote.held) return;
      e.preventDefault();
      navigate(hit.url, { isDir: hit.is_dir });
    } else if (e.key === "Escape" && query) {
      e.preventDefault();
      setQuery("");
      setHighlight(null);
    }
  };

  // Switch off: the route answers 403 `disabled`. The flag reads off until its
  // first read lands, so the off card waits for the list to fail too — a page
  // opened with the switch on never flashes it.
  if (error && !data) {
    return on ? (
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
    );
  }
  if (!data) {
    return (
      <div className="preview-body">
        <div className="preview-resolving">
          <span className="mode-icon-spinner" />
          Loading…
        </div>
      </div>
    );
  }
  if (!data.signed_in) {
    return (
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
    );
  }
  if (!data.buckets.length) {
    return data.error ? (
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
    );
  }

  const env = envLabel(data.env);
  const n = data.buckets.length;
  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center gap-4">
        <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-1">
          <h1 className="m-0 text-2xl font-semibold tracking-tight">Remote data</h1>
          <p className="m-0 text-sm text-muted-foreground">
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
        </div>
        <div className="files-search min-w-0 flex-[1_1_280px] sm:max-w-[360px]">
          <span className="files-search-icon">
            <Search size={16} />
          </span>
          <input
            type="search"
            className="files-search-input"
            placeholder="Search all buckets"
            aria-label="Search all buckets"
            role="combobox"
            aria-expanded={rows > 0}
            aria-controls={LIST_ID}
            aria-activedescendant={current !== null ? "fh-row-" + current : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(null);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <Button size="lg" variant="outline" disabled={busy} onClick={refreshAll}>
          {busy ? "Refreshing…" : "Refresh all"}
        </Button>
      </header>

      {/* A check that failed for no one bucket (a bucket's own failure is
          already on its row). */}
      {data.error && !data.buckets.some((b) => b.error === data.error) && (
        <p className="m-0 text-sm text-muted-foreground" role="status">
          {`The last check did not finish: ${data.error}`}
        </p>
      )}

      {trimmed ? (
        <SearchResults query={query} remote={remote} current={current} onHover={setHighlight} />
      ) : (
        <>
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
        </>
      )}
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
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-[min(1050px,calc(100%-48px))] py-8">
              <S3HomeBody />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
