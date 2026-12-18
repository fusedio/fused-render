"""Shared machinery for the source-tree ratchet guards (test_platform_seams.py,
test_text_encoding.py).

A ratchet guard counts occurrences of a banned pattern per shipped file and
compares them with a checked-in baseline (`tests/<name>_baseline.json`,
`{relpath: {rule: count}}`). The baseline records the debt that existed when the
guard landed; it may only go down:

- a count ABOVE the baseline fails: the change added a new occurrence;
- a count BELOW the baseline fails too, with the command that rewrites the
  baseline. Without that, slack left by one fix would let the next person add a
  new occurrence in the same file unnoticed.

`python tests/<guard>.py --update` rewrites the baseline, and refuses to raise
any count. A file that legitimately needs the pattern belongs in the guard's
exempt list, with a reason, where a reviewer sees it.
"""
from __future__ import annotations

import ast
import json
import os
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ROOTS = ["fused_render"]
# Same set, for the same reasons, as test_subprocess_encoding.SKIP_DIRS.
SKIP_DIRS = {".venv", "__pycache__", "node_modules", "vendor", "shell-dist"}


def py_files(repo_root=REPO_ROOT):
    """Every shipped `*.py` under ROOTS, as forward-slash paths relative to
    `repo_root` (forward slashes so the baseline reads the same on Windows)."""
    for root in ROOTS:
        base = os.path.join(repo_root, root)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for name in sorted(filenames):
                if name.endswith(".py"):
                    rel = os.path.relpath(os.path.join(dirpath, name), repo_root)
                    yield rel.replace(os.sep, "/")


def parse(relpath, repo_root=REPO_ROOT):
    with open(os.path.join(repo_root, relpath), encoding="utf-8") as f:
        return ast.parse(f.read(), filename=relpath)


def scan(find, exempt, repo_root=REPO_ROOT):
    """`{relpath: {rule: [lineno, ...]}}` over the shipped tree. `find(tree)`
    yields `(rule, lineno)`; `exempt(relpath)` is true for files the guard does
    not apply to."""
    out = {}
    for relpath in py_files(repo_root):
        if exempt(relpath):
            continue
        hits = {}
        for rule, lineno in find(parse(relpath, repo_root)):
            hits.setdefault(rule, []).append(lineno)
        if hits:
            out[relpath] = hits
    return out


def counts(found):
    return {path: {rule: len(lines) for rule, lines in sorted(rules.items())}
            for path, rules in sorted(found.items())}


def load(baseline_path):
    with open(baseline_path, encoding="utf-8") as f:
        return json.load(f)


def compare(found, baseline, advice, update_cmd):
    """(added, stale): human-readable lines for counts above and below the
    baseline. `advice` maps a rule to what to do instead."""
    added, stale = [], []
    for path in sorted(set(found) | set(baseline)):
        have, want = found.get(path, {}), baseline.get(path, {})
        for rule in sorted(set(have) | set(want)):
            lines, allowed = have.get(rule, []), want.get(rule, 0)
            if len(lines) > allowed:
                where = ", ".join(str(n) for n in lines)
                added.append(f"{path}: {rule} x{len(lines)} (baseline {allowed}) at line(s) {where}\n"
                             f"    {advice[rule]}")
            elif len(lines) < allowed:
                stale.append(f"{path}: {rule} is now {len(lines)}, baseline says {allowed}")
    if stale:
        stale.append(f"Lower the baseline: {update_cmd}")
    return added, stale


def update(found, baseline_path):
    """Rewrite the baseline from `found`. Refuses to raise a count: returns the
    offending lines instead of writing."""
    old = load(baseline_path) if os.path.exists(baseline_path) else None
    new = counts(found)
    if old is not None:
        raised = [f"{path}: {rule} {old.get(path, {}).get(rule, 0)} -> {n}"
                  for path, rules in new.items() for rule, n in rules.items()
                  if n > old.get(path, {}).get(rule, 0)]
        if raised:
            return raised
    with open(baseline_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(new, f, indent=1, sort_keys=True)
        f.write("\n")
    return []


def main(find, exempt, baseline_path):
    """`python tests/<guard>.py --update` (add `--seed` to create the baseline
    or to accept raised counts; a reviewer should ask why)."""
    if "--update" not in sys.argv:
        print("usage: python", sys.argv[0], "--update")
        return 2
    if "--seed" in sys.argv and os.path.exists(baseline_path):
        os.remove(baseline_path)
    raised = update(scan(find, exempt), baseline_path)
    if raised:
        print("Refusing to raise the baseline:\n  " + "\n  ".join(raised))
        return 1
    print("wrote", os.path.relpath(baseline_path, REPO_ROOT))
    return 0
