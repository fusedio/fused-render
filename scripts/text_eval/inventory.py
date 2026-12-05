#!/usr/bin/env python3
import csv
import json
import random
import re
import subprocess
import sys
from pathlib import Path

from build import DOMAIN, MAIN, PROCESS, REPO, matches

PRODUCT = ["skills/*", "fused_render/*"]
HUMAN = ["README.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE*", "scripts/*/README.md", "ios/*"]
TEXT = re.compile(r"\.(md|mdc|mdx)$|(^|/)(AGENTS|CLAUDE|GEMINI)\.md$|\.cursorrules$")


def git(*args):
    return subprocess.run(["git", *args], cwd=REPO, check=True, capture_output=True, text=True).stdout


def audience(path):
    if matches(path, PROCESS) or path in ("AGENTS.md", "CLAUDE.md"):
        return "agent-process"
    if matches(path, DOMAIN):
        return "domain-doc"
    if matches(path, HUMAN):
        return "human"
    if matches(path, PRODUCT):
        return "product-payload"
    return "other"


def units(text):
    out, fence = [], False
    for block in re.split(r"\n\s*\n", text):
        for line in block.splitlines() if re.match(r"\s*([-*|]|\d+\.)\s", block) else [block]:
            if line.lstrip().startswith("```"):
                fence = not fence
            if fence or line.lstrip().startswith(("#", "```", "|---", "| ---")):
                continue
            line = line.strip()
            if len(line) >= 60:
                out.append(line)
    return out


def main(sample_n=160, seed=20261205):
    rows = []
    head = set(git("ls-files").splitlines())
    for path in sorted(git("ls-tree", "-r", "--name-only", MAIN).splitlines() + ["AGENTS.md", "CLAUDE.md"]):
        if not TEXT.search(path):
            continue
        before = git("show", f"{MAIN}:{path}") if path not in ("AGENTS.md", "CLAUDE.md") else ""
        after = (REPO / path).read_text() if path in head and (REPO / path).is_file() else ""
        rows.append({"path": path, "audience": audience(path), "bytes_main": len(before.encode()),
                     "bytes_branch": len(after.encode()), "claim_units": len(units(before or after))})
    out = Path(__file__).resolve().parent / "results"
    out.mkdir(exist_ok=True)
    with open(out / "inventory.tsv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]), delimiter="\t")
        w.writeheader()
        w.writerows(rows)
    rng = random.Random(seed)
    pool = [(r["path"], u) for r in rows if r["audience"] == "domain-doc"
            for u in units(git("show", f"{MAIN}:{r['path']}"))]
    sample = rng.sample(pool, sample_n)
    (out / "domain_sample.json").write_text(json.dumps(
        [{"id": i, "path": p, "claim": u[:1200]} for i, (p, u) in enumerate(sample)], indent=1))
    by = {}
    for r in rows:
        a = by.setdefault(r["audience"], {"files": 0, "bytes_main": 0, "bytes_branch": 0, "claim_units": 0})
        for k in ("bytes_main", "bytes_branch", "claim_units"):
            a[k] += r[k]
        a["files"] += 1
    print(json.dumps({"domain_units": len(pool), "by_audience": by}, indent=1))


if __name__ == "__main__":
    main(*map(int, sys.argv[1:]))
