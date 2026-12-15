"""Benchmark the Tasks transcript search (`fused_render/tasks_search.py`).

Not a test and not in CI: it reads the machine's REAL transcripts (read-only),
builds the index into a temp folder, and prints timings. Run from a checkout:

    python scripts/bench_tasks_search.py [--runs 3] [--endpoint http://127.0.0.1:18793]

* cold build, `--runs` times, each into a fresh temp database (the OS file
  cache is warm after the first: say so when reporting)
* database size, an incremental pass with nothing changed, and one after
  appending a message to a copy of a real transcript
* query latency over a fixed set of realistic queries (p50 / p95)
* with `--endpoint`, the same queries end to end through a running server's
  `GET /api/tasks/search` (its `_collect` included); read-only GETs.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import statistics
import sys
import tempfile
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fused_render import tasks_search, tasks_store  # noqa: E402

QUERIES = [
    # single word, rare and common
    "taskMatches", "snippet", "worktree", "deploy", "the", "error", "fused-render",
    "highlight", "canvas", "rollback",
    # two and three tokens, ANDed
    "rail hover", "search transcript", "worktree remove branch", "pull request merge",
    "dark theme default", "usage limit retry",
    # quoted phrases
    '"pull request"', '"side panel"', '"task search"', '"tool result"',
    # three characters
    "pr ", "css", "api", "bun",
    # mixed: short token (client-only) + long
    "ui rail", "id search", "go deploy",
    # accents and punctuation
    "café", "(v2)", "#2797 search",
]


def _pct(xs: list[float], p: float) -> float:
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(p / 100 * (len(xs) - 1))))]


def _fresh(state: str) -> None:
    tasks_store.STATE_DIR = state
    tasks_search.reset()
    tasks_search._stamp = None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--endpoint", default="")
    args = ap.parse_args()

    real = tasks_store.transcripts()
    on_disk = sum(os.path.getsize(p) for p in real if os.path.exists(p))
    print(f"transcripts: {len(real)}  ({on_disk / 1e9:.2f} GB)")

    scratch = tempfile.mkdtemp(prefix="bench-tasks-search-")
    try:
        # A copy of the largest-but-one real transcript, to append to.
        sample = sorted(real, key=lambda p: os.path.getsize(p))[-2]
        copy_dir = os.path.join(scratch, "copy")
        os.makedirs(copy_dir)
        copy = os.path.join(copy_dir, "bench-copy.jsonl")
        shutil.copyfile(sample, copy)
        paths = real + [copy]
        tasks_store.transcripts = lambda projects_dir=None: list(paths)  # type: ignore[assignment]

        cold = []
        for i in range(args.runs):
            state = os.path.join(scratch, f"state-{i}")
            os.makedirs(state)
            _fresh(state)
            t = time.perf_counter()
            tasks_search.sync()
            cold.append(time.perf_counter() - t)
        db = tasks_search.path()
        size = sum(os.path.getsize(db + s) for s in ("", "-wal", "-shm") if os.path.exists(db + s))
        print("cold build (s): " + ", ".join(f"{c:.2f}" for c in cold)
              + "   (run 1 may be disk-cold; later runs read from the OS cache)")
        print(f"db size: {size / 1e6:.1f} MB")

        t = time.perf_counter()
        wrote = tasks_search.sync()
        print(f"incremental, nothing changed: {(time.perf_counter() - t) * 1000:.0f} ms (wrote {wrote})")
        with open(copy, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "user", "uuid": "bench", "message": {
                "role": "user", "content": [{"type": "text", "text": "bench appended words"}]}},
                separators=(",", ":")) + "\n")
        t = time.perf_counter()
        wrote = tasks_search.sync()
        print(f"incremental, one file appended: {(time.perf_counter() - t) * 1000:.0f} ms (wrote {wrote})")

        keys = {p: os.path.splitext(os.path.basename(p))[0] for p in paths}
        lat: dict[str, float] = {}
        for q in QUERIES:
            tasks_search.query(q, keys, 2000)  # warm the page cache once
            runs = []
            for _ in range(3):
                t = time.perf_counter()
                hits, _ready, _err = tasks_search.query(q, keys, 2000)
                runs.append((time.perf_counter() - t) * 1000)
            lat[q] = statistics.median(runs)
            print(f"  {q!r:28} {len(hits):5d} hits  {lat[q]:6.1f} ms")
        vals = list(lat.values())
        print(f"query p50 {_pct(vals, 50):.1f} ms, p95 {_pct(vals, 95):.1f} ms, max {max(vals):.1f} ms "
              f"over {len(vals)} queries")

        if args.endpoint:
            # Let the server's own index finish its first pass first.
            probe = urllib.request.Request(
                f"{args.endpoint.rstrip('/')}/api/tasks/search?q=deploy", headers={"X-Fused": "1"})
            t = time.perf_counter()
            while json.loads(urllib.request.urlopen(probe, timeout=60).read()).get("building"):
                if time.perf_counter() - t > 300:
                    break
                time.sleep(2)
            e2e = []
            for q in QUERIES:
                url = f"{args.endpoint.rstrip('/')}/api/tasks/search?q={urllib.parse.quote(q)}&limit=2000"
                req = urllib.request.Request(url, headers={"X-Fused": "1"})
                urllib.request.urlopen(req, timeout=60).read()  # the first may build or collect
                runs = []
                for _ in range(3):
                    t = time.perf_counter()
                    body = json.loads(urllib.request.urlopen(req, timeout=60).read())
                    runs.append((time.perf_counter() - t) * 1000)
                e2e.append(statistics.median(runs))
            print(f"endpoint p50 {_pct(e2e, 50):.1f} ms, p95 {_pct(e2e, 95):.1f} ms, max {max(e2e):.1f} ms "
                  f"(building={body.get('building')}, total={body.get('total')})")
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    main()
