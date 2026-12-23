"""Task numbers and unread marks — the two global stores behind the Tasks page.

A **task is a Claude Code session**, 1:1, and the session store is Claude Code's,
not ours. So neither of the facts this module keeps can live inside a transcript:
a transcript has no room for "this is TASK-003 of ~/Desktop/fused", and it
certainly has no room for "the human has read this message". Both are ours, both
are keyed by session, and both therefore live here.

**Global, deliberately — not branch-scoped.** `storage.home_dir()` nests state
under the checkout's branch so a dev branch cannot fire the baseline install's
schedule. Sessions are the other kind of thing: `~/.claude/projects` is one pool
for the whole machine, so a task numbered from a worktree must keep that number
when the same session is read from main. This mirrors exactly what
`server/routers/claude_sessions.py` does with `session_names.json` /
`triage.json`, and uses the same directory as those, for the same reason.

## `task_ids.json` — allocate once, never renumber

    {"<session-id-or-pending-key>": {"project": "/Users/…/fused", "n": 3}}

Numbers restart at 1 **per project** (a project is a folder — see §2 of the
design; a task on `~/x/foo.py` is a task in `~/x`), and allocation is
"max n seen for this project, plus one", read and written under one lock. That
rule is the whole point: TASK-002 does not become TASK-001 when TASK-001 is
deleted. A number the user has seen, quoted in a note, or typed into a message
must keep meaning the same thing, and a compacting scheme buys tidiness by
breaking that. Gaps are the price and they are the correct price.

**A draft is the one row whose project can still change**, and it is the one
exception this rule needs. The New task modal numbers what you are typing at the
first keystroke, in whatever folder the form is pointed at THEN — and then the
person changes the folder. Allocate-once let the number ride along, so a project
counting TASK-001…015 showed a TASK-202 borrowed from the project the draft was
started in (Akshil, 2026-09-11). Nothing had been promised: a draft is not a
task yet, nobody has quoted its number in a note, and the number it shows is a
claim about which project it belongs to. So `ensure_ids(…, reproject=True)`
drops the mapping of a draft whose project has moved and allocates afresh in the
project it NOW points at. The old number is SPENT, never released (`_spend`) —
a gap in the old project, which is the same price every delete above pays. The
moment the draft becomes a real task (`rekey` onto `pending:<entry-id>`) the
number is fixed like every other, because from there on it is one the user has
been shown as booked.

A task that exists before its session does (§5: a message scheduled for
tomorrow has nothing to run in yet) is keyed `pending:<entry-id>` and gets its
number then. `rekey` moves that number onto the session id at the first run, so
the row the user has been watching keeps its name instead of being renumbered
the moment it finally does something.

## `read.json` — unread, per message

    {"__initialized_at__": 1755300000.0,
     "__seen_done__": {"<task-key>": 1755300000.0},
     "<session-id>": {"last_read_at": 1755300000.0,
                      "read_ids": ["MSG-003"], "read_floor": 0}}

**Why an explicit id set and not a watermark.** A watermark ("everything up to
MSG-003 is read") cannot express the thing the design actually asks for: unread
is tracked *per message*, and clicking MSG-003 marks MSG-003 read — not MSG-002,
which the user skipped past and still means to read. A watermark alone would
mark it read as a side effect, and silently losing a notification is the one
failure this feature exists to prevent.

The set's cost is that it grows without bound, so `read_floor` is a watermark
used **only as a compaction floor**: once the set covers a contiguous run from
MSG-001, that run collapses into the floor and leaves the set. Every id at or
below the floor is implicitly read, so the common case (a user who reads a
thread through) stores one integer instead of a thousand strings, and the
sparse case (read 3, skipped 2) keeps the exact truth it needs. `last_read_at`
is the wall clock of the most recent mark; it is not consulted when deciding
whether a message is read — reading it as a floor would reintroduce the bug the
set exists to avoid.

**Marking a WHOLE task read** (the List row's own button) is not a second
mechanism and did not need one. It is `mark_read_many` with every message the
thread holds — one lock and one write for a thread of 89, where clicking through
was 89 of each — and the compaction above is what turns it into the watermark it
should be: a contiguous run from MSG-001 folds into `read_floor` and the id list
comes out empty, which is precisely "everything in this task is read", stored as
one integer. The caller passes the ids; the mark still reaches nowhere on its
own, so the invariant one message carries is the invariant the batch carries.

**Day one.** A store that has never existed would otherwise say every message
ever written is unread — on a real machine that was 1,946 unread across 174 of
192 tasks, a badge on everything and therefore a badge that means nothing.
Unread has to mean "arrived since I started using this", so `initialize` stamps
each existing task's floor at its current message count exactly once, under the
`__initialized_at__` guard. Same mechanism as the compaction floor above, set at
the start rather than accumulated — and per task, not one global clock, so a
task that appears LATER still has its first message land unread.

**`__seen_done__` — the sidebar's "finished since you last looked" marks.**
A second, coarser kind of "seen", kept beside the per-message marks but never
mixed into them: `{task key: the row's last_active when the user last saw it
finished}`. The global sidebar's Notifications section lights a finished task
until the user has looked at it, and that map is what remembers the look. It
lived in the page's localStorage (`fused-render:tasks-seen`) until D1386: the
desktop app walks ports 1777..1787 and then an ephemeral one, every port is a
new browser origin with EMPTY storage, so a relaunch that landed on another port
re-announced every finished task the user had already dismissed. Anything the
user would miss across a relaunch lives behind an API, so it lives here
(`POST /api/tasks/seen` writes it, `GET /api/tasks/pulse` carries it back).

It is ONE TOP-LEVEL KEY, not a field on each task's record, for the same reason
`__initialized_at__` is: the per-task records are the compaction floor's, and
`_read_record` / `mark_read_many` / `initialize` / `forget_session` only ever
look a task key up or pop it, so a dunder key no session id or `pending:<id>`
can spell is invisible to every one of them. It is a WHOLE-MAP REPLACE
(`set_seen_done`): the client already computes the next map (`seenAfterVisit`
drops keys no longer listed), and last-write-wins across windows is the right
merge for "what I have seen" — a merge here would resurrect the keys the client
just pruned.

Nothing here raises for input it cannot read: a missing store, a corrupt store,
a record of the wrong shape, a transcript that vanished mid-walk — each degrades
to "no number/no marks yet", never to a failed listing. Same posture as every
other registry in this package.

No import of anything under `fused_render.server`: `server/app.py` imports the
tasks router, the router imports this module. Keeping that one-way means the
constants below are duplicated from `claude_sessions.py` rather than imported —
the same deliberate local duplication `claude_artifacts.py` makes of the same
two lines.
"""
from __future__ import annotations

import contextlib
import glob
import json
import logging
import math
import os
import re
import threading
import time
import urllib.parse
from collections.abc import Callable
from datetime import datetime, timezone

from fused_render import _platform
from fused_render._view_url_codec import canonical_fs_path
from fused_render.agent_backends import roots

logger = logging.getLogger(__name__)

# Claude Code's projects dir, read at import (CLAUDE_CONFIG_DIR wins where
# set — `agent_roots.claude_dir`). Kept module-level under its old name
# because the tests monkeypatch it at a tmp dir; `projects_roots()` is what
# the readers walk, and it puts the Copilot root beside whatever this says.
CLAUDE_DIR = roots.claude_dir()
PROJECTS_DIR = os.path.join(CLAUDE_DIR, "projects")


def projects_roots(projects_dir: str | None = None) -> list[tuple[str, str]]:
    """`[(backend, projects dir), ...]` — every root a transcript can sit
    under: the Claude root (`projects_dir` when a caller names one, else
    `PROJECTS_DIR`) and fused's own Copilot root (docs/COPILOT_BACKEND.md D3).
    Always both, whatever the Preferences toggles say: a disabled backend's
    old sessions still belong in the list, read-only."""
    return roots.projects_roots(projects_dir or PROJECTS_DIR)

# The same directory claude_sessions.py keeps session_names.json and triage.json
# in, and for the same reason: global, never branch-nested. Derived from the env
# at import like its twin, so overriding either in a test overrides both only if
# both are overridden — tests that read triage must patch that module too.
STATE_DIR = os.path.join(
    os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render"),
    "claude-sessions")

TASK_IDS_FILE = "task_ids.json"
READ_FILE = "read.json"

# What a task with no session yet is keyed by (§5). The entry id is already
# unique and already sorts by due time, so nothing is minted for this.
PENDING_PREFIX = "pending:"

# What a number nobody holds any more is parked under (`_spend`). Not a task
# key and never read as one: a `(project, n)` pair is allocated exactly once, so
# this can collide with no session id, no `pending:` key and no draft key.
SPENT_PREFIX = "spent:"

# Zero-padded to three, and no further: TASK-1000 is simply four digits wide.
# Padding is for a column of numbers to line up, not a limit.
_TASK_WIDTH = 3
_MSG_WIDTH = 3


def pending_key(entry_id: str) -> str:
    """The task key for a scheduled message that has not run yet."""
    return PENDING_PREFIX + entry_id


def pending_entry(key: str) -> str:
    """`pending_key` read backwards: the entry id inside a `pending:<entry-id>`
    task key, and "" for a key that is a session id.

    The inverse exists because the entry id is the one name a queued task has
    that NEVER MOVES — the key itself rekeys onto the session the moment the
    leader's run mints one (§5) — so every client gesture aimed at a waiting
    chat (open it, skip it, cancel it) has to be able to name the entry rather
    than the row. Spelled here, beside the forward rule, so the prefix is
    written once."""
    key = str(key or "")
    return key[len(PENDING_PREFIX):] if key.startswith(PENDING_PREFIX) else ""


def format_task_id(n: int) -> str:
    return f"TASK-{n:0{_TASK_WIDTH}d}"


def format_message_id(n: int) -> str:
    return f"MSG-{n:0{_MSG_WIDTH}d}"


def message_ids(count: int) -> list[str]:
    """`MSG-001 … MSG-<count>`, oldest first — the ids of a thread of `count`
    messages. Pure, because message ids are *derived*: the Nth message of a
    task in time order IS MSG-N, and storing that would only create something
    that could disagree with the thread."""
    return [format_message_id(n) for n in range(1, max(0, count) + 1)]


def message_number(message_id: str) -> int:
    """`"MSG-012"` -> 12, and 0 for anything that isn't one — an id from a
    future format, a truncated store, a client typo. 0 sorts below every real
    message, so an unreadable id can never be mistaken for a read one."""
    if not isinstance(message_id, str):
        return 0
    text = message_id.strip().upper()
    if not text.startswith("MSG-"):
        return 0
    try:
        return max(0, int(text[4:]))
    except ValueError:
        return 0


# ------------------------------------------------------------------ the files


def _read_state(filename: str) -> tuple[dict, bool]:
    """`(data, corrupt)` for one store in STATE_DIR. Missing or EMPTY (0 bytes)
    is `({}, False)` — nothing saved yet. A file that is there but does not
    read as a json dict is `({}, True)`: the caller that is about to WRITE must
    not mistake it for an empty store (`_update` moves it aside first). A read
    that FAILS (any OSError but FileNotFoundError) raises: a store that could
    not be read is neither empty nor corrupt."""
    path = os.path.join(STATE_DIR, filename)
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return {}, False
    except ValueError:
        # Undecodable bytes (UnicodeDecodeError): corrupt, not unreadable.
        return {}, True
    # Any other OSError (PermissionError, EMFILE, EIO) is the read failing,
    # not the file being bad: it propagates, so `_update` refuses the write
    # rather than set aside a good store and rewrite it with one entry.
    if not text.strip():
        return {}, False
    try:
        data = json.loads(text)
    except ValueError:
        return {}, True
    if not isinstance(data, dict):
        return {}, True
    return data, False


def load_state(filename: str) -> dict:
    """A json dict from STATE_DIR, or {} — missing/corrupt is not an error.
    Same helper, same posture, as claude_sessions._load_state; duplicated here
    rather than imported so this module keeps its no-server-imports rule.
    Reading never touches a corrupt file; only `_update`, about to write over
    it, moves it aside. A read that fails (PermissionError, EMFILE, EIO)
    answers {} here too — a listing must not fall over — but `_update`
    refuses to write on one."""
    try:
        return _read_state(filename)[0]
    except OSError as e:
        logger.warning("tasks_store: could not read %s (%s); reading it as empty",
                       filename, e)
        return {}


def _set_aside_corrupt(filename: str) -> str | None:
    """Move a store that exists but does not parse to
    `<filename>.corrupt-<unix ts>` beside it, and log it. Called under the
    store's lock by `_update` just before it writes fresh, so a bad file costs
    the reads in between — never the bytes (2026-11-04: a parse error used to
    read as {} and the next star overwrote every other one). Once per bad
    file: after the move the live name is gone or freshly written. Answers the
    new path, or None when the move itself failed — and then `_update`
    refuses the write, so the corrupt bytes stay where they are rather than
    being written over (CodeRabbit, PR #2100)."""
    path = os.path.join(STATE_DIR, filename)
    base = f"{path}.corrupt-{int(time.time())}"
    aside, n = base, 0
    while os.path.exists(aside):
        n += 1
        aside = f"{base}-{n}"
    try:
        os.replace(path, aside)
    except OSError as e:
        logger.warning("tasks_store: %s does not parse and could not be moved "
                       "aside (%s); refusing the write", path, e)
        return None
    logger.warning("tasks_store: %s did not parse; moved it to %s and started "
                   "a fresh one", path, aside)
    return aside


def _open_lockfile(path: str):
    """Open (creating if needed, NEVER truncating) the sibling lock file at
    `path`, seeked to 0. Shared by the lease functions and `locked_path` so
    the "do not truncate a file a rival holds locked" rule (94c742931) is
    written once."""
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    handle = open(path, "a+")
    handle.seek(0)
    return handle


@contextlib.contextmanager
def locked_path(lock_path: str):
    """Hold the lock file at `lock_path` exclusively, across processes, for an
    arbitrary critical section — blocking until it is free (`flock(LOCK_EX)`).
    NOT REENTRANT (`flock` is per open file description): taking it twice in
    one process, on one thread or two, waits on yourself. A caller that nests
    must keep its own depth guard — see `schedule._store_lock`."""
    handle = _open_lockfile(lock_path)
    try:
        _platform.flock(handle)
        yield
    finally:
        # Closing the handle drops the flock.
        handle.close()


