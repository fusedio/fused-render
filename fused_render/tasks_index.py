"""The Tasks listing's derived facts, kept across restarts.

WHAT THIS IS (2026-10-09, Tasks latency design D1). The listing is derived from
disk — every Claude transcript on the machine, read once from byte zero and then
incrementally (`routers/tasks._scan`), plus a head parse per transcript
(`tasks_store.head`). Those two caches live in memory, so every launch started
with both empty and the first build read close to a gigabyte before the Tasks
page could show a row: 4 to 15 seconds on the owner's machine, in every launch
logged. This file is those two caches on disk, keyed by what makes them valid.

WHAT THIS IS NOT. Not a second source of truth: the transcripts stay the truth,
the watcher still stat-polls them, and a file whose size or mtime moved is
re-read exactly as before. A row served from the index is the row a fresh build
would produce, because the derivation is a pure function of the file's bytes
and `_scan`'s own validity test (size) is what the key reproduces; the mtime is
one more guard on top. The file is a cache: delete it and the next launch is a
cold one, nothing more.

THE FORMAT IS THE CODE THAT DERIVES IT. The facts stored here are whatever
`_absorb`, `_condense_reply` and `_parse_head` produce, and a code change to
any of them is a format change nobody should have to remember to version. So
the table is stamped with a fingerprint — the source text of the derivation,
hashed at first use (`_fingerprint`) — and each stamp has a file of its own.
The state dir is global (shared by every worktree and the installed app), so
two checkouts with different `_absorb`s cannot read each other's facts, and
two with the same one share them.

THE STAMP IS THE DERIVATION, NOT THE RELEASE (D1610). The package version
used to be hashed in with the source, so every update — 131 of them in the
thirty days measured, on nine of which the derivation had changed — started
from an empty index and the Tasks page waited on a read of every transcript
on the machine: 40 to 187 seconds in the owner's logs. The version now stamps
only a build whose source cannot be read.

A NEW STAMP ADOPTS THE LAST ONE'S FACTS UNTIL IT HAS ITS OWN (D1610, `_adopt`).
When the derivation does change, the newest index another stamp wrote seeds
whatever this one does not hold yet — PROVISIONALLY: the first listing is
built from it at once, and `routers/tasks._reindex` re-derives each adopted
transcript in the background and swaps the fresh facts in. An adopted fact
is never written to this stamp's file; only the re-derived one is.

SQLite, one table, upserts of the handful of transcripts a build actually
touched. A JSON blob would be rewritten whole once a second while a session
is live; a database writes the two rows that changed.
"""
from __future__ import annotations

import hashlib
import inspect
import json
import logging
import os
import pathlib
import re
import sqlite3
import sys
import threading
import time
import types

from fused_render import __version__, tasks_store

logger = logging.getLogger(__name__)

# The legacy single-file name: one file shared by every derivation stamp, so two
# checkouts alternating wiped each other's cache. Now only cleanup uses it.
FILE_NAME = "tasks-index.sqlite"
# The cache before this index: a JSON copy of the scan and the head cache,
# written beside read.json. Nothing reads it any more; cleanup removes it.
_LEGACY_SCAN_FILE = "tasks-scan.json"
_PREFIX = "tasks-index-"
_SUFFIX = ".sqlite"
# Two others, not four. Only the NEWEST other is ever read by this code — it is
# the donor a new stamp adopts from (`_adopt`) — and one more spares a third
# build run turn about with two others (the installed app beside two
# checkouts) a cold read when it comes back. Anything older is a whole index,
# megabytes each, that nothing will open again.
_KEEP_OTHERS = 2
_MAX_AGE_S = 14 * 86400

# Fewer transcripts than this missing from the index is an ordinary launch (the
# handful that changed since the last run), read by the first build as it
# always was. More is a new stamp or an interrupted re-derivation: `_adopt`.
_ADOPT_MIN = 16
# The stored shape — a head as six values, a scan as `_new_scan`'s record. Part
# of the stamp, so a change to what this FILE keeps re-stamps like a change to
# the derivation does.
_FORMAT = "2"

