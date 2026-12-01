import { expect, test } from "bun:test";

import type { RemoteExistsAnswer } from "./remote";
import { remoteChecker, remoteCodeCandidate, remoteProseMatches, trimRemoteTrail } from "./remote-links";

const urlsOf = (text: string) => remoteProseMatches(text).map((m) => m.candidates.map((c) => c.url));

test("inline code: the whole span or nothing, canonicalised", () => {
  expect(remoteCodeCandidate("s3://demo-bucket/a/b.csv")).toBe("s3://demo-bucket/a/b.csv");
  expect(remoteCodeCandidate("s3://demo-bucket")).toBe("s3://demo-bucket/");
  expect(remoteCodeCandidate("S3://Demo-Bucket/x/")).toBe("s3://demo-bucket/x/");
  expect(remoteCodeCandidate("s3://demo-bucket/my file (1).csv")).toBe("s3://demo-bucket/my file (1).csv");
  expect(remoteCodeCandidate("aws s3 cp s3://demo-bucket/a .")).toBeNull();
  expect(remoteCodeCandidate("s3://x/a")).toBeNull(); // not a bucket name
  expect(remoteCodeCandidate("/tmp/a.csv")).toBeNull();
});

test("trailing punctuation and unpartnered closers come off; partnered ones stay", () => {
  expect(trimRemoteTrail("s3://b/a.csv.")).toBe("s3://b/a.csv");
  expect(trimRemoteTrail("s3://b/a.csv”,")).toBe("s3://b/a.csv");
  expect(trimRemoteTrail("s3://b/dir/)")).toBe("s3://b/dir/");
  expect(trimRemoteTrail("s3://b/f (1).csv")).toBe("s3://b/f (1).csv");
  expect(trimRemoteTrail("s3://b/f(1))")).toBe("s3://b/f(1)");
});

test("prose: one address, its first word then up to three more, longest first", () => {
  const [m] = remoteProseMatches("Saved to s3://demo-bucket/out/raw.parquet. It has 3 rows.");
  expect(m!.start).toBe("Saved to ".length);
  expect(m!.candidates.map((c) => c.url)).toEqual([
    "s3://demo-bucket/out/raw.parquet. It has 3",
    "s3://demo-bucket/out/raw.parquet. It has",
    "s3://demo-bucket/out/raw.parquet. It",
    "s3://demo-bucket/out/raw.parquet",
  ]);
  // The trimmed end: the period after the key is never part of the link.
  const short = m!.candidates[3]!;
  expect("Saved to s3://demo-bucket/out/raw.parquet. It".slice(m!.start, short.end)).toBe(
    "s3://demo-bucket/out/raw.parquet",
  );
});

test("prose: starts only at a word start or after an opening bracket or quote", () => {
  expect(urlsOf("(s3://demo-bucket/a)")).toEqual([["s3://demo-bucket/a"]]);
  expect(urlsOf('"s3://demo-bucket/a"')).toEqual([["s3://demo-bucket/a"]]);
  expect(urlsOf("xs3://demo-bucket/a")).toEqual([]);
  expect(urlsOf("see s3://")).toEqual([]);
});

test("prose: extension stops at the line end and at the next address", () => {
  expect(urlsOf("s3://demo-bucket/a\nnext line")).toEqual([["s3://demo-bucket/a"]]);
  const two = remoteProseMatches("s3://demo-bucket/a and s3://demo-bucket/b");
  expect(two.map((m) => m.candidates.map((c) => c.url))).toEqual([
    ["s3://demo-bucket/a and", "s3://demo-bucket/a"],
    ["s3://demo-bucket/b"],
  ]);
});

test("prose: an address running to the end of the string says so", () => {
  expect(remoteProseMatches("at s3://demo-bucket/")[0]!.touchesEnd).toBe(true);
  expect(remoteProseMatches("at s3://demo-bucket/ now")[0]!.touchesEnd).toBe(false);
});

function fakeFetcher(known: Record<string, boolean>) {
  const calls: string[][] = [];
  const fetcher = async (urls: string[]) => {
    calls.push(urls);
    const out: Record<string, RemoteExistsAnswer> = {};
    for (const u of urls) out[u] = u in known ? { exists: true, is_dir: known[u]! } : { exists: false, is_dir: false };
    return out;
  };
  return { calls, fetcher };
}

test("checker: one request for everything asked in the same tick, chunked to the cap", async () => {
  const { calls, fetcher } = fakeFetcher({ "s3://demo-bucket/a": false, "s3://demo-bucket/d": true });
  const check = remoteChecker(fetcher, { chunk: 2 });
  const [a, b, d] = await Promise.all([
    check("s3://demo-bucket/a"),
    check("s3://demo-bucket/b"),
    check("s3://demo-bucket/d"),
    check("s3://demo-bucket/a"),
  ]);
  expect(calls).toEqual([["s3://demo-bucket/a", "s3://demo-bucket/b"], ["s3://demo-bucket/d"]]);
  expect(a).toEqual({ url: "s3://demo-bucket/a", isDir: false });
  expect(b).toBeNull();
  // A folder named without its slash opens as the folder.
  expect(d).toEqual({ url: "s3://demo-bucket/d/", isDir: true });
});

test("checker: a hit is kept, a miss expires, a failure is a miss", async () => {
  let t = 0;
  const { calls, fetcher } = fakeFetcher({ "s3://demo-bucket/a": false });
  const check = remoteChecker(fetcher, { negTtlMs: 1000, now: () => t });
  await Promise.all([check("s3://demo-bucket/a"), check("s3://demo-bucket/b")]);
  expect(calls.length).toBe(1);
  t = 500;
  await check("s3://demo-bucket/a");
  await check("s3://demo-bucket/b");
  expect(calls.length).toBe(1);
  t = 5000;
  expect(await check("s3://demo-bucket/a")).not.toBeNull();
  expect(await check("s3://demo-bucket/b")).toBeNull();
  expect(calls).toEqual([["s3://demo-bucket/a", "s3://demo-bucket/b"], ["s3://demo-bucket/b"]]);

  const broken = remoteChecker(async () => {
    throw new Error("down");
  });
  expect(await broken("s3://demo-bucket/a")).toBeNull();
});