@contextlib.contextmanager
def locked(filename: str):
    """Hold `filename`'s sibling `.lock` (in STATE_DIR) exclusively for an
    arbitrary caller-defined critical section — the same lock `_update` takes
    for its own read-modify-write, exposed here for a caller
    (`queue_manager`) whose critical section is more than one `mutate(data)`
    call: it needs to RE-READ the store, run its own decision logic against
    the fresh read, and write back, all under one hold, which `_update`'s
    single-callback shape cannot express.

    Cross-process (`flock`); see `locked_path`. Not reentrant."""
    with locked_path(os.path.join(STATE_DIR, filename) + ".lock"):
        yield


def _update(filename: str, mutate):
    """Read-modify-write one store under an exclusive lock; return whatever
    `mutate` returns.

    The lock is a sibling `.lock` file held for the whole read-modify-write, not
    just the write — the same shape as `api_claude_session_triage`. Two shells
    marking different messages read is not exotic (the app runs several windows
    against one server, and FastAPI serves sync routes from a threadpool), and
    without the read inside the lock the second writer would persist a snapshot
    taken before the first one's change and drop it.

    A store that exists but does not parse reads as `{}` to `mutate`, but is
    moved aside (`<filename>.corrupt-<ts>`) before the write lands — never
    silently overwritten; a move that fails refuses the write (OSError). An empty file is just empty. A read that FAILS
    (`_read_state` raises) refuses the write: the OSError propagates and the
    file is left as it was."""
    path = os.path.join(STATE_DIR, filename)
    with locked(filename):
        data, corrupt = _read_state(filename)
        result, changed = mutate(data)
        if changed:
            # A file that is there but does not parse is NOT an empty store:
            # it is set aside, not written over (`_set_aside_corrupt`).
            # A set-aside that fails refuses the write (the bytes are kept).
            if corrupt and _set_aside_corrupt(filename) is None:
                raise OSError(f"tasks_store: {path} does not parse and could "
                              "not be moved aside; refusing to overwrite it")
            # Atomic: unlocked readers (`load_state` in a listing) must never
            # see a half-written file and read it as `{}`. A tmp file beside
            # it, then `os.replace`.
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2, ensure_ascii=False)
            os.replace(tmp, path)
    return result


# Open lease handles this process currently holds, keyed by lease file name.
# The handle itself — not a bool — is what's kept: closing or dropping it is
# what would release the flock, so staying open for the rest of the process's
# life IS the lease, and the OS already does the "release on crash" part for
# free the moment the process exits.
_lease_handles: dict[str, object] = {}
_lease_lock = threading.Lock()


def duties_dir() -> str:
    """Where the machine-duties lease and the queue index live: `STATE_DIR`,
    nested per branch ref (`_branch.branch_dir`) — baseline is `STATE_DIR`
    itself, byte-identical to before.

    THE ONE BRANCH-NESTED THING IN HERE, on purpose. The scheduler's own
    store (`schedule.store_path`, under `storage.home_dir()`) is per branch,
    so a worktree server's scheduled messages are in its own file — but the
    lease deciding WHO ticks was global, so while the desktop app ran it
    held the lease for every branch and ticked only its own store: an
    immediate task made on a dev server read `upcoming` for ever and only
    started on Run now (Akshil, 2026-10-07 and again 2026-10-16). The lease
    follows the store it guards, and so does the queue index the leader
    pumps, so two leaders never pump one line. Task identity (`task_ids`,
    drafts, read, deleted) stays global: the transcripts are."""
    from fused_render._branch import branch_dir  # noqa: PLC0415
    return branch_dir(STATE_DIR)


def _open_lease_file(name: str, *, machine_wide: bool = False):
    """Open (creating if needed) `name`'s lease file WITHOUT EVER TRUNCATING
    IT (`"a+"`): a rival process may already hold the lock by the time this
    runs. Always returns the handle seeked to 0.

    In `duties_dir()` (per branch ref) by default — the scheduler's lease
    follows the store it guards. `machine_wide=True` puts it in `STATE_DIR`
    itself regardless of branch: the index watcher lease exists to elect ONE
    watcher per Mac across the installed app and every dev server, which a
    per-branch file cannot do (each server would simply own its own)."""
    base = STATE_DIR if machine_wide else duties_dir()
    return _open_lockfile(os.path.join(base, name))


def acquire_lease_blocking(name: str) -> None:
    """Claim `name`'s lease file exclusively, waiting as long as it takes,
    and keep holding it for the rest of this process's life — no release
    call exists, because an orderly release isn't the point: the OS drops
    the lock the instant this process exits or crashes, which is what lets
    some other process (or this one, later) retry and win the role (B2's
    "holder-less case retried later"). Returns once this process holds the
    lease (or returns immediately if it already did — idempotent: calling
    it again for a lease this process already holds returns without
    touching the filesystem again).

    This BLOCKS THE CALLING THREAD, potentially for a long time — call it
    from a thread you can afford to park (a background worker, never a
    request-handling thread).

    A plain `flock(LOCK_EX)`, no `LOCK_NB` — the kernel parks this thread
    until the lock is free, which is a true indefinite wait.

    `_lease_lock` is held only around the bookkeeping (the idempotence check
    and registering the winning handle), never across the actual wait —
    different lease NAMES are unrelated, and holding the lock across a
    long block would freeze every other name's `acquire_lease_blocking`
    call in this process for the whole wait."""
    with _lease_lock:
        if name in _lease_handles:
            return
    handle = _open_lease_file(name)
    _platform.flock(handle)
    with _lease_lock:
        if name in _lease_handles:
            handle.close()
            return
        _lease_handles[name] = handle


def try_acquire_lease(name: str, *, machine_wide: bool = False) -> bool:
    """Claim `name`'s lease WITHOUT waiting: True when this process now holds
    it (or already did — idempotent, same as `acquire_lease_blocking`), False
    when another open file description holds it. Unlike the blocking claim,
    a lease taken this way may be handed back with `release_lease` — the
    index watcher's ownership lease (`server/index_owner.py`) yields to a
    preferred process instead of holding for life."""
    with _lease_lock:
        if name in _lease_handles:
            return True
        handle = _open_lease_file(name, machine_wide=machine_wide)
        if not _platform.flock(handle, blocking=False):
            handle.close()
            return False
        _lease_handles[name] = handle
        return True


def release_lease(name: str) -> None:
    """Give back a lease this process holds (a no-op when it holds none).
    Closing the handle is what drops the flock."""
    with _lease_lock:
        handle = _lease_handles.pop(name, None)
    if handle is not None:
        handle.close()


def reset_leases_for_tests() -> None:
    """Test-only escape hatch: release every lease this process holds, so a
    test can simulate losing/giving up a role (or simply not leak a held
    lease into the next test's `tmp_path`-scoped `STATE_DIR`) without exiting
    the interpreter — the only way a lease is ever released for real in
    production, where `acquire_lease_blocking` is deliberately
    one-directional."""
    with _lease_lock:
        handles = list(_lease_handles.values())
        _lease_handles.clear()
    for handle in handles:
        handle.close()


# --------------------------------------------------------------- task numbers


def _record(store: dict, key: str) -> dict | None:
    rec = store.get(key)
    if not isinstance(rec, dict):
        return None
    try:
        n = int(rec.get("n"))
    except (TypeError, ValueError):
        return None
    if n <= 0:
        return None
    project = rec.get("project")
    out = {"project": project if isinstance(project, str) else "", "n": n}
    # SPENT rides along, read-only: a rekey whose target already had a number
    # stamps the OLD key this way instead of leaving it looking exactly like a
    # live reservation (see `_apply_rekey`). `task_ids()` is the one place that
    # answer has to reach — a caller deciding whether a `new:<file>` key is
    # still owed a settle pass (routers/tasks.py `_settle_new_chats`) — so it
    # is carried through here rather than filtered out.
    if rec.get("spent"):
        out["spent"] = True
        moved_to = rec.get("moved_to")
        if isinstance(moved_to, str) and moved_to:
            out["moved_to"] = moved_to
    # A PICKED ICON rides along the same way (`set_icon`): the slot the
    # user chose over the number's own. Anything out of range is dropped, so a
    # record edited by hand cannot index past the sprite.
    slot = rec.get("icon_slot")
    if isinstance(slot, int) and not isinstance(slot, bool) and 0 <= slot < ICON_COUNT:
        out["icon_slot"] = slot
    # ...and the user's own WORD on the icon (`icon`, 2026-11-16): "on" (a
    # pick), "off" (Remove). Anything else reads as absent — follow the star.
    # Carried here so a rekey moves it with the number (`_apply_rekey`).
    word = rec.get("icon")
    if word in (ICON_ON, ICON_OFF):
        out["icon"] = word
    return out


def task_ids() -> dict:
    """Every allocated number, as `{key: {"project": str, "n": int}}`, with
    unreadable records dropped."""
    store = load_state(TASK_IDS_FILE)
    out = {}
    for key, rec in store.items():
        clean = _record(store, key)
        if clean is not None:
            out[key] = clean
    return out


def erased(key: str = "") -> set[str]:
    """Every key whose number is a RESERVATION rather than a live task — the
    records `forget_session` stamped when the session behind them was erased.

    Split out rather than carried on `task_ids()` because the two answers are
    read for opposite reasons: `task_ids()` is "what number does this wear, and
    in which project", and every caller of it wants a reserved number to keep
    answering that (the number must never be reissued, whatever became of the
    session). This is the other question — "is there still anything behind it" —
    and exactly one caller asks it: the tasks listing, deciding whether a draft
    bound to a session may still stand in behind it rather than becoming an
    ordinary row of its own (routers/tasks.py `_draft_rows`, review
    2026-09-12).

    `key` narrows it to one lookup; the default answers for the whole store."""
    store = load_state(TASK_IDS_FILE)
    keys = [key] if key else list(store)
    return {k for k in keys
            if isinstance(store.get(k), dict) and store[k].get("erased")}


def _counter(project: str) -> str:
    """The name of the counter a project's numbers come out of: its canonical
    spelling (`canonical_fs_path`). The record still stores the project as it
    was given; only the counter is looked up by the canonical name.

    A guessed project (the lossy directory-name decode) mints no number at all
    under the queue (`routers/tasks.py::_numbers`), so no counter is keyed on
    the wrong spelling in the first place."""
    return canonical_fs_path(project or "")


def _next_numbers(store: dict) -> dict[str, int]:
    """project (canonical, see `_counter`) -> highest number allocated in it.
    "Max seen plus one" is the allocation rule precisely so a deleted task's
    number is never handed out again: counting live tasks would recycle it."""
    high: dict[str, int] = {}
    for key in list(store):
        rec = _record(store, key)
        if rec is None:
            continue
        counter = _counter(rec["project"])
        if rec["n"] > high.get(counter, 0):
            high[counter] = rec["n"]
    return high


def _spend(store: dict, rec: dict) -> None:
    """Park a number nobody holds any more where nothing will hand it out again.

    Releasing a number is the one thing allocate-once forbids, and a record
    simply DELETED would release it: `_next_numbers` reads the high-water mark
    straight off this store, so dropping the highest record in a project hands
    that number to the next task there — the exact renumber `rekey` refuses to
    cause and `forget_session` keeps a reservation to avoid. The reservation
    here is the same idea under a key that is not a task's: the mark stands, the
    number becomes a gap, and nothing joins a row onto it (Akshil, 2026-09-11).
    """
    store[SPENT_PREFIX + "%s#%d" % (rec["project"], rec["n"])] = dict(rec)


def _apply_rekey(store: dict, old: str, new: str) -> tuple[bool, bool]:
    """Move `old`'s number onto `new` in `store`, in place. Returns
    `(moved, changed)`: `moved` is whether the number's OWNER actually changed
    hands; `changed` is whether the store was written at all (stamping a
    no-op spent counts, even though nothing moved).

    The number only MOVES onto a key that has none. Two pending occurrences of
    one recurring message can chain into the same session, or a `new:<file>`
    draft's send can land in a session numbered some other way first (a
    scheduled fire, a resumed session) — either way `new` already has a
    number, and `old`'s is simply SPENT: deleting it would drop the project's
    high-water mark and hand the same number out again, which is the one thing
    allocate-once forbids.

    SPENT IS STAMPED, not left verbatim (bugbot / live repro, 2026-09-15): a
    caller that reads `task_ids()` to find drafts still owed a settle pass
    (`routers/tasks.py::_settle_new_chats`) cannot tell "still live" from
    "already spent" off a bare `{project, n}` record, and re-finding the same
    already-spent key on every listing is what turned one settle into an
    unbounded notify loop. Idempotent: a key already stamped is left alone, so
    the store is written at most once per key that ever lands here — same
    posture as `forget_session`'s reservation stamp.
    """
    rec = _record(store, old)
    if rec is None:
        return False, False
    if _record(store, new) is not None:
        if rec.get("spent"):
            return False, False
        store[old] = {"project": rec["project"], "n": rec["n"],
                      "spent": True, "moved_to": new}
        return False, True
    store.pop(old, None)
    store[new] = rec
    return True, True