_LOCK = threading.Lock()
# path -> size last written, so a build's save touches only what moved.
_saved: dict[str, int] = {}
# Transcripts whose cached facts another derivation wrote (`_adopt`), until
# `settle` says they were read again. `save` never writes one.
_provisional: set[str] = set()
_enabled = False
_pruned = False
_stamp: str | None = None


def _names(code: types.CodeType):
    """Every global or attribute name a code object reads, nested code too."""
    yield from code.co_names
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            yield from _names(const)


def _constant(value) -> str | None:
    """A module constant as stable text, None for anything that is not one —
    a cache, a lock, a module. A frozenset is sorted: its `repr` follows the
    process's hash seed, and a stamp that moved between launches would be a
    cold index every launch."""
    if value is None or isinstance(value, (str, bytes, int, float)):
        return repr(value)
    if isinstance(value, re.Pattern):
        return f"re({value.pattern!r}, {value.flags})"
    if isinstance(value, (tuple, frozenset)):
        parts = [_constant(item) for item in value]
        if any(part is None for part in parts):
            return None
        if isinstance(value, frozenset):
            parts.sort()
        return f"{type(value).__name__}({', '.join(parts)})"
    return None


def _reachable(module, roots) -> tuple[list[str], bool, set, set[str]]:
    """What `roots` can reach in `module`, by the names their code reads:
    `(parts, all_sourced, modules, unstamped)` — the source of every function
    reached and the text of every constant read, sorted by name; whether every
    source could be read; the OTHER fused_render modules reached (the caller
    hashes those whole); and the names reached that are neither followed nor
    hashed (a cache, a lock — or a table someone added, which is what
    `tests/test_tasks_index.py` pins that set for).

    WALKED, NOT LISTED (Bugbot, #1525, said it of the modules below and it was
    as true here): the router's half of the derivation was ten function names,
    and `_note_prs`, `_limit_facts` and the hint tables were not among them.
    The package version in the stamp hid that — every release re-read
    everything anyway — and taking the version out (D1610) would have turned
    it into stale facts that outlive a fix. The walk follows the names the
    code reads, so a helper added tomorrow is in the stamp because it is
    called. Keyed by the name a thing is BOUND to in the module, so two
    bindings of one function cannot trade places between launches."""
    found: dict[str, str] = {}
    modules: set = set()
    unstamped: set[str] = set()
    sourced = True
    todo = [(fn.__name__, fn) for fn in roots]
    while todo:
        bound, fn = todo.pop()
        if bound in found:
            continue
        try:
            found[bound] = inspect.getsource(fn)
        except (OSError, TypeError):
            found[bound] = fn.__qualname__
            sourced = False
        for name in set(_names(fn.__code__)):
            if name in found or name not in vars(module):
                continue
            value = vars(module)[name]
            home = getattr(value, "__module__", None)
            if isinstance(value, types.ModuleType):
                if value.__name__.split(".")[0] == __name__.split(".")[0]:
                    modules.add(value)
            elif isinstance(value, types.FunctionType) and home == module.__name__:
                todo.append((name, value))
            elif (isinstance(value, (types.FunctionType, type))
                  and str(home).split(".")[0] == __name__.split(".")[0]):
                # Imported by name from another module of ours: that module
                # is part of the derivation, whole.
                modules.add(sys.modules.get(home))
            else:
                text = _constant(value)
                if text is not None:
                    found[name] = text
                else:
                    unstamped.add(name)
    modules.discard(None)
    return ([f"{name}={found[name]}" for name in sorted(found)], sourced,
            modules, unstamped)


