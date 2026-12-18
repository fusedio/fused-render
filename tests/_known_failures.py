"""The Windows known-failures list: what lets the full suite run on Windows and
block a PR without blocking it on debt the PR did not create.

The suite was written on macOS and Linux and a share of it assumes POSIX in
the TEST, not in the product (a `/home/me` path literal, a `#!/bin/sh` fake CLI,
a symlink). `tests/windows_known_failures.txt` lists those tests. On Windows:

    fail  <nodeid>          expected to fail. It still runs; if it PASSES the
                            run fails, so a fixed test must leave the list.
    flaky <nodeid>          fails some of the time on Windows; either outcome
                            is accepted. A debt marker, not a destination.
    skip  <nodeid | file>   not run: it hangs, kills its worker, or (a file)
                            cannot be imported on Windows.

Everything not listed must pass. So a PR fails on Windows only for a test it
broke, or for a listed test it fixed and forgot to unlist. The list may shrink;
it grows only with a reason a reviewer accepts.

`<nodeid>` is pytest's id with forward slashes (`tests/test_x.py::test_y[p]`).
`#` starts a comment. Off Windows the list does nothing, except that
test_windows_known_failures.py checks every entry still names a real test.

With FUSED_RENDER_KNOWN_FAILURES_OUT=<path> the run also writes what the list
should change to: the entries to add for this run's unexpected failures and
the entries to drop for tests that now pass. That is how the list is seeded and
kept current from a CI run, with no Windows machine at hand.
"""
from __future__ import annotations

import os
import sys

import pytest

LIST_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "windows_known_failures.txt")
KINDS = ("fail", "flaky", "skip")
# Text in a failure report that means "this test took its worker down or hung":
# rerunning it as an expected failure would do the same, so it is skipped.
_FATAL_MARKS = ("worker 'gw", "node down", "Timeout >", "Timeout (", "crashed while running")


def parse(text):
    """`{kind: set(entries)}` from the list's text. Raises ValueError naming the
    line for anything malformed, or an entry listed twice."""
    out = {kind: set() for kind in KINDS}
    seen = {}
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.split(" #", 1)[0].strip() if not raw.lstrip().startswith("#") else ""
        if not line:
            continue
        kind, _, entry = line.partition(" ")
        entry = entry.strip()
        if kind not in KINDS or not entry:
            raise ValueError(f"line {n}: expected '<fail|flaky|skip> <nodeid>', got {raw!r}")
        if "\\" in entry:
            raise ValueError(f"line {n}: use forward slashes in {entry!r}")
        if "::" not in entry and kind != "skip":
            raise ValueError(f"line {n}: only 'skip' takes a whole file ({entry!r})")
        if entry in seen:
            raise ValueError(f"line {n}: {entry!r} is already listed on line {seen[entry]}")
        seen[entry] = n
        out[kind].add(entry)
    return out


def load(path=LIST_PATH):
    with open(path, encoding="utf-8") as f:
        return parse(f.read())


def classify(nodeid, outcome, longrepr):
    """What one failed report means for the list: ("add", kind, nodeid),
    ("drop", None, nodeid), or None. `outcome` is the report's outcome,
    `longrepr` its text."""
    if outcome != "failed":
        return None
    if "XPASS(strict)" in longrepr:
        return ("drop", None, nodeid)
    if "::" not in nodeid:
        return ("add", "skip", nodeid)  # a collection error: the file cannot be imported
    if any(mark in longrepr for mark in _FATAL_MARKS):
        return ("add", "skip", nodeid)
    return ("add", "fail", nodeid)


def render(changes):
    """The suggested edit, as text: lines to add (already in list syntax) and
    entries to remove."""
    add = sorted({(kind, nodeid) for op, kind, nodeid in changes if op == "add"},
                 key=lambda pair: (pair[1], pair[0]))
    drop = sorted({nodeid for op, _, nodeid in changes if op == "drop"})
    lines = [f"# add to tests/windows_known_failures.txt ({len(add)})"]
    lines += [f"{kind} {nodeid}" for kind, nodeid in add]
    lines += ["", f"# remove from tests/windows_known_failures.txt: now passing ({len(drop)})"]
    lines += [f"# {nodeid}" for nodeid in drop]
    return "\n".join(lines) + "\n"


class Plugin:
    """Applies the list to a run, and records what the list should become."""

    def __init__(self, entries, rootdir, out_path=None):
        self.entries = entries
        self.rootdir = str(rootdir)
        self.out_path = out_path
        self.changes = []

    def _rel(self, path):
        return os.path.relpath(str(path), self.rootdir).replace(os.sep, "/")

    def pytest_ignore_collect(self, collection_path, config):
        if self._rel(collection_path) in self.entries["skip"]:
            return True
        return None

    def pytest_collection_modifyitems(self, config, items):
        for item in items:
            nodeid = item.nodeid.replace("\\", "/")
            if nodeid in self.entries["skip"]:
                item.add_marker(pytest.mark.skip(reason="windows_known_failures.txt: skip"))
            elif nodeid in self.entries["fail"]:
                item.add_marker(pytest.mark.xfail(
                    strict=True, reason="windows_known_failures.txt: fail"))
            elif nodeid in self.entries["flaky"]:
                item.add_marker(pytest.mark.xfail(
                    strict=False, reason="windows_known_failures.txt: flaky"))

    def _record(self, report):
        change = classify(report.nodeid.replace("\\", "/"), report.outcome,
                          str(report.longrepr or ""))
        if change:
            self.changes.append(change)

    # Both fire on the xdist controller for every worker's report.
    def pytest_runtest_logreport(self, report):
        self._record(report)

    def pytest_collectreport(self, report):
        self._record(report)

    def pytest_sessionfinish(self, session):
        if self.out_path and not hasattr(session.config, "workerinput"):
            with open(self.out_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(render(self.changes))


def install(config, platform=None, environ=None):
    """Register the plugin when the list applies: on Windows, or anywhere with
    FUSED_RENDER_KNOWN_FAILURES pointing at a list (how the plugin is tested on
    Linux). Called from conftest's pytest_configure."""
    platform = sys.platform if platform is None else platform
    environ = os.environ if environ is None else environ
    path = environ.get("FUSED_RENDER_KNOWN_FAILURES") or (LIST_PATH if platform == "win32" else None)
    if not path:
        return None
    plugin = Plugin(load(path), config.rootpath, environ.get("FUSED_RENDER_KNOWN_FAILURES_OUT"))
    config.pluginmanager.register(plugin, "fused-render-known-failures")
    return plugin