def ensure_ids(items, rekeys=(), reproject=False) -> dict[str, str]:
    """Numbers for `items`, allocating any that are missing.

    `items` is an iterable of `(key, project, order)`: the task key (a session
    id, or `pending:<entry-id>`), the project folder it belongs to, and a sort
    key — the session's first timestamp — that decides the order new numbers are
    handed out in. Returns `{key: "TASK-nnn"}` for every item.

    `rekeys` is an iterable of `(old, new)` applied first, in the same lock, so
    a session that has just minted its id keeps the number its pending row was
    already showing rather than being renumbered by the allocation below it.

    `reproject` is the DRAFT rule (see the module docstring): with it on, an
    item whose stored record names a different project than the one passed has
    that record spent and a new number allocated in the project it now names.
    Only the draft listing passes it — `routers/tasks.py::_draft_numbers` — and
    a `pending:` key is skipped even there, because a booked task's number is
    one the user has already been shown as final. Off by default, so every other
    caller keeps the plain allocate-once behaviour.

    Idempotent: an item that already has a number in the project it is passed
    under is left exactly as it is, so calling this on every listing costs one
    read and no write once the store has caught up.
    """
    items = [
        (str(key), str(project or ""), order)
        for key, project, order in items
        if key
    ]
    rekeys = [(str(a), str(b)) for a, b in rekeys if a and b and a != b]

    def mutate(store: dict):
        changed = False
        for old, new in rekeys:
            _moved, this_changed = _apply_rekey(store, old, new)
            changed = changed or this_changed

        # A draft's icon WORD and pick travel to the number it is re-minted
        # under (2026-11-16: any task can be given an icon, a draft too): a
        # new number is the store's bookkeeping, not the user taking back
        # what they picked or removed.
        carried: dict[str, dict] = {}
        if reproject:
            for key, project, _order in items:
                # Never a booked row: `pending:<entry-id>` is a scheduled task
                # whose number the user has been watching, and moving THAT is
                # the renumber schedule.py's `replaces` rekey exists to prevent.
                if key.startswith(PENDING_PREFIX):
                    continue
                # A draft whose target has been CLEARED names no project, and
                # "somewhere else" is not somewhere: it keeps the number it has
                # until it points at a folder again, which costs nothing and
                # saves a number every time a half-typed path resolves to a
                # different parent on its way to the real one.
                if not project:
                    continue
                rec = _record(store, key)
                if rec is None or _counter(rec["project"]) == _counter(project):
                    continue
                icon = {f: rec[f] for f in ("icon_slot", "icon") if f in rec}
                if icon:
                    carried[key] = icon
                _spend(store, rec)
                store.pop(key, None)
                changed = True

        missing = [it for it in items if _record(store, it[0]) is None]
        # The counters are read only when there is a number to hand out: the
        # listing calls this on every build with nothing missing, and the walk
        # is one `_record` per number ever allocated.
        high = _next_numbers(store) if missing else {}
        # Sorted by first-timestamp so a backfill numbers a project's history in
        # the order it happened; the key breaks ties so two sessions that start
        # in the same millisecond still number deterministically.
        missing.sort(key=lambda it: (it[2] if it[2] is not None else 0.0, it[0]))
        for key, project, _order in missing:
            counter = _counter(project)
            n = high.get(counter, 0) + 1
            high[counter] = n
            store[key] = {"project": project, "n": n, **carried.get(key, {})}
            changed = True

        out = {}
        for key in [it[0] for it in items] + [new for _old, new in rekeys]:
            rec = _record(store, key)
            if rec is not None:
                out[key] = format_task_id(rec["n"])
        return out, changed

    return _update(TASK_IDS_FILE, mutate)


# ----------------------------------------------------------------- task icons
#
# A task can wear one of ICON_COUNT glyphs (frontend/public/task-icons.svg;
# the slot order is frontend/src/shell/task-icons.ts), shown in place of the
# status ring (task icons; an experiment until 2026-11-23, always on since).
#
# THE ICON AND THE STAR ARE TWO THINGS (owner, 2026-11-16). Until then only
# a starred task wore one (2026-11-11: "we will show these icons only for
# special tasks — when we click fav, and when it is unfav we remove the
# icon"); now any task can be given one through the picker, and a favourite
# can have its icon removed and wear the ring. The record keeps the user's
# own WORD next to the picked slot:
#
#     icon_slot: N      the face picked (absent: the number's own, below)
#     icon: "on"        picked by hand — worn starred or not
#     icon: "off"       removed by hand — the ring, starred or not
#     (no `icon`)       FOLLOW THE STAR: worn while starred, the ring
#                       otherwise — today's rule, so a task nobody touched
#                       since 2026-11-11 keeps its face (no migration)
#
# pick -> `icon_slot = N, icon = "on"`; Remove -> `icon = "off"`, the slot
# dropped; a STAR drops an "off" (`clear_icon_off`: starring gives the icon
# back); an UNSTAR KEEPS THE FACE (owner, 2026-11-25: "we will not remove
# icon when we unfav" — the picker's Remove is the way to drop one now):
# `keep_icon` stamps "on" on a record with no word, so the face the star
# gave stays; an "off" stays the ring.
# Which tasks wear a face is `worn_icons`; a legacy record with a slot and
# no word stays a ring unstarred and shows that slot starred, as it did.
#
# THE SLOT IS ARITHMETIC ON THE TASK NUMBER, not a hash of the id and not a
# probe over the project's live tasks: `slot = (n * STRIDE + seed) mod COUNT`,
# where `n` is the project's own counter (`_next_numbers`: max seen plus one,
# never recycled) and `seed` is a hash of the project path. STRIDE is coprime
# with COUNT, so n -> slot is a bijection: the first COUNT tasks of a project
# wear COUNT different faces, the next one wraps and repeats — and because a
# deleted task's number is never handed out again, deleting a task moves
# nobody else's icon (owner, 2026-11-10). The seed makes two projects start
# at different places in the set so their TASK-001s differ.
#
# One exception, persisted: a PICK (`set_icon` — owner, 2026-11-11: "instead
# of giving a random one, we let user pick") stamps `icon_slot` on the
# task's record in task_ids.json, and that override wins until the picker's
# Remove drops it (a star after that gives the number's own face).

ICON_COUNT = 299
_ICON_STRIDE = 173  # coprime with 299 (= 13 * 23)
# The user's word on a task's icon (`icon` on its number record, above).
ICON_ON = "on"
ICON_OFF = "off"


def _fnv1a(text: str) -> int:
    h = 2166136261
    for b in text.encode("utf-8"):
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h


def icon_seed(project: str) -> int:
    """Where a project's sequence starts in the set: a hash of its counter
    name (`_counter`, the canonical path)."""
    return _fnv1a(_counter(project)) % ICON_COUNT


def icon_slot_for(n: int, project: str, override: int | None = None) -> int:
    """The slot task number `n` of `project` wears — the override when a
    pick stamped one, the arithmetic slot otherwise."""
    if (isinstance(override, int) and not isinstance(override, bool)
            and 0 <= override < ICON_COUNT):
        return override
    return (n * _ICON_STRIDE + icon_seed(project)) % ICON_COUNT


def icon_slot(number: str, project: str, override: int | None = None) -> int | None:
    """`icon_slot_for` from a formatted id ("TASK-003"); None for "" (a task
    the store could not number yet)."""
    m = re.search(r"(\d+)$", number or "")
    if not m:
        return None
    return icon_slot_for(int(m.group(1)), project, override)


def icon_slots() -> dict[str, int]:
    """`{key: slot}` for every numbered task, worn or not — the face each
    one HAS (`worn_icons` narrows it to the faces shown). THE RECORD DECIDES, not
    the row: the slot is computed from the number and the project the number
    was allocated in (plus a pick's override), so a task whose project the
    listing spells differently on a later pass — a `pending:` row rekeyed
    onto its session, a page-origin task whose cwd is read from the
    transcript next time — keeps the face it was first drawn with. Spent
    records (an old key after a rekey) are left out."""
    out: dict[str, int] = {}
    for key, rec in task_ids().items():
        if rec.get("spent"):
            continue
        out[key] = icon_slot_for(rec["n"], rec["project"], rec.get("icon_slot"))
    return out


def worn_icons(starred) -> dict[str, tuple[int, bool]]:
    """`{key: (slot, picked)}` for every task that WEARS a face now — the
    one rule (module note above, 2026-11-16): picked by hand (`icon: "on"`),
    or starred and not removed by hand (`icon` absent, or anything but
    "off"). `starred` is a container of the starred keys (`in` is all that is
    asked of it). `picked` is whether the user's own word holds it there —
    the shell shows a picked face even with the favourites switch off, a
    starred one only with it on (ScheduleTaskViews `StatusIcon`). Read once
    per listing; computed off the number record like `icon_slots`."""
    out: dict[str, tuple[int, bool]] = {}
    for key, rec in task_ids().items():
        if rec.get("spent"):
            continue
        word = rec.get("icon")
        if word == ICON_ON or (word != ICON_OFF and key in starred):
            out[key] = (icon_slot_for(rec["n"], rec["project"], rec.get("icon_slot")),
                        word == ICON_ON)
    return out


def icon_overrides() -> dict[str, int]:
    """`{key: slot}` for every task whose icon was picked (tests, and the
    one question "was this one picked?")."""
    out: dict[str, int] = {}
    for key, rec in task_ids().items():
        slot = rec.get("icon_slot")
        if isinstance(slot, int):
            out[key] = slot
    return out


def set_icon(key: str, slot: int | None) -> dict | None:
    """The picker's two answers on one task (2026-11-16): a PICK (`slot`)
    gives it that face, starred or not (`icon_slot = slot, icon = "on"`);
    REMOVE (`slot=None`) takes the face away, starred or not — the ring
    again (`icon = "off"`, the slot dropped). Persisted on the task's number
    record, so it survives listings, restarts and a rekey.

    Answers what the task wears now, `{"icon_slot": int | None, "picked":
    bool}` — None after a Remove — or None when the task has no number yet
    (nothing to stamp it on). A slot out of range is the caller's to refuse
    (routers/tasks.py `api_task_icon`) — here it would read back as no
    override (`_record`)."""
    def mutate(store: dict):
        rec = _record(store, key)
        raw = store.get(key)
        if rec is None or rec.get("spent") or not isinstance(raw, dict):
            return None, False
        before = (raw.get("icon_slot"), raw.get("icon"))
        if slot is None:
            raw.pop("icon_slot", None)
            raw["icon"] = ICON_OFF
            worn = None
        else:
            raw["icon_slot"] = slot
            raw["icon"] = ICON_ON
            worn = icon_slot_for(rec["n"], rec["project"], slot)
        return ({"icon_slot": worn, "picked": slot is not None},
                (raw.get("icon_slot"), raw.get("icon")) != before)

    return _update(TASK_IDS_FILE, mutate)


def clear_icon_off(key: str) -> bool:
    """A STAR GIVES THE ICON BACK (owner, 2026-11-16): drop a Remove's "off"
    so the task follows the star again — the number's own face, or the one
    picked before. Called by the star route when a task BECOMES starred
    (routers/tasks.py `api_task_favourite`). A pick ("on") and an untouched
    record are left as they are. True when the record changed."""
    def mutate(store: dict):
        raw = store.get(key)
        if not isinstance(raw, dict) or raw.get("icon") != ICON_OFF:
            return False, False
        raw.pop("icon", None)
        return True, True

    return bool(_update(TASK_IDS_FILE, mutate))


def keep_icon(key: str) -> bool:
    """AN UNSTAR KEEPS THE FACE (owner, 2026-11-25): stamp "on" on a record
    with no word, so the face it wore starred — the number's own, or a legacy
    slot — stays once the star goes. Called by the star route when a task
    STOPS being starred (routers/tasks.py `api_task_favourite`). A pick ("on")
    and a Remove ("off") are left as they are. True when the record changed."""
    def mutate(store: dict):
        raw = store.get(key)
        if (not isinstance(raw, dict) or raw.get("spent")
                or raw.get("icon") in (ICON_ON, ICON_OFF)):
            return False, False
        raw["icon"] = ICON_ON
        return True, True

    return bool(_update(TASK_IDS_FILE, mutate))


def stored_number(store: dict, key: str) -> str:
    """The number `key` already holds in a `task_ids()` snapshot, or "" — a
    READ, never an allocation. For the caller that must not mint (a task whose
    project is only guessed, `routers/tasks.py::_numbers`) but must still show
    the number a task was given before."""
    rec = _record(store, str(key or ""))
    return format_task_id(rec["n"]) if rec is not None else ""


def rekey(old: str, new: str) -> str:
    """Move a task's number from `old` to `new` — the pending row's key to the
    session id its first run minted (§5). Returns the number `new` ends up with,
    or "" if there was nothing to move and nothing already there.

    Never renumbers: if `new` already holds a number (the second occurrence of a
    recurring message chaining into a session that already ran one), that number
    stands and `old`'s is dropped."""
    return ensure_ids([], rekeys=[(old, new)]).get(new, "")


def rekey_moved(old: str, new: str) -> bool:
    """Like `rekey`, but answers the one thing its callers have never needed:
    did the number actually change hands, or was `new` already numbered (in
    which case nothing about the listing changed and `old` was only stamped
    spent)?

    `_settle_new_chats` needs this to stay idempotent — a settle pass that
    calls `notify()` every time it re-finds an already-settled key turns one
    move into an unbounded loop (bugbot / live repro, 2026-09-15).
    `schedule.spend_chat_draft` needs it for the mirror-image reason: the key it
    is handed usually has no number at all (a session-less composer autosaves
    nothing, so there is no `new:<file>` record to be numbered), and announcing
    a move that did not happen would put a `gone` on every ordinary new-chat
    send. The remaining rekey call sites fire and forget."""
    old, new = str(old or ""), str(new or "")
    if not old or not new or old == new:
        return False
    result = {"moved": False}

    def mutate(store: dict):
        moved, changed = _apply_rekey(store, old, new)
        result["moved"] = moved
        return None, changed

    _update(TASK_IDS_FILE, mutate)
    return result["moved"]


def task_number(key: str) -> str:
    """The stored number for one key, or "" if it has none yet."""
    rec = _record(load_state(TASK_IDS_FILE), key)
    return format_task_id(rec["n"]) if rec else ""


# ----------------------------------------------------------------- the unread


# The reserved key that says this store has been through its one-time
# initialisation. Never a task key — a task key is a session id or
# `pending:<entry-id>`, and neither can look like this.
INIT_KEY = "__initialized_at__"

# The sidebar's "seen it finished" map (module docstring, `__seen_done__`).
# Reserved the same way INIT_KEY is: a top-level dunder that no task key can be,
# so nothing that reads a task's record ever trips over it.
SEEN_KEY = "__seen_done__"


def read_state() -> dict:
    return load_state(READ_FILE)


def initialized(state: dict) -> bool:
    return isinstance(state.get(INIT_KEY), (int, float)) and \
        not isinstance(state.get(INIT_KEY), bool)


def initialize(counts, now: float | None = None) -> bool:
    """The day-one baseline: everything that already exists is read. Returns
    whether this call was the one that did it.

    Without this, unread means "exists" rather than "arrived since I started
    using this" — a fresh store lit up 174 of 192 rows on a real machine, which
    is a badge that means nothing because it is on everything.

    `counts` is `(task key, message count)` for everything the listing could
    see, and each key's floor is set to its count: the mechanism is the same
    compaction floor the explicit set already uses, only stamped once at the
    start instead of accumulated. A task discovered LATER gets no floor, so its
    first message is properly unread — which is the whole point, and the reason
    this is a per-task floor rather than a global clock.

    **Once, and only once.** The guard is read inside the lock, so a second run
    (or a second window racing the first) cannot move the baseline forward and
    silently mark unread things read.
    """
    counts = [(str(key), int(count)) for key, count in counts if key]

    def mutate(state: dict):
        if initialized(state):
            return False, False
        stamp = time.time() if now is None else float(now)
        state[INIT_KEY] = stamp
        for key, count in counts:
            if count <= 0:
                continue
            floor, ids = _read_record(state, key)
            state[key] = {"last_read_at": stamp,
                          "read_ids": sorted(
                              (i for i in ids if message_number(i) > count),
                              key=message_number),
                          "read_floor": max(floor, count)}
        return True, True

    return _update(READ_FILE, mutate)


