import { describe, expect, test } from "bun:test";
import type { RemoteBucket, RemoteBucketsResult } from "@platform/lib/remote";
import { bucketFolderRows, bucketRowName, dashboardStartsOpen, dashboardSummary } from "./s3-home-lib";

const base: RemoteBucket = {
  id: "ix-1",
  bucket: "demo-bucket",
  prefix: "",
  url: "s3://demo-bucket/",
  is_public: true,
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
  selected: true,
};

const b = (over: Partial<RemoteBucket>): RemoteBucket => ({ ...base, ...over });

const result = (buckets: RemoteBucket[], over: Partial<RemoteBucketsResult> = {}): RemoteBucketsResult => ({
  signed_in: true,
  error: null,
  rows: 1234,
  bytes: 5 * 1024 * 1024,
  buckets,
  ...over,
});

describe("bucketRowName", () => {
  test("a whole bucket is its name; a prefix index is bucket/prefix without the trailing slash", () => {
    expect(bucketRowName({ bucket: "a", prefix: "" })).toBe("a");
    expect(bucketRowName({ bucket: "a", prefix: "team/reports/" })).toBe("a/team/reports");
  });
});

describe("bucketFolderRows", () => {
  test("two indexes on one bucket are two rows, each opening its own prefix, sorted by name", () => {
    const rows = bucketFolderRows([
      b({ id: "z", bucket: "zeta" }),
      b({ id: "t", bucket: "acme", prefix: "team/", url: "s3://acme/team/" }),
      b({ id: "r", bucket: "acme", prefix: "raw/", url: "s3://acme/raw/" }),
    ]);
    expect(rows.map((r) => [r.id, r.name, r.url])).toEqual([
      ["r", "acme/raw", "s3://acme/raw/"],
      ["t", "acme/team", "s3://acme/team/"],
      ["z", "zeta", "s3://demo-bucket/"],
    ]);
  });

  test("an up-to-date bucket opens, says nothing extra, and shows its size and last change", () => {
    const [r] = bucketFolderRows([base]);
    expect(r).toMatchObject({ open: true, label: "", hint: "", bytes: 2048, newest: 1_700_000_000 });
  });

  test("a bucket not on this computer is dimmed with the Sync hint and no counts", () => {
    const [r] = bucketFolderRows([b({ selected: false, state: "absent", bytes: null })]);
    expect(r).toMatchObject({
      open: false,
      kind: "unselected",
      label: "Not on this computer",
      hint: "Sync this bucket to browse it",
      bytes: null,
      newest: null,
    });
  });

  test("a first download or an index still being built cannot open yet", () => {
    const [first] = bucketFolderRows([b({ state: "fetching", syncing: true })]);
    expect(first).toMatchObject({ open: false, label: "Syncing", hint: "Opens once its index is downloaded" });
    const [indexing] = bucketFolderRows([b({ crawled: false, state: "absent" })]);
    expect(indexing).toMatchObject({ open: false, label: "Being indexed" });
  });

  test("a ready copy that is syncing still opens, with its state in words", () => {
    const [r] = bucketFolderRows([b({ syncing: true })]);
    expect(r).toMatchObject({ open: true, label: "Syncing", hint: "" });
  });
});

describe("dashboardStartsOpen", () => {
  test("closed while a bucket opens, unless the reader left it open", () => {
    expect(dashboardStartsOpen([base], false)).toBe(false);
    expect(dashboardStartsOpen([base], true)).toBe(true);
  });
  test("open when no bucket can open", () => {
    expect(dashboardStartsOpen([b({ selected: false, state: "absent" })], false)).toBe(true);
  });
});

describe("dashboardSummary", () => {
  test("counts, files and size; buckets away from this computer are named", () => {
    const s = dashboardSummary(result([base, b({ id: "2", selected: false, state: "absent" })]));
    expect(s.text).toBe("2 buckets · 1,234 files · 5.0 MB · 1 not on this computer");
    expect(s.attention).toBe(0);
    expect(s.syncing).toBe(false);
  });

  test("a bucket behind, and a check that failed for no one bucket, need attention", () => {
    const s = dashboardSummary(result([b({ error: "boom" })], { error: "network down" }));
    expect(s.attention).toBe(2);
    expect(dashboardSummary(result([b({ error: "boom" })], { error: "boom" })).attention).toBe(1);
  });

  test("no files yet: just the count; a running sync is flagged", () => {
    const s = dashboardSummary(result([b({ state: "fetching", syncing: true })], { rows: 0, bytes: 0 }));
    expect(s.text).toBe("1 bucket");
    expect(s.syncing).toBe(true);
  });
});
