// One S3 index's sync state as the S3 home page shows it (shell/S3Home.tsx):
// a label, a detail line, and what the row may offer. Pure, so the order of
// the checks — which is the whole of the logic — is pinned by a test.
import type { RemoteBucket } from "./remote";

export type RemoteSyncKind = "indexing" | "syncing" | "absent" | "behind" | "current";

export interface RemoteSync {
  kind: RemoteSyncKind;
  /** The state in words: never colour alone. */
  label: string;
  detail: string;
  /** The local copy holds counts worth showing (files, size, last change). */
  counts: boolean;
  /** The index opens as a folder. */
  open: boolean;
  /** A sync failed or fell behind: offer to sync again. */
  retry: boolean;
}

export function remoteSync(b: RemoteBucket): RemoteSync {
  const ready = b.state === "ready";
  // First: a bucket the server has never finished listing holds nothing yet,
  // even when its (empty) local copy is at the server's version.
  if (b.crawled === false) {
    return {
      kind: "indexing",
      label: "Being indexed",
      detail: "Fused has not finished its first listing",
      counts: false,
      open: false,
      retry: false,
    };
  }
  if (b.syncing || b.state === "fetching") {
    return { kind: "syncing", label: "Syncing", detail: "Updating…", counts: ready, open: ready, retry: false };
  }
  const version = b.version ?? null;
  const server = b.server_version ?? null;
  const lagging = version !== null && server !== null && version < server;
  if (b.error || b.state === "error" || lagging) {
    const where =
      version !== null && server !== null
        ? `Version ${version} of ${server}`
        : server !== null
          ? `Not downloaded (server at version ${server})`
          : "";
    return {
      kind: "behind",
      label: "Behind",
      detail: [where, b.error].filter(Boolean).join(" · ") || "The last sync did not finish",
      counts: ready,
      open: ready,
      retry: true,
    };
  }
  if (!ready) {
    return {
      kind: "absent",
      label: "Not synced yet",
      detail: "Waiting for its first download to this Mac",
      counts: false,
      open: false,
      retry: false,
    };
  }
  return {
    kind: "current",
    label: "Up to date",
    detail: version !== null ? `Version ${version}` : "",
    counts: true,
    open: true,
    retry: false,
  };
}