def _read_record(state: dict, key: str) -> tuple[int, set[str]]:
    """(floor, explicit ids) for one task. Anything unreadable reads as "nothing
    read", which is the safe direction: a lost mark shows a notification twice,
    a spurious one hides it forever."""
    rec = state.get(key)
    if not isinstance(rec, dict):
        return 0, set()
    try:
        floor = int(rec.get("read_floor") or 0)
    except (TypeError, ValueError):
        floor = 0
    ids = rec.get("read_ids")
    if not isinstance(ids, list):
        ids = []
    return max(0, floor), {i for i in ids if isinstance(i, str)}


def is_read(state: dict, key: str, message_id: str) -> bool:
    floor, ids = _read_record(state, key)
    return message_id in ids or 0 < message_number(message_id) <= floor


def read_count(state: dict, key: str, total: int) -> int:
    """How many of a thread's first `total` messages are marked read. Counted
    rather than subtracted so a stale id past the end of the thread (a message
    that was read and then the transcript replaced) cannot drive an unread count
    negative."""
    floor, ids = _read_record(state, key)
    # Each id above the floor counts once. NOT `counted < n`: that compared an id
    # with the running tally, so whether an id counted depended on the set's
    # iteration order (it changes with the hash seed), and the row kept "unread"
    # messages the thread itself showed as read — a badge nothing could clear.
    return min(floor, total) + sum(
        1 for n in {message_number(mid) for mid in ids} if floor < n <= total)


def mark_read(key: str, message_id: str, now: float | None = None) -> dict:
    """Mark one message read; return the task's stored record.

    Only that message. The whole reason the record carries a set rather than a
    high-water mark is that reading MSG-003 says nothing about MSG-002 — see the
    module docstring."""
    return mark_read_many(key, [message_id], now=now)


def mark_read_many(key: str, ids_to_mark, now: float | None = None) -> dict:
    """Mark SEVERAL messages read in ONE write; return the task's stored record.

    This is what "mark the whole task read" is made of. The row's own button
    would otherwise be N of these calls — 89 locks, 89 read-modify-writes and 89
    recounts on the one real thread that has 89 messages — so the batch is the
    call and the single-message mark above is the batch of one. There is no
    second mechanism: `mark_read` IS this function, so the two can never drift
    apart in how they compact or what they promise.

    **The invariant is unchanged: only the ids GIVEN are marked.** Nothing newer
    is swept in, which is the one thing this store exists to guarantee (see the
    module docstring) — a whole-task mark is broad because its CALLER passed
    every message, not because the mark itself reaches forward.

    The compaction is where the watermark comes from, and it is the same
    compaction one message has always gone through: a contiguous run up from the
    bottom folds into `read_floor`. So the ordinary whole-task mark — every
    message in the thread has happened — lands as one integer and an empty id
    list, which is exactly "everything in this task is read"; and a thread with
    something still PENDING in the middle of it (the message is not read, so its
    id is not passed) keeps the exact set on the far side of the gap. One code
    path, both truths.
    """
    key = str(key)
    # A number of 0 is "not a message id at all" (message_number's contract), and
    # a store is not the place to record a client's typo as a read message.
    marks = {format_message_id(n) for n in
             (message_number(mid) for mid in ids_to_mark) if n > 0}
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        floor, ids = _read_record(state, key)
        ids |= marks
        # Compaction: a contiguous run from the bottom collapses into the floor,
        # so a thread read end to end costs one integer instead of every id.
        while format_message_id(floor + 1) in ids:
            floor += 1
        ids = {i for i in ids if message_number(i) > floor}
        rec = {"last_read_at": stamp,
               "read_ids": sorted(ids, key=message_number),
               "read_floor": floor}
        state[key] = rec
        return rec, True

    return _update(READ_FILE, mutate)


def mark_unread(key: str, message_id: str, now: float | None = None,
                unhappened=()) -> dict:
    """Take ONE message's read mark back; return the task's stored record.

    The rail's "Mark as unread" (owner, 2026-12-11: the right-click menu had
    "no option to … mark unread"): the newest message reads unread again, and
    nothing else moves. The watermark is the only thing to undo with care —
    a floor at or past the message drops below it, and every message the
    floor covered above it is kept read as an explicit id, so taking one mark
    back never un-reads its neighbours. `unhappened`: ids above the message
    that have not happened yet (pending, cancelled…) — they are not kept read,
    because the listing's count already leaves them out (`_unread_count`'s
    `waiting`), and keeping them would subtract them twice."""
    key = str(key)
    n = message_number(message_id)
    if n <= 0:
        return {}
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        floor, ids = _read_record(state, key)
        if floor >= n:
            ids |= ({format_message_id(i) for i in range(n + 1, floor + 1)}
                    - set(unhappened))
            floor = n - 1
        ids.discard(format_message_id(n))
        ids = {i for i in ids if message_number(i) > floor}
        rec = {"last_read_at": stamp,
               "read_ids": sorted(ids, key=message_number),
               "read_floor": floor}
        state[key] = rec
        return rec, True

    return _update(READ_FILE, mutate)