def _fingerprint() -> str:
    """The derivation's own source, hashed. Imported lazily: the router imports
    this module, so the reverse import has to wait until first use.

    WHOLE MODULES for the ones the derivation delegates into (Bugbot, #1525):
    `_prompt` and `_parse_head` reach `strip_machinery`, `user_words`,
    `pane_file`, `ann_notes`, `epoch`, `ai_title` and more, and a list of
    function names is a list that goes stale the next time one is added. The
    two it has always delegated into are named; any other module of ours the
    walk reaches is hashed the same way. The router itself is hashed by what
    its scan can reach (`_reachable`): it is 11k lines that change with every
    feature, and a re-read per unrelated edit would be the wrong trade.

    NOT THE PACKAGE VERSION (D1610), unless a source cannot be read (a frozen
    build with no `.py`): then the version is all there is to tell two
    derivations apart, and it stamps as it used to."""
    global _stamp
    if _stamp is not None:
        return _stamp
    from fused_render.server.routers import claude_sessions, tasks as router  # noqa: PLC0415
    parts = [_FORMAT, "%d.%d" % sys.version_info[:2]]
    reached, sourced, modules, _unstamped = _reachable(
        router, (router._scan, router._rescan, router._new_scan))
    modules |= {tasks_store, claude_sessions}
    modules.discard(router)
    for mod in sorted(modules, key=lambda m: m.__name__):
        try:
            parts.append(inspect.getsource(mod))
        except (OSError, TypeError):
            parts.append(getattr(mod, "__name__", repr(mod)))
            sourced = False
    parts.extend(reached)
    if not sourced:
        parts.append(__version__)
    _stamp = hashlib.blake2b("\n".join(parts).encode("utf-8"), digest_size=8).hexdigest()
    return _stamp


def path() -> str:
    """This process's index file, ONE PER STAMP: differing derivations (another
    checkout, another release) each get their own file and never evict each
    other. `_fingerprint()` is memoized at first use, so the path is stable for
    the life of the process."""
    return os.path.join(tasks_store.STATE_DIR,
                        f"{_PREFIX}{_fingerprint()[:16]}{_SUFFIX}")


def _others() -> list[tuple[float, str]]:
    """Every other stamp's index file in the state dir as `(last write, name)`,
    newest first. The `-wal` counts: in WAL mode the main file's mtime is its
    last checkpoint, not its last write. ONE ranking, for `_prune` and for
    `_donors`: ranked two ways, the prune could delete the very file the
    adoption would have picked (Bugbot, CodeRabbit, PR #2827)."""
    state = tasks_store.STATE_DIR
    current = os.path.basename(path())
    found = []
    try:
        names = os.listdir(state)
    except OSError:
        return []
    for name in names:
        if not (name.startswith(_PREFIX) and name.endswith(_SUFFIX)) or name == current:
            continue
        newest = 0.0
        for suffix in ("", "-wal"):
            try:
                newest = max(newest, os.stat(os.path.join(state, name + suffix)).st_mtime)
            except OSError:
                pass
        if newest:
            found.append((newest, name))
    found.sort(reverse=True)
    return found


def _prune() -> None:
    """Once per process: drop stale per-stamp files. Keeps the current file and
    the `_KEEP_OTHERS` most recently written others newer than 14 days; also
    removes the legacy single file once the current one exists, and the older
    JSON scan cache outright. Never raises.

    THE NEWEST OTHER IS KEPT WHATEVER ITS AGE (D1610): it is what a new stamp
    adopts from (`_adopt`), and this runs first. A machine switched off for
    three weeks and then updated would otherwise delete the one file that
    spares it the cold read, a moment before reading it."""
    global _pruned
    if _pruned:
        return
    _pruned = True
    try:
        state = tasks_store.STATE_DIR
        current = os.path.basename(path())
        others = _others()
        cutoff = time.time() - _MAX_AGE_S
        doomed = [n for i, (m, n) in enumerate(others)
                  if i >= _KEEP_OTHERS or (m < cutoff and i > 0)]
        if os.path.exists(os.path.join(state, current)):
            doomed.append(FILE_NAME)
        for name in doomed:
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.unlink(os.path.join(state, name + suffix))
                except OSError:
                    pass
        try:
            os.unlink(os.path.join(state, _LEGACY_SCAN_FILE))
        except OSError:
            pass
    except Exception:  # noqa: BLE001 - housekeeping must never matter
        logger.debug("tasks index: prune failed", exc_info=True)


