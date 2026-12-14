// The S3 home's folder rows and its dashboard's one-line summary (D1653),
// pure so the naming, order and "can it open" rules are pinned by a test.
// shell/S3Home.tsx draws them.
import { formatSize } from "@platform/lib/format";
import type { RemoteBucket, RemoteBucketsResult } from "@platform/lib/remote";
import { remoteSync, type RemoteSyncKind } from "@platform/lib/remote-sync";

/** One linked bucket as a folder row of the `s3://` page. */
export interface BucketFolderRow {
  /** The index's id: two indexes on one bucket are two rows. */
  id: string;
  /** The bucket, or `bucket/prefix` for an index of one prefix of it (the
   *  Home S3 tile's own naming). */
  name: string;
  /** Where the row goes: the index's own address (its prefix, for a prefix
   *  index, whose bucket root is not listable). */
  url: string;
  /** Browsing reads the local index, so only a downloaded one opens. */
  open: boolean;
  kind: RemoteSyncKind;
  /** The state in words (remote-sync's labels); empty when up to date. */
  label: string;
  /** How to get a row that cannot open yet (its tooltip). */
  hint: string;
  /** Size and last change, where the local copy has counts. */
  bytes: number | null;
  newest: number | null;
}

/** The name a bucket's row shows. */
export function bucketRowName(b: Pick<RemoteBucket, "bucket" | "prefix">): string {
  return b.prefix ? `${b.bucket}/${b.prefix.replace(/\/+$/, "")}` : b.bucket;
}

/** The rows, by name as a folder sorts its folders; ties (cannot happen for
 *  two distinct indexes, but the server is not asked to promise it) by id. */
export function bucketFolderRows(buckets: readonly RemoteBucket[]): BucketFolderRow[] {
  return buckets
    .map((b): BucketFolderRow => {
      const sync = remoteSync(b);
      return {
        id: b.id,
        name: bucketRowName(b),
        url: b.url,
        open: sync.open,
        kind: sync.kind,
        label: sync.kind === "current" ? "" : sync.label,
        hint: sync.open
          ? ""
          : sync.kind === "unselected"
            ? "Sync this bucket to browse it"
            : "Opens once its index is downloaded",
        bytes: sync.counts ? (b.bytes ?? null) : null,
        newest: sync.counts ? (b.newest ?? null) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : 1));
}

/** Whether the dashboard starts open: when no bucket opens, so its Sync is
 *  in view; otherwise as the reader last left it (closed at first). */
export function dashboardStartsOpen(buckets: readonly RemoteBucket[], storedOpen: boolean): boolean {
  return storedOpen || !buckets.some((b) => remoteSync(b).open);
}

export interface DashboardSummary {
  /** Bucket count, files and size, joined for the closed header. */
  text: string;
  /** Buckets whose sync failed or fell behind, plus one for a check that
   *  failed for no one bucket. */
  attention: number;
  syncing: boolean;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** What the closed dashboard says at a glance. */
export function dashboardSummary(data: RemoteBucketsResult): DashboardSummary {
  const syncs = data.buckets.map(remoteSync);
  const parts = [plural(data.buckets.length, "bucket", "buckets")];
  if (typeof data.rows === "number" && data.rows > 0) parts.push(plural(data.rows, "file", "files"));
  const size = formatSize(data.bytes ?? null);
  if (size && (data.bytes ?? 0) > 0) parts.push(size);
  const away = syncs.filter((s) => s.kind === "unselected" && !s.open).length;
  if (away) parts.push(`${away.toLocaleString()} not on this computer`);
  const lonely = !!data.error && !data.buckets.some((b) => b.error === data.error);
  return {
    text: parts.join(" · "),
    attention: syncs.filter((s) => s.retry).length + (lonely ? 1 : 0),
    syncing: syncs.some((s) => s.kind === "syncing"),
  };
}