def _clean_seen(raw) -> dict[str, float]:
    """The shape `seen_done` promises: non-empty string keys, finite non-bool
    numbers. Anything else in the stored map is dropped rather than raised —
    the same "unreadable reads as nothing" posture as `_read_record`, and the
    same filter the client's own `parseTasksSeen` applied to localStorage."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, float] = {}
    for key, at in raw.items():
        if (isinstance(key, str) and key and isinstance(at, (int, float))
                and not isinstance(at, bool) and math.isfinite(at)):
            out[key] = at
    return out


def seen_done() -> dict[str, float]:
    """The sidebar's `{task key: last_active when seen finished}` map, or {}.

    Server-side since D1386 — the localStorage key it replaced
    (`fused-render:tasks-seen`) was wiped every time the desktop app's port walk
    landed on a new origin. See the module docstring's `__seen_done__`
    paragraph for why it is a top-level key and a whole-map replace."""
    return _clean_seen(read_state().get(SEEN_KEY))


def set_seen_done(seen: dict) -> dict[str, float]:
    """Replace the whole `__seen_done__` map; return what was stored.

    Whole-map, not merge: the client computes the next map (it prunes keys the
    listing no longer carries), so merging would bring back exactly the keys it
    meant to drop. Under the store's `_update` lock like every other read.json
    write, so a concurrent `mark_read` on a task record is never clobbered by a
    stale snapshot — the two writers touch different keys of one file, and the
    lock is what keeps both. The caller validates (the route answers 400 on a
    bad shape); `_clean_seen` here is a belt, not the gate."""
    return replace_seen_done(seen)[0]


def replace_seen_done(seen: dict) -> tuple[dict[str, float], bool]:
    """`set_seen_done`, plus whether the stored map actually CHANGED — decided
    inside the store's lock, so two windows writing at once cannot both read
    the same "before" and leave a real change unannounced (the route rings
    `tasks_watch.notify()` on it)."""
    clean = _clean_seen(seen)

    def mutate(state: dict):
        if state.get(SEEN_KEY) == clean:
            return (dict(clean), False), False
        state[SEEN_KEY] = clean
        return (dict(clean), True), True

    return _update(READ_FILE, mutate)


# ------------------------------------------------------------ deleted.json
#
#     {"<session-id-or-pending-key>": {"at": 1755300000.0}}
#
# TOMBSTONES, not erasure. Deleting a task removes the ROW — the third fact
# about a task that cannot live in a transcript (after its number and its read
# marks), and it lives here for the same reasons: keyed by session, global,
# never branch-nested. The transcript itself is Claude Code's and is not
# touched (D306: this app does not destroy transcripts); what is stored is the
# user's decision that the row stops being shown, with the WHEN, because the
# when is what makes revival decidable: activity NEWER than the tombstone —
# a fresh message in the conversation, a run scheduled into it afterwards —
# brings the row back rather than running invisibly behind a hidden task,
# which is the same promise the archive cascade makes (`_revived` next door).
# The router owns that comparison (`_deleted` in routers/tasks.py); this
# module only keeps the record, exactly as it does for numbers and reads.
#
# A tombstone whose task never revives is a few bytes forever, and that is the
# correct price — the same "gaps over renumbering" trade task_ids.json makes.

DELETED_FILE = "deleted.json"


def deleted_state() -> dict:
    """The tombstone store, as saved. Missing/corrupt reads as {} — nothing
    deleted — like every other store here: degrading means rows come BACK,
    never that they vanish."""
    return load_state(DELETED_FILE)


def deleted_at(state: dict, key: str) -> float:
    """When this key was deleted, or 0.0 — which every real timestamp beats,
    so an unreadable record can never hide a task."""
    rec = state.get(str(key))
    if not isinstance(rec, dict):
        return 0.0
    try:
        at = float(rec.get("at"))
    except (TypeError, ValueError):
        return 0.0
    return at if at > 0 else 0.0


def mark_deleted(key: str, now: float | None = None) -> None:
    """Tombstone one task key. Idempotent by intent: deleting twice re-stamps
    the WHEN, which is what the second gesture means — hide it as of now,
    including from any activity that revived it in between."""
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        state[str(key)] = {"at": stamp}
        return None, True

    _update(DELETED_FILE, mutate)


# ----------------------------------------------------------- breakouts.json
#
#     {"<session-id>": {"at": 1755300000.0}}
#
# A BREAKOUT is a research-only side chat opened from selected chat messages
# (agent.py `_start(breakout=...)`). It is a real Claude session with a real transcript,
# and that transcript stays, but it is not a task: the Tasks scan drops these
# sessions (`_breakout` in routers/tasks.py). Marked by the router from the
# start's answer, keyed by session like `deleted.json` and for the same
# reasons, and with no revival rule: a breakout that is marked stays one.

BREAKOUTS_FILE = "breakouts.json"


def breakout_state() -> dict:
    """The breakout store, as saved. Missing/corrupt reads as {} — nothing is
    a breakout — so degrading shows an extra row and never hides a task."""
    return load_state(BREAKOUTS_FILE)


def is_breakout(key: str) -> bool:
    return bool(key) and isinstance(breakout_state().get(str(key)), dict)


def mark_breakout(key: str, now: float | None = None) -> None:
    """Record one session as a breakout. Idempotent; an empty key is ignored."""
    if not key:
        return
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        if isinstance(state.get(str(key)), dict):
            return None, False
        state[str(key)] = {"at": stamp}
        return None, True

    _update(BREAKOUTS_FILE, mutate)


# ------------------------------------------------------------ archived.json
#
#     {"<task-key>": {"at": 1755300000.0}}
#
# THE ARCHIVE FILING FOR A TASK THAT HAS NO SESSION. Archiving normally writes
# `status: archived` onto the session's triage record (claude_sessions
# `write_triage`), and a task keyed by a session id always has somewhere for
# that to land. A task keyed `pending:<entry-id>` does not: it exists because
# a scheduled message made it and the run never reported a session — the one
# shape that stays on the board for ever is a send whose spawn FAILED (a
# Copilot or Codex integration error, a refused model, a disabled agent), an
# `error` entry with no conversation behind it. Delete already works on those
# rows because the tombstone is keyed by TASK KEY (`deleted.json` above);
# archive did not, because it was keyed by session only, so the row answered
# `filed: False` and came straight back red on the next poll.
#
# Same shape as the tombstone and read the same way: `archived_at` carries
# the WHEN so the router's `_revived` can drop a filing the task has outgrown
# (a re-send that actually runs postdates the stamp and the row comes back).
# A filing for a key the task has since left — the watcher stamped a session
# onto the entry and the row re-keyed — is a few bytes nobody reads, the same
# price the tombstone pays. `clear_archived` is the Unarchive gesture's half.

ARCHIVED_FILE = "archived.json"


def archived_state() -> dict:
    """The key-keyed archive filings, as saved. Missing/corrupt reads as {} —
    nothing filed — so a bad file costs a filing, never a row."""
    return load_state(ARCHIVED_FILE)


def archived_at(state: dict, key: str) -> float:
    """When this key was filed, or 0.0 — which every real timestamp beats, so
    an unreadable record can never hide a task."""
    rec = state.get(str(key))
    if not isinstance(rec, dict):
        return 0.0
    try:
        at = float(rec.get("at"))
    except (TypeError, ValueError):
        return 0.0
    return at if at > 0 else 0.0


def mark_archived(key: str, now: float | None = None) -> None:
    """File one task key away. Idempotent by intent: archiving twice re-stamps
    the WHEN, which is what the second gesture means."""
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        state[str(key)] = {"at": stamp}
        return None, True

    _update(ARCHIVED_FILE, mutate)


def clear_archived(key: str) -> bool:
    """Take the key-keyed filing back. True when there was one to drop."""
    def mutate(state: dict):
        had = str(key) in state
        if had:
            del state[str(key)]
        return had, had

    return bool(_update(ARCHIVED_FILE, mutate))


# ---------------------------------------------------------- favourites.json
#
#     {"<task key>": {"at": 1755300000.0, "open": false}}
#
# THE STAR ON THE RAIL'S PREVIEW CARD. Global (one list for the whole machine,
# not per canvas) and server-side, keyed by task key exactly as `archived.json`
# is, and for the same reason: it is a fact about a task that no transcript can
# carry. `open` is whether the favourite sits expanded in the rail, and AT MOST
# ONE does — `set_favourite` closes every other record when one opens, under the
# same lock, so two windows cannot leave two expanded cards behind. A plain star
# (no `open` asked) opens its card — a star you just pressed is a card you want
# to see — and so closes whichever was open (Akshil, 2026-11-04: the "open only
# onto an empty rail" rule of the same day was reverted).
#
# ONLY A STARTED CHAT can be starred (the route refuses a key with no
# session): a `pending:` key rekeys on dispatch (`_apply_rekey`) and a record
# under it would be orphaned, like a key-keyed archive filing. Erase and
# delete drop the record with the row.

FAVOURITES_FILE = "favourites.json"


def favourites_state() -> dict:
    """The favourites, as saved. Missing/corrupt reads as {} — nothing starred —
    so a bad file costs a star, never a row (and the next write moves the bad
    file aside rather than over it: `_update`)."""
    return load_state(FAVOURITES_FILE)


def favourite_of(state: dict, key: str) -> tuple[bool, bool]:
    """`(starred, open)` for this key. A record that is not a dict reads as not
    starred; a starred record with an unreadable `open` reads as closed — a
    bad record can neither hide a task nor hold a card open."""
    rec = state.get(str(key))
    if not isinstance(rec, dict):
        return False, False
    return True, rec.get("open") is True


def favourite_at(state: dict, key: str) -> float | None:
    """When this key was starred (the record's `at`, kept across re-stars
    and open/close writes), or None for a key that is not starred or whose
    record has no readable stamp. The rail's favourites sort by it, newest
    star first (Akshil, 2026-11-05)."""
    rec = state.get(str(key))
    if not isinstance(rec, dict):
        return None
    try:
        at = float(rec.get("at"))
    except (TypeError, ValueError):
        return None
    # NaN / inf would pass `float()` and break the JSON the pulse answers
    # with (CodeRabbit): unreadable, like a missing stamp.
    return at if math.isfinite(at) else None


def set_favourite(key: str, on: bool | None, open: bool | None = None,
                  now: float | None = None,
                  force_closed: bool | Callable[[], bool] = False) -> dict:
    """Star or unstar one task key.

    `on=True` creates the record (an existing one keeps its original `at`) and
    sets `open`. Given explicitly, `open=True` opens this card and closes every
    other; `open=False` records it closed. NOT given, the star opens its card
    (and closes every other): a star you just pressed is a card you want to
    see (Akshil, 2026-11-04 — the "open only onto an empty rail" rule tried
    the same day is reverted).

    `on=False` deletes the record. `on=None` touches ONLY `open`, and only on a
    key that is starred — the card's × and its swaps say "closed" without ever
    re-starring a task another window just unstarred.

    `force_closed` records `open` False whatever was asked: an archived task
    keeps or gets its star, never an open card (`archive_task`). The route
    passes a CALLABLE (is the task archived?), asked inside `mutate` — under
    the favourites lock — so an archive filed after the route's own checks
    still lands closed: either it filed before this check, or its own close
    (`archive_task`, same lock) comes after this write.

    Answers `{"starred", "open", "changed"}`; `changed` lists every key whose
    record flipped, so the caller can wake the watcher for each."""
    key = str(key)
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        changed: list[str] = []
        if on is False:
            if key in state:
                del state[key]
                changed.append(key)
            return ({"starred": False, "open": False, "changed": changed},
                    bool(changed))
        before = state.get(key)
        if on is None and not isinstance(before, dict):
            return ({"starred": False, "open": False, "changed": changed}, False)
        if force_closed() if callable(force_closed) else force_closed:
            want_open = False
        else:
            # `on=True` with `open` not given opens (`on=None` always carries
            # `open`).
            want_open = True if open is None else bool(open)
        at = stamp
        if isinstance(before, dict):
            try:
                at = float(before.get("at"))
            except (TypeError, ValueError):
                at = stamp
        record = {"at": at, "open": want_open}
        if before != record:
            state[key] = record
            changed.append(key)
        if want_open:
            for other, rec in state.items():
                if other != key and isinstance(rec, dict) and rec.get("open") is True:
                    state[other] = {**rec, "open": False}
                    changed.append(other)
        return ({"starred": True, "open": want_open, "changed": changed},
                bool(changed))

    return _update(FAVOURITES_FILE, mutate)


# -------------------------------------------------- session_settings.json
#
#     {"<session-id>": {"model": "haiku", "effort": "low", "at": 1755300000.0}}
#
# WHICH CLAUDE A CONVERSATION RUNS WITH, and how hard it thinks — the fourth
# fact about a task that cannot live in a transcript, after its number, its read
# marks and its tombstone, and it lives here for the same reasons: keyed by
# session, global, never branch-nested.
#
# WHY OURS AND NOT THE TRANSCRIPT'S. The composer used to DETECT both by reading
# Claude Code's transcripts: the model off `message.model`, which every
# assistant row carries, and the effort off a top-level `effort` key, which
# Claude Code writes only sometimes. A field the writer does not reliably write
# is a field that reads as missing, and a missing field used to be filled in
# from the newest OTHER chat in the same folder — so a task set up with
# haiku/low opened on some neighbour's max (Akshil, 2026-09-18: "made a task
# with haiku/low; peek first showed fable/max"). Detection also cannot answer
# at all in the seconds between "this conversation has an id" and "this
# conversation has a transcript", which is exactly when a new task's peek is
# first read.
#
# So the app records what it launched a run with, and what the reader picked,
# at the moment it knows — `agent._start` and `_send` for every spawn and every
# send, `POST /api/tasks/settings` for every pill pick — and every surface reads
# THAT. Transcript scanning stays as the legacy fallback for conversations that
# predate this store.
#
# PER FIELD, and a missing one stays missing. `record` writes only what it was
# given, so a pick that names the effort cannot wipe a model recorded at spawn.
# Nothing here ever answers about a DIFFERENT session: a field this store has
# no value for reads as "", the caller's own constant default speaks, and the
# reader is never told about a conversation they did not ask about.
#
# A record for a session whose transcript is later erased goes with it
# (`forget_session`) — there is no conversation left for it to be about.

SETTINGS_FILE = "session_settings.json"


def settings_state() -> dict:
    """The per-session model/effort store, as saved. Missing/corrupt reads as
    {} — no record anywhere, so every chat falls back to detection, which is
    precisely how the app behaved before this file existed."""
    return load_state(SETTINGS_FILE)


def session_settings(state: dict, session_id: str) -> tuple[str, str]:
    """`(model, effort)` recorded for one session, "" for each field this store
    has no answer for.

    Strings only, and no vocabulary check here: the store keeps what the app
    launched with, and the two readers that turn it into a selected pill
    (`agent._defaults`, the composer's own `pick`) each validate against the
    list THEY offer. A value this module rejected would be a value the CLI
    really ran with that the app then denies knowing."""
    rec = state.get(str(session_id or ""))
    if not isinstance(rec, dict):
        return "", ""
    return (str(rec.get("model") or ""), str(rec.get("effort") or ""))


def session_permission(state: dict, session_id: str) -> str:
    """The Approvals mode recorded for one session (plan | prompt | acceptEdits
    | auto), "" when none — the pill's own pick, which outranks the page's seed
    and the global default."""
    rec = state.get(str(session_id or ""))
    value = rec.get("permission") if isinstance(rec, dict) else ""
    value = roots.canonical_permission_mode(value)
    return value if value in ("plan", "prompt", "risky", "acceptEdits", "auto") else ""


def session_backend(state: dict, session_id: str) -> str:
    """The agent backend recorded for one session ("claude" | "copilot"), ""
    when this store has no answer — which is every session that predates the
    field, and which the row then settles from the transcript's root
    (`roots.backend_for_transcript`). A separate getter rather than a third
    tuple member: `session_settings`'s pair is unpacked at every pill site."""
    rec = state.get(str(session_id or ""))
    if not isinstance(rec, dict):
        return ""
    value = str(rec.get("backend") or "")
    return value if value in roots.BACKENDS else ""


def record_settings(session_id: str, model: str = "", effort: str = "",
                    now: float | None = None, backend: str = "",
                    permission: str = "") -> dict:
    """Record what this conversation runs with; return the stored record.

    ONLY THE FIELDS GIVEN. An empty `model` means "I am not saying anything
    about the model", not "the model is nothing" — a pill pick names one field,
    a spawn names both, and neither may erase what the other knew. That is the
    same invariant `mark_read_many` keeps for the ids it was handed.

    Writes nothing for an empty session id: a conversation with no identity has
    nothing to key a record on, and a `""` key would be a record every future
    id-less caller overwrote in turn. The task entry's own setting is what
    speaks for that window (`routers/tasks.py::_run_settings`)."""
    session_id = str(session_id or "").strip()
    model = str(model or "").strip()
    effort = str(effort or "").strip()
    # `backend` is the third field of the record (D2): which agent owns the
    # conversation, chosen at its first turn and never changed — so a known
    # value is written once and a later writer naming nothing leaves it.
    backend = str(backend or "").strip()
    if backend not in roots.BACKENDS:
        backend = ""
    # The Approvals pill's value, one of the four page spellings; junk is
    # dropped rather than stored.
    permission = roots.canonical_permission_mode(str(permission or "").strip())
    if permission not in ("plan", "prompt", "risky", "acceptEdits", "auto"):
        permission = ""
    if not session_id or not (model or effort or backend or permission):
        return {}
    stamp = time.time() if now is None else float(now)

    def mutate(state: dict):
        rec = state.get(session_id)
        rec = dict(rec) if isinstance(rec, dict) else {}
        if model:
            rec["model"] = model
        if effort:
            rec["effort"] = effort
        if backend:
            rec["backend"] = backend
        if permission:
            rec["permission"] = permission
        rec["at"] = stamp
        state[session_id] = rec
        return rec, True

    return _update(SETTINGS_FILE, mutate)


# THE STABLE AI TITLE (prefs `task_summary_titles_enabled`) is one more field
# on the same record, under `ai_title`:
#
#     {"<session-id>": {..., "ai_title": {"text": "…", "at": 1.0, "turns": 4,
#                                         "failed_at": 0.0}}}
#
# `turns` is how many of the reader's prompts the session had when the title
# was written (even when haiku repeated the old one), so the next refresh waits
# for more prompts. `at` is stamped on every success too, and a turn that ENDED
# after `at` is re-titled once it has settled a minute (tasks `_title_candidate`),
# so the title follows the finished work without waiting three prompts.
# `failed_at` is the last failed attempt; it never blanks `text`, because the
# row is already showing that title.


def session_ai_title(state: dict, session_id: str) -> dict | None:
    """The stored AI title — `{"text", "at", "turns", "failed_at"}` — or None
    when there is none (or the record is not that shape). `text` is "" when
    only failures have been recorded."""
    rec = state.get(str(session_id or ""))
    title = rec.get("ai_title") if isinstance(rec, dict) else None
    if not isinstance(title, dict):
        return None
    return {"text": str(title.get("text") or ""),
            "at": float(title.get("at") or 0.0),
            "turns": int(title.get("turns") or 0),
            "failed_at": float(title.get("failed_at") or 0.0)}


def record_ai_title(session_id: str, text: str, turns: int,
                    now: float | None = None,
                    started_at: float | None = None) -> dict:
    """Store a title (or, for an empty `text`, a failed attempt) on the
    session's record. A failure keeps the previous text/at/turns and only sets
    `failed_at`; a success clears it. Nothing for an empty session id.

    `started_at` (when the job began) guards a success against a stale
    overwrite: if the stored title was written after the job started, a newer
    job finished first and this write is dropped. Fewer turns is NOT grounds to
    drop (a scan reset legitimately restarts the count)."""
    session_id = str(session_id or "").strip()
    if not session_id:
        return {}
    stamp = time.time() if now is None else float(now)
    text = str(text or "").strip()

    def mutate(state: dict):
        rec = state.get(session_id)
        rec = dict(rec) if isinstance(rec, dict) else {}
        old = rec.get("ai_title") if isinstance(rec.get("ai_title"), dict) else {}
        if text and started_at is not None and float(old.get("at") or 0.0) > started_at:
            return dict(old), False
        if text:
            title = {"text": text, "at": stamp, "turns": int(turns), "failed_at": 0.0}
        else:
            title = {"text": str(old.get("text") or ""),
                     "at": float(old.get("at") or 0.0),
                     "turns": int(old.get("turns") or 0),
                     "failed_at": stamp}
        rec["ai_title"] = title
        state[session_id] = rec
        return title, True

    return _update(SETTINGS_FILE, mutate)


# EVERY GITHUB PR A SESSION HAS TOUCHED rides on the same record too, under
# `prs`, oldest first:
#
#     {"<session-id>": {..., "prs": [{"repo": "o/r", "number": 12, "url": "…"}]}}
#
# The Tasks listing collects them from the transcript, but its scan starts over
# when the file shrinks (a compaction), so the transcript alone is not durable:
# the row builder merges what it sees into this list and reads the list back.
# Deduped by lowercased `repo#number`, the first spelling kept.


def _pr_key(pr: dict) -> str:
    return f"{pr['repo'].lower()}#{pr['number']}"


def _clean_prs(value) -> list[dict]:
    """The well-formed entries of a stored PR list, with `url` rebuilt from
    repo and number (a stored url is never trusted to be the canonical one)."""
    out, seen = [], set()
    for pr in value if isinstance(value, list) else []:
        if not isinstance(pr, dict):
            continue
        repo, number = pr.get("repo"), pr.get("number")
        if not isinstance(repo, str) or not repo \
                or isinstance(number, bool) or not isinstance(number, int):
            continue
        clean = {"repo": repo, "number": number,
                 "url": f"https://github.com/{repo}/pull/{number}"}
        if _pr_key(clean) not in seen:
            seen.add(_pr_key(clean))
            out.append(clean)
    return out


# Lists written before capture was scoped (version 1, no marker) were greedy
# and are dropped; the transcript scan recomputes them.
_PRS_VERSION = 2


def session_prs(state: dict, session_id: str) -> list[dict]:
    """The stored PRs for one session, oldest first — `[]` when there are none
    (or the record is not that shape)."""
    rec = state.get(str(session_id or ""))
    if not isinstance(rec, dict) or rec.get("prs_v") != _PRS_VERSION:
        return []
    return _clean_prs(rec.get("prs"))


def record_prs(session_id: str, prs: list) -> list[dict]:
    """Merge `prs` into the session's stored list (existing first) and return
    the result. Writes only when that changed anything; nothing for an empty
    session id."""
    session_id = str(session_id or "").strip()
    if not session_id:
        return []
    incoming = _clean_prs(prs)

    def mutate(state: dict):
        rec = state.get(session_id)
        rec = dict(rec) if isinstance(rec, dict) else {}
        have = _clean_prs(rec.get("prs")) \
            if rec.get("prs_v") == _PRS_VERSION else []
        merged = _clean_prs(have + incoming)
        if merged == have and rec.get("prs") == have \
                and rec.get("prs_v") == _PRS_VERSION:
            return merged, False
        rec["prs"] = merged
        rec["prs_v"] = _PRS_VERSION
        state[session_id] = rec
        return merged, True

    return _update(SETTINGS_FILE, mutate)


# THE USER'S OWN TITLE for a task rides on the same record, under `custom_title`
# (set from the Tasks UI's rename gesture). It is stored here and nowhere else:
# Claude Code's transcript is Claude Code's file, and nothing reads a title
# written into it. Empty text deletes the key, which restores the automatic
# title. `forget_session` drops it with the rest of the record.


def session_title(state: dict, session_id: str) -> str:
    """The user's own title for one session, or "" when there is none."""
    rec = state.get(str(session_id or ""))
    title = rec.get("custom_title") if isinstance(rec, dict) else None
    return title.strip() if isinstance(title, str) else ""


def record_title(session_id: str, text: str) -> str:
    """Store the user's title for one session beside whatever its record
    already holds; empty or whitespace-only text clears it. Returns what is
    stored now ("" when cleared, or for an empty session id)."""
    session_id = str(session_id or "").strip()
    text = str(text or "").strip()
    if not session_id:
        return ""

    def mutate(state: dict):
        rec = state.get(session_id)
        rec = dict(rec) if isinstance(rec, dict) else {}
        if text:
            rec["custom_title"] = text
        elif "custom_title" in rec:
            del rec["custom_title"]
        else:
            return text, False  # nothing to clear: no write
        state[session_id] = rec
        return text, True

    return _update(SETTINGS_FILE, mutate)


def forget_session(session_id: str) -> dict:
    """Erase what these stores keep about one session — the erase gesture's
    share of `POST /api/tasks/erase`, where the transcript itself goes too.

    `read.json`'s record GOES: it is per-message read marks for messages that
    no longer exist, and there is no thread left for them to be about.

    `session_settings.json`'s record GOES for the same reason: it says which
    model a conversation runs with (and holds its last turn recap and its PR
    list), and the
    conversation is gone. Left behind,
    it would be the one thing that outlived the erase and re-seeded a new chat
    that happened to be handed the same id.

    `task_ids.json`'s record STAYS, deliberately, and this is the one decision
    in here worth arguing. Allocation is "max n seen for this project, plus
    one" (`_next_numbers`) read straight off this store, so the record IS the
    ledger: removing it would hand TASK-007 to the next task somebody starts,
    and a number the user has quoted in a note or a message must keep meaning
    the same thing forever. So the mapping is left in place as a RESERVATION
    and only stamped `erased` — gaps over renumbering, exactly the trade the
    module docstring makes for deletes. `erased()` is the one reader of the
    stamp — the listing asks it whether a draft still bound to this session may
    go on wearing its number — and it is legible in the file besides, so a human
    reading the store can tell a reserved number from a live one.

    Returns `{"read": bool, "settings": bool, "number": bool}` — whether each
    store changed."""
    def forget_read(state: dict):
        if session_id not in state:
            return False, False
        state.pop(session_id, None)
        return True, True

    def forget_settings(state: dict):
        if session_id not in state:
            return False, False
        state.pop(session_id, None)
        return True, True

    def reserve_number(store: dict):
        rec = store.get(session_id)
        if not isinstance(rec, dict) or rec.get("erased"):
            return False, False
        rec["erased"] = True
        store[session_id] = rec
        return True, True

    return {"read": _update(READ_FILE, forget_read),
            "settings": _update(SETTINGS_FILE, forget_settings),
            "number": _update(TASK_IDS_FILE, reserve_number)}


# ------------------------------------------------------------- transcript head
#
# Only the head, and only the three facts a backfill needs. The full read of a
# transcript belongs to the router (routers/tasks.py) and is cached there; this
# is what makes `backfill()` cheap enough to run at startup on a machine with a
# few thousand sessions.

# path -> (size_at_parse, cwd, first_ts, first_prompt, pane_file, entrypoint,
# settled). The one head cache: the sessions inbox (claude_sessions._summarize)
# reads it too.
_HEAD_CACHE: dict[str, tuple[int, str | None, float | None, str, str,
                             str | None, bool]] = {}

# Held for the instant a cached head is carried over to a new size (`head`)
# or swapped for a re-derived one (`routers/tasks._reindex`), never across a
# parse.
_HEAD_LOCK = threading.Lock()

_HEAD_CHARS = 256 * 1024
_HEAD_LINES = 2000

# (path, size, mtime_ns, at) -> "is there a user message newer than `at`".
# Keyed by the file's identity AND by the question, because the answer changes
# the moment either does; a rewrite that shrinks the file misses the key and is
# re-read, which is the point (see `user_row_after`).
_USER_ROW_CACHE: dict[tuple[str, int, int, float], bool] = {}

_TAIL_CHUNK = 64 * 1024

# How far a transcript's timestamps may run BACKWARDS as it is read forwards:
# a compaction replays older rows after newer ones, and an attachment row can
# trail its send. Measured worst case over 120 real transcripts here: ten
# minutes. An hour is the slack a backward walk must cross before it may call
# the rest of the file older (`_row_after`).
_ORDER_SLACK = 3600.0

# The most a single backward walk will read before giving up. Only a deleted
# task whose transcript moved is ever walked, and the answer is cached per
# append, so this is a ceiling on the pathological case, not a budget.
_TAIL_MAX = 16 * 1024 * 1024


def reset_cache() -> None:
    """Forget every cached head. For tests, and for any caller that wants the
    next walk to re-read from disk unconditionally."""
    _HEAD_CACHE.clear()
    _USER_ROW_CACHE.clear()


def epoch(value) -> float | None:
    """A transcript's ISO-8601 timestamp as an epoch float, or None. A stamp
    with no zone is read as UTC — every writer of these records emits UTC, and
    guessing local would shift a session's place in a creation-ordered
    backfill."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(
            value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def first_text(content) -> str:
    """First text block of a message's content. "" for tool_result-only
    content, which is how a tool result is kept from being read as something
    the human typed."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                return block.get("text", "")
            if isinstance(block, dict) and "text" in block:
                return block.get("text", "")
    return ""


# ------------------------------------------------ machinery on a user record
#
# `type: user` records a human did not type, and the ONE policy every reader of
# a transcript's first user message now shares. There were four, they disagreed,
# and the disagreement was visible to the user in two opposite ways at once:
# rows in the Tasks list titled `<live-app-state>` and
# `<command-message>making-a-release</command-message>`, and — worse — real
# messages missing from the app because a reader dropped the whole record on
# sight of a leading tag.
#
# Two sources write these records, and that is the whole reason for the split
# below. Claude Code writes some ON the user's behalf: a finished subagent
# reporting back, a slash command's envelope, the stdout it captured. The
# fused-render Claude page writes others IN FRONT OF what the user typed
# (`composeOutgoing` in frontend/src/apps/claude/protocol/wire.ts: the app-state snapshot,
# then the pane screenshots, then the annotation notes, then the words).
#
# The corpus says the two groups behave OPPOSITELY. Over 219 transcripts / 2519
# user records with text, on one real machine (2026-08-17), counting records
# whose FIRST block is the tag and asking whether any prose survives the strip:
#
#     leading tag                records   carry prose
#     <task-notification>            889   0
#     <command-name>                  77   0      \  one envelope, three blocks,
#     <command-message>               77   0       > written in either order and
#     <command-args>                  66   0      /  sometimes indented
#     <local-command-stdout>          43   0
#     <bash-input>                     5   0      \  one envelope again: input,
#     <bash-stdout>                    5   0       > then its two output halves
#     <bash-stderr>                    5   0      /
#     <live-app-state>                72   72     ← every single one
#     <pane-shot>                      1   1
#
# So DROP is machinery all the way down: a reader that keeps it shows the user
# their own plumbing as the name of their conversation. STRIP is a PREFIX on a
# real message: a reader that drops it deletes the human's words. One session's
# only user record was the app-state block, a pane shot, and "what is this" —
# and "what is this" was gone from the app entirely.
#
# **Putting a tag in the wrong list does one of those two harms.** The test for
# which list a new tag belongs in is the table above: does a record opening with
# it EVER carry words after the block? Never → DROP. Ever → STRIP.
#
# `<user-prompt-submit-hook>` and `<system-reminder>` never LEAD a record in this
# corpus (a reminder is appended to something a human typed, which is a real
# message and stays one). They are kept as DROP because the drop this replaces
# already listed them and a leading one would be a hook's output, not prose.
_MACHINERY_DROP = (
    "task-notification",
    "command-message", "command-name", "command-args",
    "local-command-stdout", "local-command-stderr",
    "bash-input", "bash-stdout", "bash-stderr",
    "user-prompt-submit-hook", "system-reminder",
)

_MACHINERY_STRIP = ("live-app-state", "pane-shot", "annotations",
                    "terminal-hint", "user-screen")

_MACHINERY_TAGS = _MACHINERY_DROP + _MACHINERY_STRIP

# One leading `<tag>…</tag>` block. Non-greedy and anchored on the closing tag,
# the same discipline as agent.py's `_APP_STATE_BLOCK` — and anchored at
# position zero too, because only a LEADING block is machinery.
#
# Restricted to the names above rather than a generic `<\w+>` for the same
# reason this code exists: `<div class="card">Order now</div> why does this
# render twice?` is a real question about real markup, and a generic matcher
# would silently eat the half of it that makes it a question.
_LEADING_BLOCK = re.compile(
    r"<(%s)>.*?</\1>\s*" % "|".join(_MACHINERY_TAGS), re.DOTALL)

# The same openers with no close in sight. A transcript caught mid-flush ends
# inside a block, and so does any TRUNCATED copy of one — so a balanced strip
# cannot fire and the record would read as a real message. Everything from a
# machinery opener onwards is machinery whatever follows it, which is exactly
# the second pass template.html's `BLOCK_OPENERS` makes over a cut preview.
_LEADING_OPEN = re.compile(r"<(%s)>" % "|".join(_MACHINERY_TAGS))

# The annotation notes as they are written TODAY: an `<annotations>` block of
# markdown stanzas, one per pin. It needs no strip code of its own — the tag is
# in `_MACHINERY_STRIP` above and `_LEADING_BLOCK` peels it like the other two —
# but `ann_notes` still has to read the user's words back out of it, and prose
# has no `content` key to ask for. Hence the shape rules below, which are the
# ones `formatAnnotations` writes and nothing else:
#
#   * stanzas are separated by a blank line, and the writer collapses any blank
#     line INSIDE a note so that boundary is unambiguous (the composer commits
#     on Enter and takes a newline on Shift+Enter, so a note really can hold
#     one);
#   * the FIRST paragraph is the block's own preamble, and it is the only one
#     that does not open with `**A** — ` (every stanza opens with its label);
#   * inside a stanza the first line is that heading, the no-badge caveat and
#     the no-words placeholder are OURS, and what is left is what the user said.
#
# The two machine lines are matched EXACTLY rather than as "any wholly-italic
# line": a note that is one emphasised word is a note, and dropping it as prose
# of ours loses the row's whole name.
#
# Anything that does not match is answered "" rather than guessed at — a row
# named with a fragment of our own preamble is worse than one named by its id.
_ANN_TAG = "annotations"
_ANN_BLOCK = re.compile(r"<%s>(.*?)</%s>" % (_ANN_TAG, _ANN_TAG), re.DOTALL)
_ANN_STANZA_HEAD = re.compile(r"^\*\*(.+?)\*\* — ")
_ANN_NO_WORDS = "_(no words for this spot)_"
_ANN_OFFSCREEN = re.compile(r"^_no badge on the overview: .+_$", re.DOTALL)
# The canvas node held selected when a note was made (SPEC §56 WS-55,
# `protocol/wire.ts ANN_SELECTED_NODE_PREFIX`): a machine line, not the user's.
_ANN_SELECTED = re.compile(r"^_selected node when this was made: .+_$")

# The annotation notes as they were written BEFORE that tag existed: one opening
# sentence, a paragraph of field notes for the model, and a fenced json payload.
# No tag at all, so it is recognised by its prose at position ZERO — which is
# exactly the fragility the tag was added to end. Sessions already on disk carry
# this shape forever, so both readers stay (the same permanent obligation
# `pane_shot`'s bare-object form carries).
_ANN_PREAMBLE = "The user annotated "
_ANN_FENCE_OPEN = "\n```json\n"
_ANN_FENCE_CLOSE = "\n```"


def _ann_notes_md(block: str) -> str:
    """The user's words from one `<annotations>` block's stanzas, joined.

    Flattened with spaces, unlike the page's own reader (which rejoins with
    newlines): this builds a row TITLE, and a title is one line."""
    notes = []
    for para in re.split(r"\n\s*\n", block.strip()):
        lines = [ln.strip() for ln in para.strip().splitlines() if ln.strip()]
        if not lines or not _ANN_STANZA_HEAD.match(lines[0]):
            continue            # the preamble paragraph, or something we did not write
        said = [ln for ln in lines[1:]
                if ln != _ANN_NO_WORDS and not _ANN_OFFSCREEN.match(ln)
                and not _ANN_SELECTED.match(ln)]
        if said:
            notes.append(" ".join(said))
    return " · ".join(notes)


def _strip_ann_block(text: str) -> str:
    if not text.startswith(_ANN_PREAMBLE):
        return text
    open_at = text.find(_ANN_FENCE_OPEN)
    if open_at == -1:
        return text
    close_at = text.find(_ANN_FENCE_CLOSE, open_at + len(_ANN_FENCE_OPEN))
    if close_at == -1:
        return text
    return text[close_at + len(_ANN_FENCE_CLOSE):].lstrip("\n")


def strip_machinery(text: str) -> str:
    """`text` with every machine-written PREFIX peeled off — what the human
    actually typed, or "" when they typed no words at all.

    A loop, because one send can carry any combination of the blocks and peeling
    one exposes the next; and a loop rather than a fixed sequence because the
    envelope blocks arrive in more than one order (`/model` writes its name
    first, `/making-a-release` its message first).

    "" is a real answer, not a failure: a send that carried only a screenshot or
    only annotations is something the user DID, and naming it is the client's
    job (`stripBlocks`'s markers). Callers that must not emit an empty message
    check the result; callers deciding whether to drop the record ask
    `is_machinery`, which is a different question.
    """
    out = (text or "").strip()
    while True:
        before = out
        match = _LEADING_BLOCK.match(out)
        if match:
            out = out[match.end():].strip()
        out = _strip_ann_block(out).strip()
        if out == before:
            break
    # An opener still standing has no close in the string — see `_LEADING_OPEN`.
    return "" if _LEADING_OPEN.match(out) else out


def ann_notes(text: str) -> str:
    """The words the user typed INSIDE their annotations, for a send that
    carried no free text at all — or "" when there are none.

    THE THIRD COPY of an annotation rule (`template.html`'s `stripAnnBlock`,
    `agent.py`'s `_ann_notes`, this) and pinned to the second one over the
    shared corpus by `test_claude_sessions_merged.py`, for the reason D166
    forces on every one of these: a template may not import `fused_render`, and
    four readers that stopped agreeing about machinery is the bug this whole
    family of functions was written to end.

    Deliberately NOT part of `strip_machinery`, which answers a different
    question — "what did the human type in the composer" — and is asked by
    `is_machinery` to decide whether a record is worth keeping at all. This is a
    SECOND source, consulted only where an empty answer costs a row its name:
    since annotations became sendable with an empty message, the notes on the
    pins ARE what the user wrote, and no reader was showing them.
    """
    out = (text or "").strip()
    # TODAY'S shape first, and searched rather than anchored: the tag made this
    # block position-independent, so it is found wherever the send put it — no
    # peeling loop needed to expose it, unlike the untagged form below.
    found = _ANN_BLOCK.search(out)
    if found:
        return _ann_notes_md(found.group(1))
    while True:
        match = _LEADING_BLOCK.match(out)
        if not match:
            break
        out = out[match.end():].strip()
    if not out.startswith(_ANN_PREAMBLE):
        return ""
    open_at = out.find(_ANN_FENCE_OPEN)
    if open_at == -1:
        return ""
    close_at = out.find(_ANN_FENCE_CLOSE, open_at + len(_ANN_FENCE_OPEN))
    if close_at == -1:
        return ""
    try:
        pins = json.loads(out[open_at + len(_ANN_FENCE_OPEN):close_at])
    except ValueError:
        return ""
    if not isinstance(pins, list):
        return ""
    notes = []
    for pin in pins:
        if not isinstance(pin, dict):
            continue
        note = pin.get("content")
        if isinstance(note, str) and note.strip():
            notes.append(note.strip())
    return " · ".join(notes)


# ---------------------------------------------------------- the wordless send
#
# A send can carry no typed words AT ALL and still be something the user did:
# annotations with nothing written on them, or a screenshot on its own. The
# client already has a vocabulary for exactly this — `stripBlocks` in
# `frontend/src/apps/claude/protocol/wire.ts` substitutes one MARKER per block
# kind for the bubble's text — and until 2026-09-18 every Python reader answered
# such a record "" and DROPPED it, which cost the whole chat its rows on the
# Tasks page (both real sends in one reported annotation session) and, via
# `tasks.py::_status`, its status too: status is derived from the messages, so no
# messages meant nothing to derive from and the run read `done` while it ran.
#
# THE WORDS ARE THE CLIENT'S, NOT OURS. A fourth spelling of "screenshot" would
# be a fourth thing to keep in step, so these are `MARKER_VIEW`/`MARKER_IMG`/
# `MARKER_FILE`/`MARKER_ANN` — pinned to the page's own copy by
# `tests/test_tasks_store.py` (D146: the duplicated rule gets a test, not a
# comment).
#
# WITHOUT THE SIGIL. Every client marker opens with U+2063 INVISIBLE SEPARATOR
# because the page needs to tell its own substitute text apart from a reader who
# genuinely typed "files"; that sigil is a private token of the page's display
# layer and is never put on the wire. What a bubble SHOWS is `markerWord`'s
# output — the bare word — and a listing row shows the same.
MARKER_ANN = "annotations"
MARKER_VIEW = "pane screenshot"
MARKER_IMG = "images"
MARKER_FILE = "files"
#: `MARKER_JOIN` — a send that carried two kinds is named for both.
MARKER_JOIN = " + "

_PANE_SHOT_TAG = "pane-shot"
_PANE_SHOT_BLOCK = re.compile(
    r"<%s>(.*?)</%s>" % (_PANE_SHOT_TAG, _PANE_SHOT_TAG), re.DOTALL)


def _pane_shot_kinds(text: str) -> list[str]:
    """The `kind` of every entry in the `<pane-shot>` block, in order.

    The payload is the block's LAST line — a caption paragraph for the model
    comes first, and `paneShotIn` reads it exactly this way. Both the array form
    and the bare-object form parse, because a session on disk carries whichever
    shape the page wrote that year. Anything that does not parse answers `[]`,
    which is the same answer as "no `kind` field anywhere" and falls the right
    way on its own: a block we cannot read is a picture of the pane.
    """
    found = _PANE_SHOT_BLOCK.search(text or "")
    if not found:
        return []
    lines = [ln for ln in found.group(1).strip().splitlines() if ln.strip()]
    if not lines:
        return []
    try:
        payload = json.loads(lines[-1])
    except ValueError:
        return []
    if isinstance(payload, dict):
        payload = [payload]
    if not isinstance(payload, list):
        return []
    return [entry.get("kind") for entry in payload
            if isinstance(entry, dict) and isinstance(entry.get("kind"), str)]


def _ann_block_present(text: str) -> bool:
    """Did this send carry annotations at all — words on them or not?

    `ann_notes` answers the narrower question (what the user WROTE on the pins)
    and its "" covers two different sends: one with no annotations, and one whose
    pins nobody typed a note on. Only the second is a wordless annotation send,
    and only this tells them apart. Both shapes, for `ann_notes`' reason: the
    tagged block is found wherever it sits, the legacy preamble only at position
    zero once the other leading blocks are peeled off.
    """
    out = (text or "").strip()
    if _ANN_BLOCK.search(out):
        return True
    while True:
        match = _LEADING_BLOCK.match(out)
        if not match:
            break
        out = out[match.end():].strip()
    return out.startswith(_ANN_PREAMBLE) and _ANN_FENCE_OPEN in out


def carried_words(text: str) -> str:
    """What a send with NO typed words carried, named the way the chat names it
    — "pane screenshot", "annotations", "images", "files", or two joined by
    `" + "` — or "" for a send that carried none of them.

    `stripBlocks`' marker branch, mirrored decision for decision (wire.ts:450):
    annotations first, then the pictures, and the pictures' word depends on what
    they ARE. A `kind` of "pane" or "overview" is a picture of this app taken at
    send time; "image" is a picture the user brought in from somewhere else and
    "file" is not a picture at all. So an all-"image" block is `images`, a block
    that is all brought-in but not all pictures is `files`, and anything with a
    screenshot of the pane in it — including a block too old or too broken to
    carry `kind` — is `pane screenshot`. That last default is the page's too,
    and for the same reason: `kind` postdates the pane shot, so its absence IS
    the pane case.

    Asked LAST, after the words and after the notes on the pins: a marker is a
    label for a send that said nothing, and a send that said something is named
    by what it said. See `user_words`.
    """
    carried = []
    if _ann_block_present(text):
        carried.append(MARKER_ANN)
    if _PANE_SHOT_BLOCK.search(text or ""):
        kinds = _pane_shot_kinds(text)
        brought = bool(kinds) and all(k in ("image", "file") for k in kinds)
        if not brought:
            carried.append(MARKER_VIEW)
        elif all(k == "image" for k in kinds):
            carried.append(MARKER_IMG)
        else:
            carried.append(MARKER_FILE)
    return MARKER_JOIN.join(carried)


def user_words(text: str) -> str:
    """The words to SHOW for one send, in the one order every reader wants them:
    what the human typed, else the notes they wrote inside their annotations,
    else the client's own name for what the send carried. "" only for a record
    that carried nothing a reader could name.

    ONE RULE, SPELLED ONCE, for the readers that had drifted: this module's own
    `_parse_head` (which the sessions inbox now reads too) and
    `tasks.py::_prompt`. The head reader already took the second step
    (`strip_machinery(raw) or ann_notes(raw)`); none took the third, so a
    screenshot sent with no words was dropped.

    A reader that must not put a MARKER where a real message would do asks the
    three steps in this order but at its own precedence — the head reader keeps
    scanning for words before settling for a marker, because a row titled
    "pane screenshot" while the words that could name it sit two records further
    down is the bug this fallback exists to fix, told from the other side.
    """
    return strip_machinery(text) or ann_notes(text) or carried_words(text)


# Claude Code's interrupt markers. Written as `type: user` rows with a real
# uuid when the reader hits stop — one for a turn, one for a tool call in
# flight — so every "what did the user say" reader sees them as prompts unless
# it asks. Kept in step with the frontend's `INTERRUPT_MARK` (protocol/wire.ts)
# and `claude_sessions._INTERRUPT_MARK`. Exact after a strip, never fuzzy: a
# prompt that TALKS about interrupts is still what the reader wrote.
_INTERRUPT_MARKS = frozenset((
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
))


def is_interrupt_mark(text: str) -> bool:
    """Is this user record the CLI's stop marker rather than something typed?

    A row titled "[Request interrupted by user]" was the reported bug (Akshil,
    2026-09-19): with the Tasks page titling rows by the user's last message,
    the most common way to walk away — hit stop, then leave — put the marker on
    the row as if the reader had said it.
    """
    return (text or "").strip() in _INTERRUPT_MARKS


def leading_machinery_tag(text: str) -> str:
    """The DROP tag a record LEADS with — "command-name", "bash-stdout",
    "task-notification"… — or "" when it opens with prose or a STRIP tag.

    For readers that need to know WHICH envelope a row is rather than whether
    it is one (`session_liveness` steps over a slash command's rows but treats a
    task-notification as the turn it opens). Same anchored matchers as
    `is_machinery`, so the two cannot disagree about what counts as leading.
    """
    out = (text or "").strip()
    match = _LEADING_BLOCK.match(out) or _LEADING_OPEN.match(out)
    if match is None or match.group(1) not in _MACHINERY_DROP:
        return ""
    return match.group(1)


def is_machinery(text: str) -> bool:
    """Is this record machinery WHOLE — nothing a human contributed to it?

    Two conditions, and both carry weight. The leading tag has to be a DROP tag:
    a `<live-app-state>` record is a real message with a prefix, so "the strip
    left nothing" there means only that the user sent a picture without words,
    and dropping it would lose the send. And nothing may survive the strip,
    because a DROP tag is only ever the whole record in practice (0 of 1216
    above carried prose) and on the day one does, the words win.
    """
    out = (text or "").strip()
    match = _LEADING_BLOCK.match(out) or _LEADING_OPEN.match(out)
    if match is None or match.group(1) not in _MACHINERY_DROP:
        return False
    return not strip_machinery(out)


_COMMAND_NAME = re.compile(r"<command-name>(.*?)</command-name>", re.DOTALL)


def slash_command(text: str) -> str:
    """The command a `<command-name>` envelope records — "/making-a-release",
    "/clear", "/model" — or "" for anything that is not one.

    Searched rather than anchored, unlike everything above: the envelope's
    blocks arrive in either order on a real machine, and the command is the same
    fact whichever of them leads.

    This exists for `tasks.py _title`. A session whose only user records are a
    slash command has no prose to be named from, and the command the user typed
    is both true and useful where a blank row is neither.
    """
    match = _COMMAND_NAME.search(text or "")
    return match.group(1).strip() if match else ""


# ------------------------------------------------ pane file on a user record
#
# The `<live-app-state>` block the Claude page prepends to a send carries the
# pane's own URL (`"url": "/render?path=<file>"`), and that URL is the only
# durable record of WHICH FILE a chat was opened on: the transcript's `cwd` is
# always a folder (agent.py:_workdir resolves a file target to its directory
# before Claude Code ever sees it), and the per-file sidecar is on its way out
# (D335). Reading the path back out of the block is what lets "open this task"
# land on the file the user was actually looking at instead of its folder. A
# chat with no block ever — a folder chat, a terminal session — has no pane,
# and for those the folder IS the right answer, so "" here is not a failure.
_APP_STATE_LEAD = re.compile(r"<live-app-state>(.*?)</live-app-state>",
                             re.DOTALL)


def pane_file(text: str) -> str:
    """The file the LEADING `<live-app-state>` block says the pane was on,
    or "". Anchored like every machinery matcher here (`_LEADING_BLOCK`),
    because only a leading block is machinery — the tag further in may be
    something a human typed. The state is prose followed by one JSON object,
    so the object is cut from first `{` to last `}` and parsed properly
    rather than regexed; a title containing `"url":` must not win.

    Three answers, in order of honesty. `entry` is the state's own name for
    the document the pane is about (template.html `appEntry`) and wins
    outright. The url is the fallback for older blocks — and there the
    `_file` param must beat `path`, because a templated preview's url is
    `/render?path=<template>&_file=<file>`: `path` names OUR template, which
    exists on disk and would sail through the caller's isfile check as the
    target of somebody's chat about their own parquet file."""
    match = _APP_STATE_LEAD.match((text or "").lstrip())
    if not match:
        return ""
    blob = match.group(1)
    start, end = blob.find("{"), blob.rfind("}")
    if start == -1 or end <= start:
        return ""
    try:
        state = json.loads(blob[start:end + 1])
    except ValueError:
        return ""
    if not isinstance(state, dict):
        return ""
    entry = state.get("entry")
    if isinstance(entry, str) and entry:
        return entry
    url = state.get("url")
    if not isinstance(url, str):
        return ""
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    for key in ("_file", "path"):
        values = query.get(key)
        if values and values[0]:
            return values[0]
    return ""


def _parse_head(path: str, strict: bool = False,
                 ) -> tuple[str | None, float | None, str, str, str | None, bool]:
    cwd: str | None = None
    first_ts: float | None = None
    prompt = ""
    # The FIRST wordless send's marker ("pane screenshot"), held back as a last
    # resort — see the `carried` note in the loop below.
    carried = ""
    pane = ""
    entrypoint: str | None = None
    chars = 0
    count = 0
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                chars += len(line)
                count += 1
                if chars > _HEAD_CHARS or count > _HEAD_LINES:
                    break
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict):
                    continue
                if cwd is None:
                    val = obj.get("cwd")
                    if isinstance(val, str) and val:
                        cwd = val
                if first_ts is None:
                    first_ts = epoch(obj.get("timestamp"))
                # `isMeta` is the caveat Claude Code writes FOR the user;
                # `isSidechain` is a prompt written for a SUBAGENT, which the
                # user never typed and which can be a whole task brief. Both
                # skipped — claude_agent/agent.py's sibling reader has
                # always skipped both, and this one having only half the pair
                # was how a subagent's brief came to name a task.
                if (not prompt and obj.get("type") == "user"
                        and not obj.get("isMeta") and not obj.get("isSidechain")
                        and not obj.get("isCompactSummary")):
                    msg = obj.get("message")
                    if isinstance(msg, dict) and msg.get("role") == "user":
                        raw = first_text(msg.get("content"))
                        # The pane file rides the same records the prompt is
                        # searched in, and stops with it: the first send from
                        # a pane carries both the block and the words, so by
                        # the time the prompt resolves the pane has had its
                        # chance. Scanning on after that would trade a bounded
                        # head read for a full one on every pane-less chat.
                        if not pane:
                            pane = pane_file(raw)
                        # STRIPPED, not raw: the fused-render Claude page
                        # prepends its own blocks to what the user typed, and
                        # the raw text is how rows came to be titled
                        # `<live-app-state>`. An empty remainder is not an
                        # answer either — the loop simply carries on to the next
                        # user record, because a blank title while the message
                        # that could have named the row sits two lines further
                        # down is the same bug from the other side.
                        # The pins are the FALLBACK: a send with both words and
                        # annotations is named by the words. A send with only
                        # annotations is named by the notes on them, which is
                        # the only text in the record a human wrote (`ann_notes`).
                        prompt = strip_machinery(raw) or ann_notes(raw)
                        # …and, if this send said nothing anywhere, WHAT IT
                        # CARRIED — kept aside rather than taken, because the
                        # loop's whole point is that words two records further
                        # down name the row better than the block on record one
                        # does. Only a head that found no words at all settles
                        # for this (`carried_words`), and only the first one,
                        # which is the send the row would be named after.
                        if not prompt and not carried:
                            carried = carried_words(raw)
                # ENTRYPOINT (2026-09-18, notification scoping): every
                # `type: "user"` record Claude Code writes carries an
                # `entrypoint` — "cli" for an interactive terminal session,
                # "sdk-cli" for a headless/programmatic one (what
                # claude_agent/agent.py's print-mode spawn produces). It
                # is a PROXY for "started by our own template", not proof —
                # an unrelated SDK-driven session also reports "sdk-cli" — so
                # a reader of this field must fail open on anything that
                # isn't exactly "cli" (see task-status-notify.ts). Read off
                # the same records the prompt loop already walks, at no extra
                # IO cost; first one found wins, since it does not change
                # turn to turn the way `ai-title` does.
                if entrypoint is None and obj.get("type") == "user":
                    val = obj.get("entrypoint")
                    if isinstance(val, str) and val:
                        entrypoint = val
                if cwd is not None and first_ts is not None and prompt:
                    break
    except OSError:
        if strict:
            # A caller that would BANK the answer (`routers/tasks._reindex`)
            # has to be able to tell "could not read" from "read, and empty".
            raise
        return None, None, "", "", None, False
    # THE SIXTH VALUE IS "IS THIS PROMPT SETTLED" (Bugbot, PR #1213). A marker is
    # what the head shows when nothing in it has said anything YET — and a
    # transcript is append-only, so the words can still arrive. Handed back as an
    # ordinary answer it let `head`'s cache call the read COMPLETE and keep "pane
    # screenshot" as the row's title for the life of the process, over every
    # later word the reader typed. The two are told apart here; the cache decides
    # what to do about it.
    return cwd, first_ts, prompt or carried, pane, entrypoint, bool(prompt)