def _connect() -> sqlite3.Connection:
    os.makedirs(tasks_store.STATE_DIR, exist_ok=True)
    con = sqlite3.connect(path(), timeout=5.0, isolation_level=None)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
    con.execute(
        "CREATE TABLE IF NOT EXISTS transcripts ("
        " path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL,"
        " head TEXT NOT NULL, scan TEXT NOT NULL, updated REAL NOT NULL)")
    stamp = _fingerprint()
    row = con.execute("SELECT value FROM meta WHERE key='version'").fetchone()
    if row is None or row[0] != stamp:
        # Files are per stamp (`path()`), so this is a fresh file, a 16-hex
        # collision or a corrupt one. Dropped, and with them this process's
        # memory of what it has written (Bugbot, #1525): the next `save` then
        # backfills every transcript it holds rather than the two that moved.
        if row is not None:
            logger.info("tasks index: stamp %s → %s, rebuilding", row[0], stamp)
        con.execute("DELETE FROM transcripts")
        con.execute("INSERT OR REPLACE INTO meta VALUES ('version', ?)", (stamp,))
        _saved.clear()
    _prune()
    return con


def _stat(p: str) -> tuple[int, int] | None:
    try:
        st = os.stat(p)
    except OSError:
        return None
    return st.st_size, st.st_mtime_ns


def seed(scan_cache: dict[str, dict], lock: threading.Lock | None = None) -> tuple[int, int]:
    """Fill the router's scan cache and the store's head cache from the index,
    for every transcript whose size and mtime still match. Returns (seeded,
    held) — how many were taken, how many the index held. Called ONCE, by the
    warm-up, before the first build; never by a build itself."""
    global _enabled
    started = time.monotonic()
    seeded = held = 0
    try:
        with _LOCK:
            con = _connect()
            try:
                rows = con.execute(
                    "SELECT path, size, mtime_ns, head, scan FROM transcripts").fetchall()
            finally:
                con.close()
        held = len(rows)
        # Written under the router's build lock, like `save` reads: a narrowed
        # build on the changes path may be walking these caches already.
        with (lock if lock is not None else threading.Lock()):
            for p, size, mtime_ns, head_text, scan_text in rows:
                live = _stat(p)
                if live is None or live != (size, mtime_ns):
                    continue
                try:
                    head = json.loads(head_text)
                    scan = json.loads(scan_text)
                except ValueError:
                    continue
                if not isinstance(scan, dict) or scan.get("size") != size:
                    continue
                if not isinstance(head, list) or len(head) != 6:
                    continue
                cwd, first_ts, prompt, pane, entrypoint, settled = head
                tasks_store._HEAD_CACHE[p] = (size, cwd, first_ts, prompt, pane,
                                              entrypoint, bool(settled))
                scan_cache[p] = scan
                _saved[p] = size
                seeded += 1
        _enabled = True
    except Exception:  # noqa: BLE001 — a cache that cannot be read is a cold start
        logger.warning("tasks index: unreadable, starting cold", exc_info=True)
        _reset_file()
        _enabled = True
    adopted = 0
    try:
        adopted = _adopt(scan_cache, lock if lock is not None else threading.Lock())
    except Exception:  # noqa: BLE001 — nothing adopted is the cold start it always was
        logger.warning("tasks index: could not adopt an older index", exc_info=True)
    logger.info("tasks index: seeded %d of %d transcripts in %.2fs%s",
                seeded, held, time.monotonic() - started,
                f", adopted {adopted} from an older index (re-deriving)" if adopted else "")
    return seeded, held


def _donors() -> list[str]:
    """Every other stamp's index file, newest write first (`_others`)."""
    return [os.path.join(tasks_store.STATE_DIR, name) for _written, name in _others()]


