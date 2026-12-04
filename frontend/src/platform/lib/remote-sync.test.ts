import { describe, expect, test } from "bun:test";
import { remoteSync } from "./remote-sync";
import type { RemoteBucket } from "./remote";

const base: RemoteBucket = {
  id: "ix-1",
  bucket: "demo-bucket",
  prefix: "",
  url: "s3://demo-bucket/",
  is_public: false,
  state: "ready",
  syncing: false,
  rows: 10,
  version: 7,
  server_version: 7,
  crawled: true,
  bytes: 2048,
  newest: 1_700_000_000,
  store_bytes: 512,
  synced_at: 1_700_000_000,
  checked_at: 1_700_000_100,
  error: null,
};

const row = (over: Partial<RemoteBucket>): RemoteBucket => ({ ...base, ...over });

describe("remoteSync", () => {
  test("a ready copy at the server's version is up to date", () => {
    expect(remoteSync(base)).toEqual({
      kind: "current",
      label: "Up to date",
      detail: "Version 7",
      counts: true,
      open: true,
      retry: false,
    });
  });

  test("a bucket the server has not finished listing is being indexed, whatever its copy says", () => {
    const s = remoteSync(row({ crawled: false, rows: 0, bytes: 0, version: 1, server_version: 1 }));
    expect(s.kind).toBe("indexing");
    expect(s.label).toBe("Being indexed");
    expect(s.detail).toBe("Fused has not finished its first listing");
    expect(s.counts).toBe(false);
    expect(s.open).toBe(false);
    expect(s.retry).toBe(false);
  });

  test("syncing keeps the counts it has and offers no retry", () => {
    const s = remoteSync(row({ syncing: true, version: 6 }));
    expect(s.kind).toBe("syncing");
    expect(s.detail).toBe("Updating…");
    expect(s.counts).toBe(true);
    expect(s.open).toBe(true);
    expect(s.retry).toBe(false);
  });

  test("a first download in flight has no counts yet", () => {
    const s = remoteSync(row({ state: "fetching", syncing: true, version: null, rows: 0 }));
    expect(s.kind).toBe("syncing");
    expect(s.counts).toBe(false);
    expect(s.open).toBe(false);
  });

  test("an older copy is behind, with both versions", () => {
    const s = remoteSync(row({ version: 1, server_version: 769 }));
    expect(s.kind).toBe("behind");
    expect(s.label).toBe("Behind");
    expect(s.detail).toBe("Version 1 of 769");
    expect(s.retry).toBe(true);
    expect(s.open).toBe(true);
  });

  test("a failed sync is behind and says why", () => {
    const s = remoteSync(row({ version: 5, server_version: 9, error: "the server could not send changes" }));
    expect(s.detail).toBe("Version 5 of 9 · the server could not send changes");
    expect(s.retry).toBe(true);
  });

  test("a sync that failed before any copy landed is behind, not absent", () => {
    const s = remoteSync(row({ state: "error", version: null, rows: 0, error: "network down" }));
    expect(s.kind).toBe("behind");
    expect(s.detail).toBe("Not downloaded (server at version 7) · network down");
    expect(s.counts).toBe(false);
    expect(s.open).toBe(false);
  });

  test("an index never downloaded and not failing is not synced yet", () => {
    const s = remoteSync(row({ state: "absent", version: null, rows: 0 }));
    expect(s.kind).toBe("absent");
    expect(s.label).toBe("Not synced yet");
    expect(s.counts).toBe(false);
    expect(s.open).toBe(false);
    expect(s.retry).toBe(false);
  });

  test("an index left out of the selection is not on this computer, and offers Sync, not Retry", () => {
    const s = remoteSync(row({ selected: false, state: "absent", version: null, rows: 0 }));
    expect(s).toEqual({
      kind: "unselected",
      label: "Not on this computer",
      detail: "",
      counts: false,
      open: false,
      retry: false,
      sync: true,
    });
  });

  test("left out wins over being indexed and over behind, so Sync is always offered", () => {
    expect(remoteSync(row({ selected: false, state: "absent", crawled: false })).kind).toBe("unselected");
    expect(remoteSync(row({ selected: false, state: "error", error: "network down" })).kind).toBe("unselected");
  });

  test("a copy left out after it was downloaded still opens, but is not kept up to date", () => {
    const s = remoteSync(row({ selected: false, version: 3, server_version: 9 }));
    expect(s.kind).toBe("unselected");
    expect(s.label).toBe("Not kept up to date");
    expect(s.open).toBe(true);
    expect(s.counts).toBe(true);
    expect(s.sync).toBe(true);
  });

  test("a Sync in flight reads as syncing, not as left out", () => {
    expect(remoteSync(row({ selected: false, syncing: true, state: "absent" })).kind).toBe("syncing");
  });

  test("selected true or absent (an older server) changes nothing", () => {
    expect(remoteSync(row({ selected: true })).kind).toBe("current");
    expect(remoteSync(row({ selected: undefined })).kind).toBe("current");
  });

  test("a server older than the version fields reads as up to date when ready", () => {
    const s = remoteSync(row({ server_version: undefined, crawled: undefined }));
    expect(s.kind).toBe("current");
  });
});