def head(path: str, size: int | None = None,
         ) -> tuple[str | None, float | None, str, str, str | None]:
    """(cwd, first timestamp, first user prompt, pane file, entrypoint) for
    one transcript, cached per path. Transcripts are append-only, so a head
    that resolved fully stays valid however much the file grows; an
    incomplete one is retried once the file has more to offer, and a file
    that shrank was replaced. The pane file and the entrypoint are
    deliberately absent from the completeness test: a chat with no
    `<live-app-state>` block has no pane to find, and a transcript with no
    `entrypoint` at all (an older session, predating the field) never will —
    re-reading either on every append to keep looking would never pay for
    itself. In practice the entrypoint resolves at the same moment the
    prompt does: both are read off the very first `type: "user"` record.

    A MARKER IS NOT A SETTLED PROMPT (Bugbot, PR #1213). "pane screenshot" is
    what the head shows for a chat whose sends so far carried no words at all —
    and the very next append can carry some. Counting it complete froze it as the
    row's title for the life of the process: the reader typed, the transcript
    grew, and the listing went on calling their chat "pane screenshot". So a
    marker-only head stays INCOMPLETE and is re-read on the next append, exactly
    like a head that found nothing. The marker is still shown meanwhile; it is
    just not banked. `settled` — the sixth value `_parse_head` returns — is this
    project's private completeness flag and is never handed to callers of
    `head()`; only `entrypoint` is."""
    if size is None:
        try:
            size = os.path.getsize(path)
        except OSError:
            return None, None, "", "", None
    cached = _HEAD_CACHE.get(path)
    if cached is not None:
        cached_size, cwd, first_ts, prompt, pane, entrypoint, settled = cached
        complete = settled and first_ts is not None and cwd is not None
        if cached_size == size or (size > cached_size and complete):
            if size != cached_size:
                # CARRIED OVER ONLY IF IT IS STILL THE HEAD THAT WAS READ
                # (D1610; CodeRabbit, PR #2827). `_reindex` swaps a re-derived
                # head in on its own thread, and an unlocked reader that had
                # already taken the adopted one would write it back over the
                # fresh one at the new size — settled, so it could be stored
                # under this stamp. Overtaken, the answer is read again.
                with _HEAD_LOCK:
                    current = _HEAD_CACHE.get(path) is cached
                    if current:
                        _HEAD_CACHE[path] = (size, cwd, first_ts, prompt, pane,
                                              entrypoint, settled)
                if not current:
                    return head(path, size)
            return cwd, first_ts, prompt, pane, entrypoint
    if len(_HEAD_CACHE) > 20000:  # unbounded only if the user has 20k sessions
        _HEAD_CACHE.clear()
    cwd, first_ts, prompt, pane, entrypoint, settled = _parse_head(path)
    _HEAD_CACHE[path] = (size, cwd, first_ts, prompt, pane, entrypoint, settled)
    return cwd, first_ts, prompt, pane, entrypoint