def _texts(value) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _fits(head, scan, size: int) -> bool:
    """Is an adopted row the shape today's listing reads? Another derivation
    wrote it, so nothing about it is taken on trust: every field `_new_scan`
    has is checked for the type the listing indexes it as — a `prs` entry
    with no `repo` would drop its row, a `worktrees` that is not a list of
    paths would be handed to teardown — and a row that does not fit is not
    adopted: its transcript is read cold, as it always was."""
    if not isinstance(head, list) or len(head) != 6:
        return False
    cwd, first_ts, prompt, pane, entrypoint, _settled = head
    if not (isinstance(cwd, (str, type(None))) and isinstance(entrypoint, (str, type(None)))
            and (first_ts is None or _number(first_ts))
            and isinstance(prompt, str) and isinstance(pane, str)):
        return False
    if not isinstance(scan, dict) or scan.get("size") != size:
        return False
    offset, count, tail = scan.get("offset"), scan.get("count"), scan.get("tail")
    if type(offset) is not int or not 0 <= offset <= size:
        return False
    if type(count) is not int or count < 0 or not isinstance(tail, list):
        return False
    for prompt in tail:
        # `at` has to be THERE (None is a value the listing reads; a missing
        # key is a KeyError that drops the row).
        if not (isinstance(prompt, dict) and isinstance(prompt.get("body"), str)
                and isinstance(prompt.get("anchor"), str) and "at" in prompt
                and (prompt["at"] is None or _number(prompt["at"]))):
            return False
    for key in ("title", "command", "reply", "reply_line"):
        if not isinstance(scan.get(key, ""), str):
            return False
    for key in ("reply_at", "served_at"):
        if not _number(scan.get(key, 0.0)):
            return False
    prs = scan.get("prs", [])
    if not isinstance(prs, list):
        return False
    for pr in prs:
        if not (isinstance(pr, dict) and isinstance(pr.get("repo"), str)
                and type(pr.get("number")) is int and isinstance(pr.get("url"), str)):
            return False
    return _texts(scan.get("worktrees", [])) and _texts(scan.get("gh_pr_tool_ids", []))


def _donor_rows(donor: str, wanted: set[str]) -> list | None:
    """The rows another stamp's index holds for the `wanted` transcripts that
    still match the disk — `[]` when it holds too few of them to be worth
    adopting, None when it cannot be read as an index.

    THE LIGHT QUERY FIRST: paths, sizes and mtimes only. "Missing" also counts
    every transcript the listing never scans (a bot's, an expert's, a deleted
    task's — dropped before `_scan`, so in no index), and a machine with a few
    of those would otherwise read every donor in full on every launch and
    adopt the handful of files another running build happened to index last.
    A donor that can supply fewer than `_ADOPT_MIN` is passed over for a few
    milliseconds, and those few are read by the build, as they always were.

    READ-ONLY FIRST, as a URI so a home with a space or a `#` in it (or a
    drive letter) is still the same file. Then the ordinary way: an index is
    a WAL database, and some SQLite builds (macOS's own 3.51 among them)
    refuse to open one read-only unless its `-shm` already exists — which it
    does not once the process that wrote it has gone, the usual case here.
    The second open only ever SELECTs."""
    uri = pathlib.Path(os.path.abspath(donor)).as_uri() + "?mode=ro"
    for target, as_uri in ((uri, True), (donor, False)):
        try:
            con = sqlite3.connect(target, uri=as_uri, timeout=1.0)
            try:
                held = con.execute(
                    "SELECT path, size, mtime_ns FROM transcripts").fetchall()
                match = {p for p, size, mtime_ns in held
                         if p in wanted and _stat(p) == (size, mtime_ns)}
                if len(match) < _ADOPT_MIN:
                    return []
                rows = con.execute(
                    "SELECT path, size, mtime_ns, head, scan FROM transcripts").fetchall()
                return [row for row in rows if row[0] in match]
            finally:
                con.close()
        except sqlite3.Error:
            continue
    return None