def _said_something(obj: dict) -> bool:
    """Is this `type: "user"` row a MESSAGE, or the machine talking to itself?

    Claude Code files a tool's output as a user row too — in a live transcript
    most of them are — and a run still draining when the delete landed would
    otherwise revive the row off its own tool results. A row whose content is
    nothing but `tool_result` blocks said nothing. Anything else (a string, a
    text block, an image, an empty message) is taken at face value: the cost of
    being wrong the other way is a task that stays hidden while its reader is
    typing in it."""
    msg = obj.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None
    if not isinstance(content, list) or not content:
        return True
    return not all(isinstance(b, dict) and b.get("type") == "tool_result"
                   for b in content)


def _row_after(line: bytes, at: float, floor: float) -> bool | None:
    """One transcript line read backwards: True "a user message newer than
    `at`", False "stop, we are safely past `at`", None "no opinion, keep
    walking".

    Only a parseable `timestamp` can stop the walk — the bookkeeping rows
    Claude Code appends on exit (`last-prompt`, `ai-title`, `mode`,
    `permission-mode`, `atis-latch`, `cost-state`) and the file-history
    snapshots carry none, and a row that cannot say when it happened is not
    evidence that anything did.

    AND `floor`, NOT `at`, IS WHAT STOPS IT. A transcript is not sorted: a
    compaction replays older rows after newer ones, and an attachment or
    system row can trail the send it belongs to. Measured over 120 real
    transcripts, 381 user rows have a LATER-positioned row with an older
    stamp, 59 of them by more than a minute and the worst by ten. Stopping on
    the first old row would walk straight past those — the tombstone's failure
    inverted, a live conversation left hidden. The floor is `at` minus a slack
    wider than anything observed (`_ORDER_SLACK`)."""
    line = line.strip()
    if not line:
        return None
    try:
        obj = json.loads(line)
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    ts = epoch(obj.get("timestamp"))
    if ts is None:
        return None
    if ts < floor:
        return False
    if ts > at and obj.get("type") == "user" and _said_something(obj):
        return True
    return None