def _adopt(scan_cache: dict[str, dict], lock: threading.Lock) -> int:
    """Seed what this stamp's index does not hold from the newest index ANOTHER
    stamp wrote, provisionally (D1610). Returns how many transcripts it took.

    A new stamp used to mean an empty index, and an empty index means the
    first listing waits for every transcript on the machine to be read from
    byte zero. The last derivation's facts are almost always today's facts —
    the stamp moves when any line of two modules does — so they stand in:
    same validity test as `seed` (size and mtime still match), each row
    checked for shape (`_fits`) and cut to a blank record's keys, so a key
    this derivation added is there and one it dropped is not. `routers/tasks._reindex` then reads each
    adopted transcript again and `settle`s it; until then `save` leaves it
    out of this stamp's file, so a fact is only ever stored under the
    derivation that produced it.

    Only when enough is missing, AND a donor can supply enough of it, to be
    worth it (`_ADOPT_MIN`, `_donor_rows`): an ordinary launch misses the few
    transcripts that changed and the ones the listing never scans, and is
    left exactly as it was — those are read by the build."""
    missing = {p for p in tasks_store.transcripts() if p not in scan_cache}
    if len(missing) < _ADOPT_MIN:
        return 0
    from fused_render.server.routers import tasks as router  # noqa: PLC0415
    adopted = 0
    for donor in _donors():
        if len(missing) < _ADOPT_MIN:
            break
        rows = _donor_rows(donor, missing)
        if not rows:
            # Not an index this build can read, or too little in it to adopt:
            # the next donor, or the cold read.
            continue
        with lock:
            for p, size, mtime_ns, head_text, scan_text in rows:
                if p not in missing or _stat(p) != (size, mtime_ns):
                    continue
                try:
                    head = json.loads(head_text)
                    scan = json.loads(scan_text)
                except (ValueError, TypeError):
                    continue  # not JSON, or not text at all: this row only
                if not _fits(head, scan, size):
                    continue
                cwd, first_ts, prompt, pane, entrypoint, settled = head
                tasks_store._HEAD_CACHE[p] = (size, cwd, first_ts, prompt, pane,
                                              entrypoint, bool(settled))
                blank = router._new_scan()
                scan_cache[p] = {key: scan.get(key, blank[key]) for key in blank}
                _provisional.add(p)
                missing.discard(p)
                adopted += 1
    return adopted


def provisional() -> list[str]:
    """The transcripts still standing on another derivation's facts."""
    return sorted(_provisional)


def is_provisional(p: str) -> bool:
    """Is `p` still standing on another derivation's facts?"""
    return p in _provisional


def settle(p: str) -> None:
    """`p` was read again under this derivation: its facts are its own now,
    and the next `save` writes them."""
    _provisional.discard(p)


def save(scan_cache: dict[str, dict], lock: threading.Lock | None = None) -> int:
    """Write every transcript whose scan moved since the last save, with the
    head the store holds for it. Returns how many rows were written. A no-op
    until `seed` has run, so tests and lean servers never touch the disk.

    `lock` is the router's build lock: the scan records are mutated by a
    build, and the changes path runs narrowed builds on other threads, so the
    records are read under it. Held only while they are collected, never
    while the database is written."""
    if not _enabled:
        return 0
    pending: list[tuple] = []
    now = time.time()
    held = lock if lock is not None else threading.Lock()
    try:
        with held:
            for p, scan in list(scan_cache.items()):
                size = scan.get("size")
                if not isinstance(size, int) or size < 0:
                    continue
                if _saved.get(p) == size:
                    continue
                if p in _provisional:
                    # Another derivation's fact (`_adopt`): not this stamp's
                    # to store until `_reindex` has read the file again.
                    continue
                head = tasks_store._HEAD_CACHE.get(p)
                if head is None or head[0] != size:
                    # The head is re-read lazily, on the next `_place`; without
                    # it the row is not reproducible from the index, so it
                    # waits a build.
                    continue
                live = _stat(p)
                if live is None or live[0] != size:
                    continue
                try:
                    pending.append((p, size, live[1],
                                    json.dumps(list(head[1:]), default=str),
                                    json.dumps(scan, default=str), now))
                except (TypeError, ValueError, RuntimeError):
                    continue
    except RuntimeError:  # a record changed under the walk: next build's save
        return 0
    if not pending:
        return 0
    try:
        with _LOCK:
            con = _connect()
            try:
                con.execute("BEGIN")
                con.executemany(
                    "INSERT OR REPLACE INTO transcripts"
                    " (path, size, mtime_ns, head, scan, updated) VALUES (?,?,?,?,?,?)",
                    pending)
                con.execute("COMMIT")
            finally:
                con.close()
    except Exception:  # noqa: BLE001 — a save that fails costs the next launch its warmth
        logger.debug("tasks index: save failed", exc_info=True)
        return 0
    for row in pending:
        _saved[row[0]] = row[1]
    return len(pending)


def forget() -> None:
    """Drop what this process remembers having saved (tests, `reset_cache`)."""
    _saved.clear()
    _provisional.clear()


def _reset_file() -> None:
    for suffix in ("", "-wal", "-shm"):
        try:
            os.remove(path() + suffix)
        except OSError:
            pass