def holds_conversation(path: str) -> bool:
    """Does this transcript carry at least one conversation row (a row with a
    `uuid`)?

    The bookkeeping rows Claude Code appends on exit (`cost-state`,
    `last-prompt`, `ai-title`, `mode`, `atis-latch`, `bridge-session`) carry
    none, and the CLI writes them under the session's ORIGINAL cwd even after
    EnterWorktree moved the conversation into a worktree's project dir. That
    leaves two `<sid>.jsonl` files, one of them a handful of lines with nothing
    to show; this is how a reader tells them apart. Stops at the first hit,
    which in a real transcript is a few lines in. `agent.py` keeps its own copy
    (`_holds_conversation`): it is loaded by path and imports nothing of
    fused_render."""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if '"uuid"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if isinstance(obj, dict) and obj.get("uuid"):
                    return True
    except OSError:
        pass
    return False


def user_row_after(path: str, at: float) -> bool:
    """Did the user say something in this transcript after `at`?

    THE QUESTION A TOMBSTONE ASKS (`routers/tasks.py:_deleted`), and the reason
    it cannot be asked of the mtime. A transcript is append-only WHILE the
    conversation runs, but Claude Code also rewrites it on the way out: exiting
    2.1.x appends `last-prompt`, `ai-title`, `mode`, `permission-mode`,
    `atis-latch` and `cost-state` rows, re-creating a file an erase had just
    removed. The mtime moves; nobody typed anything. Answering off the mtime
    alone brought every erased chat back ~30 s later as a blank done row.

    READ FROM THE END, because that is where the news is and the file can be
    megabytes: `_TAIL_CHUNK` at a time backwards over COMPLETE lines, with the
    line that straddles each seek point joined once from the pieces either side
    of it (never re-concatenated per chunk — one real transcript here holds a
    single 2.4 MiB line). The walk stops at the first row stamped before
    `at - _ORDER_SLACK`; see `_row_after` for why the slack is not zero.

    THREE WAYS IT GIVES UP, all of them answering False, because the caller's
    rule is that no evidence is not revival: an unreadable file, a short read
    (the file was replaced or truncated under us — precisely the erase-then-
    recreate this whole fix is about, and gluing non-adjacent bytes into one
    "line" could fabricate a verdict), and `_TAIL_MAX` bytes without reaching
    the floor.

    Cached per (path, size, mtime_ns, question), read off the OPEN handle so
    the key describes the bytes actually walked. A rewrite that shrinks the
    file misses the key and is read again.

    ASKED OF THE CACHE BEFORE THE FILE IS OPENED (D1610): the listing asks
    this of every deleted task on every build, and an answer already held for
    these exact bytes costs one `stat` instead of an open, an `fstat` and a
    close. A miss takes the walk below, whose key is still the open handle's.
    """
    try:
        seen = os.stat(path)
    except OSError:
        return False
    cached = _USER_ROW_CACHE.get(
        (str(path), seen.st_size, seen.st_mtime_ns, float(at)))
    if cached is not None:
        return cached
    try:
        fh = open(path, "rb")
    except OSError:
        return False
    with fh:
        try:
            st = os.fstat(fh.fileno())
            key = (str(path), st.st_size, st.st_mtime_ns, float(at))
            cached = _USER_ROW_CACHE.get(key)
            if cached is not None:
                return cached
            verdict = _walk_back(fh, st.st_size, at)
        except OSError:
            return False
    answer = bool(verdict)
    if len(_USER_ROW_CACHE) > 20000:  # same bound, same reason, as _HEAD_CACHE
        _USER_ROW_CACHE.clear()
    _USER_ROW_CACHE[key] = answer
    return answer


def _walk_back(fh, size: int, at: float) -> bool | None:
    """`user_row_after`'s loop: complete lines, newest first, until one of them
    has an opinion or the walk gives up (see that docstring for all three ways
    it does)."""
    floor = at - _ORDER_SLACK
    pos = size
    scanned = 0
    # The pieces of the line that straddles `pos`, in file order.
    straddle: list[bytes] = []
    while pos > 0:
        step = min(_TAIL_CHUNK, pos)
        pos -= step
        fh.seek(pos)
        block = fh.read(step)
        if len(block) != step:
            return None  # replaced or truncated under us
        scanned += step
        if scanned > _TAIL_MAX:
            return None
        pieces = block.split(b"\n")
        if len(pieces) == 1:  # no line ends in this block
            straddle.insert(0, block)
            continue
        rows = [pieces[-1] + b"".join(straddle)]
        rows.extend(reversed(pieces[1:-1]))
        if pos == 0:  # the file's first line is complete
            rows.append(pieces[0])
        straddle = [] if pos == 0 else [pieces[0]]
        for row in rows:
            answer = _row_after(row, at, floor)
            if answer is not None:
                return answer
    # The file's FIRST line, when no newline was found before reaching the
    # start: nothing above it can have closed it, so it is complete and it is
    # the last row left to read.
    if straddle:
        return _row_after(b"".join(straddle), at, floor)
    return None


def project_of(cwd: str) -> str:
    """The project a cwd belongs to: itself. A project is a FOLDER (§2) and a
    transcript's cwd is always one — `agent.py:_workdir` resolves a file target
    to its directory before Claude Code ever sees it — so this exists to name
    the rule, and to normalise the trailing slash a hand-edited store might
    carry."""
    cwd = (cwd or "").strip()
    if len(cwd) > 1:
        cwd = cwd.rstrip("/\\") or cwd[0]
    return cwd


def transcripts(projects_dir: str | None = None) -> list[str]:
    """Every session transcript on this machine, in a stable order — across
    every backend's root (`projects_roots`). Which root a path came from is
    `roots.backend_for_transcript(path)`; `transcripts_by_backend` hands both
    back for the one caller that files rows by it."""
    return [path for _backend, path in transcripts_by_backend(projects_dir)]


def transcripts_by_backend(projects_dir: str | None = None) -> list[tuple[str, str]]:
    """`[(backend, path), ...]`, Claude's root first, each root sorted."""
    out: list[tuple[str, str]] = []
    for backend, root in projects_roots(projects_dir):
        try:
            paths = sorted(glob.glob(os.path.join(root, "*", "*.jsonl")))
        except OSError:  # pragma: no cover — glob is forgiving, the dir may vanish
            continue
        out.extend((backend, path) for path in paths)
    return out


def backfill(projects_dir: str | None = None) -> dict[str, str]:
    """Give every existing session a task number, oldest first within each
    project. Returns `{session_id: "TASK-nnn"}` for everything it saw.

    Idempotent by construction — `ensure_ids` only ever allocates for a key that
    has none — so this is safe to run at every startup rather than being a
    migration that has to remember whether it ran. It costs one head parse per
    transcript, cached against file size, so the second run is nearly free.

    A transcript with no readable cwd is skipped rather than filed under "": it
    would otherwise pool with every other unreadable session in one nameless
    project and take numbers there.
    """
    items = []
    for path in transcripts(projects_dir):
        try:
            size = os.path.getsize(path)
        except OSError:
            continue  # vanished mid-walk: costs that one session, not the walk
        cwd, first_ts, _prompt, _pane, _entrypoint = head(path, size)
        if not cwd:
            continue
        session_id = os.path.splitext(os.path.basename(path))[0]
        items.append((session_id, project_of(cwd), first_ts))
    return ensure_ids(items)
