"""Change detection for the Tasks page — WHICH sessions moved, and a number
that says something did.

The Tasks listing (server/routers/tasks.py) is already cheap to rebuild: every
transcript read is incremental and skipped outright when the file size has not
moved. What it never had was a *signal*. The page asked every 20 seconds, and a
session started (or resumed) in a terminal outside the app surfaced up to a poll
later. This module is that signal.

Claude Code writes two things this can watch, both verified on a real
machine (2026-08-27):

* ``~/.claude/sessions/<pid>.json`` — one file per RUNNING ``claude`` process:
  ``sessionId``, ``cwd``, ``status`` (busy / shell / waiting / idle),
  ``updatedAt``. Rewritten on every status change and deleted when the process
  exits. A resumed two-week-old session gets a file under its OLD session id.
* the transcripts themselves — but only the ones the registry says are live
  are watched here (a couple of dozen files, not the machine's whole history).
  A session nobody is running cannot grow.

`~/.claude/history.jsonl` is NOT one of them, though it was for a round: a
chat sent from this app runs ``claude -p``, and ``-p`` never appends to it.

Stat-poll on a daemon thread, once a second, rather than FSEvents/inotify:
cross-platform, no ctypes, no dropped-event semantics to reason about, and
~25 ``stat`` calls per second is nothing. A real filesystem stream can replace
``_loop`` later behind the same two exports — ``generation()`` and ``wait()`` —
without the router or the page noticing.

What no file can say in time is that a turn has JUST started. A ``claude -p``
run writes its registry row two to four seconds after the process starts, so
the listing called every one of this app's own turns "done" for its first
seconds — and a short turn for the whole of it (Akshil, 2026-09-15). The send
is the earliest signal there is, and the page that made it says so directly:
``mark_running`` (``POST /api/tasks/running``). It is a short-fused FLOOR under
the liveness reading, not a status of its own — the registry takes over the
moment it appears, and the mark expires by itself either way.

Everything here degrades to "no news": an unreadable directory, a half-written
registry file, a vanished transcript all produce no keys and no exception. The
20-second full listing is still there underneath and remains the truth.
"""
from __future__ import annotations

import asyncio
import collections
import json
import logging
import os
import sys
import threading
import time

from fused_render import _platform, session_liveness, tasks_store
from fused_render.agent_backends import roots

logger = logging.getLogger(__name__)

# Claude Code's live-session registry (CLAUDE_CONFIG_DIR wins where set —
# `agent_roots.claude_dir`). Module-level so tests can point it at a tmp dir;
# the readers walk `_sessions_roots()`, which puts the Copilot host's registry
# (same `<pid>.json` shape, fused's own root — docs/COPILOT_BACKEND.md D3)
# beside whatever this says.
CLAUDE_DIR = roots.claude_dir()
SESSIONS_DIR = os.path.join(CLAUDE_DIR, "sessions")


def _sessions_roots() -> list[str]:
    return [root for _b, root in roots.sessions_roots(SESSIONS_DIR)]

def _tick_sec() -> float:
    """The watcher's tick, overridable for a repro (`FUSED_RENDER_TASKS_TICK_SEC`
    — the respawn-gap race below hits every time at 50 ms, one run in two at
    the default). Unparseable or absurd values fall back to the default
    rather than failing the import or spinning."""
    try:
        value = float(os.environ.get("FUSED_RENDER_TASKS_TICK_SEC") or 1.0)
    except ValueError:
        return 1.0
    return value if 0.02 <= value <= 60.0 else 1.0


TICK_SEC = _tick_sec()
# How long a long-poll may block. Below the 30s most proxies and the
# TestClient's default patience, above the page's own 20s full pass so the two
# do not line up.
MAX_WAIT_SEC = 25.0
# How many generations of "what changed" are remembered. A client further
# behind than this gets `None` from wait() and does a full reload.
RING = 200
# Registry statuses that mean a turn is open. `waiting` is Claude waiting on
# the user (a permission prompt, a question) — nothing is running, and the
# transcript-tail rule says the same; `idle` and a missing status are not live.
RUNNING_STATUSES = frozenset({"busy", "shell"})

_cond = threading.Condition()
_generation = 0
_changed: collections.deque = collections.deque(maxlen=RING)  # (gen, frozenset)
# `wait_async`'s parked long-polls: (loop, future) per waiter, appended and
# removed under `_cond`. A `threading.Condition` cannot wake a coroutine, and a
# coroutine that blocked on it would freeze the whole event loop — so the async
# side parks a future instead and `_bump` resolves it across threads with
# `call_soon_threadsafe` (the watcher ticks on its own daemon thread).
_async_waiters: list = []
_registry: dict[str, dict] = {}   # session_id -> parsed sessions/<pid>.json
# session_id -> epoch when its registry row went away (process exited or died).
# A departed session is KNOWN idle: without this, a `claude -p` that ran for
# four seconds paints a running badge for the 45s tail window after it exits.
_departed: dict[str, float] = {}
# session_id -> the sessions/<pid>.json file's own mtime (epoch seconds) as of
# the last time `_read_registry` actually re-read it (not on an unchanged
# tick — see there). What `is_turn_ended` compares an `_ended` stamp against:
# a registry row that is stale AS OF THE ENDED STAMP has nothing to say about
# the turn that just ended, and only a REWRITE after it — a strictly newer
# mtime — is a fresh sighting entitled to overrule it.
_registry_mtime: dict[str, float] = {}
# session_id -> epoch when the project queue manager last said this session's
# TURN ended (`mark_turn_ended`, off the session host's `turn_ended`/`exited`
# events — see the router). Distinct from `_departed`: a process can still be
# alive (idle, about to be handed the next queued task) when its turn is over,
# and distinct from `mark_idle`: that is the SENDING page's own account of a
# turn it started, racing its own `mark_running` on a client `turn` token; this
# is the manager's, off a `result` row it tailed, and has no `turn` of its own
# to race — see `mark_turn_ended`.
_ended: dict[str, float] = {}
# session_id -> {pid -> epoch} — the same word, SCOPED: the session host said
# which `claude` it was holding (`mark_turn_ended`'s `pid`) and that pid is one
# a registry file has shown on the session (`_session_pids`). Each stamp speaks
# for its own process's rows only: a resumed run beside an old host is another
# pid, and its turn is not over (`is_turn_ended`). `_ended` above is what an
# UNSCOPED event leaves, and it speaks for every process on the session.
_ended_by_pid: dict[str, dict[str, float]] = {}
# session_id -> epoch when the session host last saw the CLI OPEN a turn on
# its own (`mark_turn_started`, off the host's `turn_started` event): a
# subagent hand-back or a task notification the CLI picks up with no page send
# to mark it and — background jobs keeping its registry row `busy` — no
# rewrite of that row either. The one word that the end above is history and
# a later turn is on. Scoped exactly like the ended stamps (`_reopened_by_pid`
# per process a registry file has shown, `_reopened` for the session);
# `is_turn_ended` weighs the two (T329, 2026-10-20). ONLY EVER A COUNTERWEIGHT
# TO AN END: it never makes a row the CLI itself calls `idle` read running —
# the registry has to corroborate (`live_from_registry` still asks for
# `busy`/`shell`), so a stray row the host misread as a reopen (`_turn_state`
# has had its false positives) can at worst keep a busy row In Progress until
# the CLI rewrites it idle, never pin an idle one.
_reopened: dict[str, float] = {}
_reopened_by_pid: dict[str, dict[str, float]] = {}
_primed = False
_sess_mtimes: dict[str, tuple] = {}   # sessions/<pid>.json -> (mtime_ns, size)
_sess_sids: dict[str, str] = {}       # sessions/<pid>.json -> session_id
# sessions/<pid>.json -> (parsed row, the file's own st_mtime), for every LIVE
# file. ONE SESSION CAN BE HELD BY TWO PROCESSES: a follow-up that misses the
# chat's idle host (sent from another surface, or a respawn) starts a second
# `claude --resume` while the first host idles toward its reap. `_registry` is
# one row per session, so it is DERIVED from these (`_settle`) — before, the
# first process exiting popped the session outright and the live run read as
# departed, `done` for the rest of its turn (T134, 2026-10-13).
_sess_rows: dict[str, tuple] = {}
# session_id -> every pid a registry file has shown holding it, departed ones
# included, until the session itself departs. What `mark_turn_ended` scopes a
# host's `pid` by: the CLI the host spawned is not always the pid Claude Code
# registers (a launcher shim), and a pid no registry file has shown on the
# session cannot be told apart from that — so it stays unscoped.
_session_pids: dict[str, set] = {}
# session_id -> {pid: when it was forgotten}. THE PIDS A DEPARTED SESSION
# USED TO HOLD, each kept for a while
# (`_FORMER_PIDS_TTL_SEC`) so a host's late event about one of them can
# still be scoped to it. A follow-up that RESPAWNS the CLI (`agent._send`, a
# changed effort or an unattached folder) kills the old process and starts a
# new one on the same session, and for the few hundred ms between the old
# registry file going and the new one landing the session holds no file at
# all. A tick in that gap settled it departed and forgot its pids — so the old
# host's `exited`, arriving after the new row was written, named a pid nobody
# knew, stamped the SESSION ended and popped the send mark, and the new turn
# read Done for its whole length (Akshil's recording, 2026-10-21; hit in 4 of
# 9 runs, every run with the tick at 50 ms).
_former_pids: dict[str, dict[str, float]] = {}
# How long those are kept. The host posts an event once and retries once a
# second later (`session_host._EVENT_RETRY_SECONDS`); minutes is a margin of
# two orders, and an entry is one pid string and a float. PER PID (CodeRabbit,
# PR #1829): a session that respawns again and again inside the window must
# not keep renewing its oldest pids along with the newest.
_FORMER_PIDS_TTL_SEC = 300.0
_tr_paths: dict[str, str] = {}        # session_id -> transcript path
_tr_sizes: dict[str, int] = {}        # session_id -> size
# session_id -> the live "a turn just started here" MARK, a record:
#
#   {"until": <epoch when it runs out>,   see `mark_running`
#    "at":    <epoch when it was made>,   the send's own moment
#    "turn":  <the client `turn` it carried, or None>,
#    "text":  <the words that were sent, "" when the caller said none>,
#    "file":  <the target path they were sent about, "" for none>}
#
# It used to be the expiry float alone. The three fields beside it are what
# makes the mark a LISTING fact rather than a spinner: the Tasks row can show
# the words the moment they are sent (`routers/tasks.py _row`), and a send into
# a session with no transcript yet can be a ROW at all (`_collect`) — placed in
# the right project, because the send says which file it was about. All of it
# dies with the mark; see `_expire_marks`.
_marks: dict[str, dict] = {}
# session_id -> the client `turn` its CURRENT mark was set with, or absent if
# that mark was set with `turn=None`. `mark_idle`'s side of the running/idle
# race (bugbot #1163, round two): `mark_running` already refuses a `turn` that
# is not newer than the last `mark_idle` saw, but nothing stopped the reverse
# — a `mark_idle` for an OLDER turn arriving after a NEWER turn's
# `mark_running` already landed, retiring a mark that has nothing to do with
# it. Compared against an incoming `mark_idle`'s `turn`; cleared whenever the
# mark it names is (a fresh `mark_running`, an expiry, a stand-down).
_mark_turns: dict[str, float] = {}
# How long a mark stands on its own. Long enough to cover the two to four
# seconds a `claude -p` takes to write its registry row (measured), short
# enough that a send whose run died on the spot — a bad model id, a refused
# permission — is not left spinning for a noticeable time.
MARK_TTL_SEC = 15.0
# How much of a sent message a mark remembers. A listing row draws ONE LINE of
# it, and the mark is in memory for fifteen seconds — so this is a ceiling on
# what a page can park in this process, not a display rule. Generous enough
# that no realistic first line is cut, small enough that a thousand marks is
# still kilobytes.
MARK_TEXT_MAX = 2000
# session_id -> was its registry row seen `busy`/`shell` (RUNNING_STATUSES)
# while ITS CURRENT mark was alive? A mark this never happened for has nothing
# to do with a registry row that goes idle or departs — that row belongs to
# whatever turn came before the send, not this one (bugbot #1163's flicker
# wore the opposite shape: `_verdict_outvotes_live` discounting a genuinely
# fresh turn's OWN row). Cleared the moment the mark itself is: a new
# `mark_running` on the same session starts this over, `_expire_marks` drops
# it with the mark it timed out on, and a stood-down mark takes it along too.
_mark_busy_seen: set[str] = set()
# session_id -> the newest client `turn` a `mark_idle` call carried. Running
# and idle are two independent POSTs (`run-controller.ts` `noteTurnRunning` /
# `noteTurnIdle`), and nothing serializes their arrival at this process — a
# short turn's idle can reach the server before its own running does. Without
# this, that late `mark_running` reads as a FRESH send and clears the
# stand-down `mark_idle` just made, leaving the row `in_progress` for the rest
# of `MARK_TTL_SEC` (bugbot #1163). `mark_running` refuses a `turn` that is not
# strictly newer than what is recorded here, on the theory that a running mark
# can never be true information about a turn a caller has already told us
# ended. Client-side awaiting closes the ordinary case; this is the net under
# it, and under the one running ping that is never awaited (`resumeAttach`'s
# untracked seat `0` — see `noteSessionId`).
#
# Nothing ever pops an entry outright — a session can always send one more
# `mark_running` to race against — so `_expire_marks` drops any entry older
# than `_LAST_IDLE_TURN_TTL_SEC` on every tick; otherwise this would keep one
# float per session ever seen for the server's whole lifetime (bugbot
# #4019069906).
_last_idle_turn: dict[str, float] = {}
# `turn` is the client's `Date.now()` — epoch milliseconds — and client and
# server share a clock: this is one local desktop app. A few multiples of
# `MARK_TTL_SEC`, comfortably longer than the running/idle race this guards,
# short enough the dict cannot grow across the server's whole lifetime.
_LAST_IDLE_TURN_TTL_SEC = MARK_TTL_SEC * 4
# run_dir -> the `perm/` directory's (mtime_ns, size) as of the last tick. See
# `_read_permission_cards`.
_perm_stamps: dict[str, tuple] = {}
# How many run dirs (newest first) the card watch stats per tick. The listing's
# own window is the same number (`routers/tasks.py _PARKED_SCAN_LIMIT`), and it
# has to be: a run the listing will not look at cannot become a parked ROW, so
# watching further back would ring about news no page could draw.
PERM_SCAN_LIMIT = 120
# run_dir -> (out.jsonl size, {session ids}) for every hosted run the last
# listing found HOLDING BACKGROUND WORK (`watch_background`). See
# `_read_background_runs`.
_bg_runs: dict[str, tuple] = {}
# A handful at most in practice (one per chat with a background Bash/Agent/
# Monitor still going); the cap only keeps a pathological machine's tick cheap.
BG_WATCH_LIMIT = 32
# The most new `out.jsonl` bytes one tick reads per watched run. More than that
# in a second is rung without looking — the listing re-reads it anyway.
BG_READ_MAX = 4 * 1024 * 1024
_BG_MARKER = b"background_tasks_changed"
_started = False
# Guards `start()`'s check-then-set so two concurrent first callers can't both
# see `_started` as False and both spawn a watcher thread.
_start_lock = threading.Lock()


# ------------------------------------------------------------------ the reads

def generation() -> int:
    with _cond:
        return _generation


def running() -> bool:
    """Whether the watcher thread is up — i.e. whether `generation()` is a live
    change signal or a counter nothing drives. The listing's snapshot builder
    (routers/tasks.py `_builder_loop`) only exists when this is true: a snapshot
    nobody bumps is a stale listing, so without the watcher every listing is
    built fresh, which is what tests (which never start the thread) rely on."""
    return _started


def anything_live() -> bool:
    """Whether any session is known to be alive right now — in the registry or
    inside its send mark. The gate `tick()` applies before walking the runs
    tree for permission cards, offered to the listing so `_parked_runs` can
    skip the same walk for the same reason: a card is raised by a live run, and
    a live run is either registered or still inside its mark."""
    with _cond:
        return bool(_registry) or bool(_marks)


def registry_row(session_id: str) -> dict | None:
    """The live-registry record for a session, or None if no `claude` process
    currently holds it."""
    if not session_id:
        return None
    with _cond:
        row = _registry.get(session_id)
        return dict(row) if row else None


def session_has_pid(session_id: str, pid) -> bool:
    """Is `session_id` held in the live registry by the `claude` process `pid`?

    Every file naming the session counts, not only the row `_settle` stands
    (two processes can hold one session). Dead pids have already been dropped
    by `_read_registry`, which is what makes this the check that a pid in a
    stale file elsewhere (a run dir's `pid`, a `host.json`) is the process it
    claims to be."""
    if not session_id or not pid:
        return False
    pid = str(pid)
    with _cond:
        return any(owner == session_id and path in _sess_rows
                   and str(_sess_rows[path][0].get("pid") or "") == pid
                   for path, owner in _sess_sids.items())


def session_for_pid(pid) -> str:
    """The session id the `claude` process `pid` is holding, or `""`.

    THE REGISTRY READ BACKWARDS, and the reason it exists is a run that has not
    said who it is yet. A run dir carries the CLI's own pid from the instant the
    session host spawns it (`run_dir/pid`), but the session id only lands in the
    run dir once something polls the run — a chat whose first message was sent
    and then left alone can go a long time without one, and for all that time
    the project queue can say only "a process is starting in that folder", not
    WHICH conversation it is. Claude Code itself answers that in
    `~/.claude/sessions/<pid>.json` from the moment the CLI comes up, and this
    loop already parses every one of those rows once a second: the map is keyed
    by session with the pid INSIDE the row, so the reverse lookup is a scan of a
    map holding one entry per live `claude` on the machine.

    The file is read directly when the map has nothing to say — the watcher may
    not have ticked yet on a server seconds old, and it is the same file the
    tick would have read. The pid is checked for life on that path because a
    crashed CLI leaves its row behind; the map's rows are pruned by the tick
    itself and need no second check.
    """
    pid_s = str(pid or "").strip()
    if not pid_s.isdigit():
        return ""
    with _cond:
        for row, _mtime in _sess_rows.values():
            if str(row.get("pid") or "") == pid_s:
                return str(row.get("sessionId") or "")
    # EVERY REGISTRY DIR, NEWEST WINS: pids are recycled, so the same
    # `<pid>.json` can sit under both backends' dirs — a dead run's leftover
    # in one and the live process in the other. The newer write is the one
    # this pid is holding now.
    row, newest = None, -1.0
    for root in _sessions_roots():
        path = os.path.join(root, pid_s + ".json")
        try:
            mtime = os.path.getmtime(path)
            if mtime <= newest:
                continue
            with open(path, encoding="utf-8") as fh:
                row = json.load(fh)
            newest = mtime
        except (OSError, ValueError):
            continue
    if row is None:
        return ""
    if not isinstance(row, dict) or str(row.get("pid") or "") != pid_s:
        return ""
    sid = row.get("sessionId")
    # `_pid_alive` wants the int — it trusts anything it cannot read as a pid,
    # which is the right default for the tick (the file is the authority there)
    # and the wrong one here, where an unprobed pid would name a crashed
    # session the map has already pruned.
    if not isinstance(sid, str) or not sid or not _pid_alive(int(pid_s)):
        return ""
    return sid


def live_from_registry(session_id: str,
                       transcript_mtime: float | None = None) -> tuple[bool, float] | None:
    """(running, last_active) as the registry tells it, or None to say "no
    opinion" — no process ever held the session here, or the record carries no
    status. The transcript-tail rule (session_liveness) is the fallback for None.

    A session whose process has GONE is an opinion too: not running, whatever
    the tail's timestamps say — unless the transcript was written after the
    departure, which means something unregistered is appending and the tail
    rule should decide.

    A session whose TURN has ended (`mark_turn_ended`, the queue manager's
    word off a `result` row) is a third opinion the row itself may be too
    slow to carry: `busy` stays written until Claude Code next rewrites the
    file, which can trail the manager's own event by the width of this
    module's tick. `is_turn_ended` is where that override actually lives —
    see it for what "nothing newer says busy" means."""
    row = registry_row(session_id)
    if not row:
        with _cond:
            gone_at = _departed.get(session_id)
        if gone_at is None:
            return None
        if transcript_mtime is not None and transcript_mtime > gone_at:
            return None
        return False, 0.0
    status = row.get("status")
    if not isinstance(status, str) or not status:
        return None
    updated = row.get("updatedAt")
    active = float(updated) / 1000.0 if isinstance(updated, (int, float)) else 0.0
    running = status in RUNNING_STATUSES and not is_turn_ended(session_id)
    return running, active


def departed_before(session_id: str, transcript_mtime: float) -> bool:
    """Has every process that held this session GONE, with the transcript
    untouched since the last one left? The departed half of
    `live_from_registry` on its own, for a reader that wants exactly that
    and not the registry's status word (`/api/claude-sessions/liveness`): a
    turn left open in the file by a process that died stays open for ever,
    and this is the earliest fact that says so. A session nothing here ever
    held answers False — no opinion."""
    if not session_id:
        return False
    with _cond:
        if session_id in _registry:
            return False
        gone_at = _departed.get(session_id)
    if gone_at is None:
        return False
    return transcript_mtime <= gone_at


def is_turn_ended(session_id: str) -> bool:
    """Did the queue manager already say this session's TURN is over
    (`mark_turn_ended`), with nothing newer entitled to disagree?

    Read by `live_from_registry` above (so a `busy` row this stale cannot
    outvote the manager on its own) and by `_running_now`
    (`server/routers/tasks.py`) directly, for the one shape `live_from_registry`
    cannot reach: a session with no CURRENT registry opinion at all — never
    registered, or departed — whose transcript tail still falls inside
    `session_liveness`'s window because the CLI's own closing records land a
    beat after the manager's event. That path never calls this module's
    registry read, so it has to ask the question itself.

    "Nothing newer" is two independent checks, either of which clears the
    ended stamp:

    * a LIVE mark whose `at` is newer than the ended stamp — a fresh
      `mark_running` for a later turn, same as the send-floor `is_marked_running`
      answers for the ordinary case;
    * a registry row currently `busy`/`shell` whose file was last actually
      REWRITTEN (`_registry_mtime`) strictly after the ended stamp. The SAME
      turn's row, re-read unchanged or re-asserting the same status without a
      fresh write, keeps an mtime from before the stamp and does not clear it
      — see `mark_turn_ended`;
    * the session host's own word that the CLI REOPENED a turn
      (`mark_turn_started`) strictly after the end that would speak for the
      row — the turn the CLI wakes itself for (a subagent hand-back, a task
      notification), which no page marks and no busy-kept row ever rewrites
      for (T329, 2026-10-20).

    ONE SESSION, SEVERAL PROCESSES (`_sess_rows`): the registry check runs over
    every live file on the session, each against the stamps that speak for it
    — its own pid's (`_ended_by_pid`) and the unscoped one (`_ended`), the
    newer of the two. Any one of them still busy past its end keeps the turn
    open: two processes busy at once, one finishing says nothing about the
    other (CodeRabbit/Bugbot, PR #1642).
    """
    if not session_id:
        return False
    with _cond:
        ended_at = _ended.get(session_id)
        by_pid = _ended_by_pid.get(session_id, {})
        if ended_at is None and not by_pid:
            return False
        row = _registry.get(session_id)

        def covering(r: dict) -> float:
            return max(ended_at or 0.0, by_pid.get(str(r.get("pid") or ""), 0.0))

        started_at = _reopened.get(session_id, 0.0)
        started_by_pid = _reopened_by_pid.get(session_id, {})

        def restarted(r: dict) -> bool:
            # The host saw this process (or, unscoped, the session) open a
            # turn after the end that speaks for it: that end is history.
            started = max(started_at, started_by_pid.get(str(r.get("pid") or ""), 0.0))
            return started > covering(r)

        mark = _marks.get(session_id)
        # `>=`, NOT `>`: a mark stamped in the same clock tick as the ended
        # stamp is the NEXT turn's — the queue marks a session running right
        # after dispatching it, and dispatch follows the previous turn's end
        # by causality, and a coarse clock can stamp both in one tick. Weighed
        # against the stamps that could have retired it (`mark_turn_ended`):
        # the unscoped one and the standing process's.
        if (mark is not None and mark["until"] > time.time()
                and mark["at"] >= covering(row or {})):
            return False
        rows = [_sess_rows[path] for path, owner in _sess_sids.items()
                if owner == session_id and path in _sess_rows]
        if row is not None:   # normally one of those files; set alone in tests
            rows.append((row, _registry_mtime.get(session_id)))
        for r, mtime in rows:
            status = r.get("status")
            running_row = isinstance(status, str) and status in RUNNING_STATUSES
            # A start only counts on a row the CLI itself calls busy — the
            # counterweight rule (`_reopened`): a false reopen on an idle
            # sibling must not cancel the standing process's own end
            # (CodeRabbit/Bugbot, PR #1780).
            if running_row and restarted(r):
                return False
            if running_row and mtime is not None and mtime > covering(r):
                return False
        if not rows and started_at > max(ended_at or 0.0, *by_pid.values(), 0.0):
            # Departed: the collapsed, unscoped start against EVERY end on
            # file — a late scoped end on a session nothing holds any more
            # is still an end (CodeRabbit/reviewer, PR #1829). The mark check
            # above stays against the unscoped end alone: in the respawn gap
            # the mark is the new turn's and the scoped end is the old
            # process's, and that end must not outrank it there.
            return False
    return True


def is_marked_running(session_id: str) -> bool:
    """Is there a live "a turn just started here" mark on this session?

    A floor under the liveness reading (`routers/tasks.py _live`), never a
    status: a registry that says `busy` is saying the same thing louder, and one
    that says `idle` is not yet entitled to be believed — the row it would flip
    to done belongs to a turn whose process has not finished announcing itself.
    """
    if not session_id:
        return False
    with _cond:
        mark = _marks.get(session_id)
    return mark is not None and mark["until"] > time.time()


def sent_marks() -> dict[str, dict]:
    """Every LIVE sent mark: ``session_id -> {"at", "text", "file"}``.

    The listing's read of this module (`routers/tasks.py` `_collect`/`_row`).
    `is_marked_running` answers the yes/no the liveness rule wants; this answers
    the other half — WHAT was sent, and WHERE — which is what lets a row show
    the words in the same poll that turns its ring on, and lets a send into a
    session with no transcript on disk yet be a row at all.

    A SNAPSHOT, and only of marks that have not run out: the caller is building
    one listing and must not see a mark expire halfway down it. Expired entries
    are left for `_expire_marks` to drop and ANNOUNCE — reaping them here would
    retire a row with no generation bump behind it, and the page would go on
    drawing a send that is over until something else moved.

    `until` and `turn` are deliberately not in the answer: the first is this
    module's own fuse and the second is the client's race token. Neither is a
    fact about the message, and a listing that read them would be deriving
    liveness a second way.
    """
    now = time.time()
    with _cond:
        return {sid: {"at": mark["at"], "text": mark["text"],
                      "file": mark["file"]}
                for sid, mark in _marks.items() if mark["until"] > now}


def wait(since: int, timeout: float = MAX_WAIT_SEC) -> tuple[int, frozenset | None]:
    """Block until the generation passes `since`, or `timeout` elapses.

    Returns ``(generation, keys)``. ``keys`` is the union of every task key that
    changed in generations ``since+1 .. generation`` — empty when the wait
    timed out with nothing new, and **None** when `since` is older than the
    ring remembers (the caller should reload everything).

    A negative `since` is a handshake — "where are we?" — answered at once with
    the current generation and no keys, so a client that has its own listing
    (the Claude page's Recent chats) can start watching without first paying
    for GET /api/tasks."""
    deadline = time.monotonic() + max(0.0, min(timeout, MAX_WAIT_SEC))
    with _cond:
        if since < 0:
            return _generation, frozenset()
        if since > _generation:
            # The client is ahead of us: this process restarted (or was
            # hot-reloaded) and counts from zero again. Its rows may be stale
            # in ways the ring cannot name — reload, don't wait (bugbot #892).
            return _generation, None
        while _generation <= since:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return _generation, frozenset()
            _cond.wait(remaining)
        return _generation, _keys_since(since)


def keys_between(since: int, upto: int) -> frozenset | None:
    """The union of every key changed in generations ``since+1 .. upto`` —
    the window a snapshot built at `upto` can speak for — or None when the
    ring cannot answer it (too old, or a `notify_all` inside it).

    For `/api/tasks/changes` when its snapshot is BEHIND the watcher but
    ahead of the client (routers/tasks.py `_changes_answer`): the answer is
    then the rows of this narrower window, stamped `upto`, and the keys that
    moved after it are asked about again from there."""
    if upto <= since:
        return frozenset()
    with _cond:
        if _changed and _changed[0][0] > since + 1:
            return None
        keys: set[str] = set()
        for gen, changed in _changed:
            if gen <= since or gen > upto:
                continue
            if changed is None:
                return None
            keys |= changed
        return frozenset(keys)


def _keys_since(since: int) -> frozenset | None:
    """The union of every key changed in generations ``since+1 .. now``, or
    None when the window is not one the ring can answer. The caller holds
    `_cond` and has already seen the generation pass `since` — shared by
    `wait` and `wait_async` so the two can never disagree about a window."""
    if _changed and _changed[0][0] > since + 1:
        return None
    keys: set[str] = set()
    for gen, changed in _changed:
        if gen <= since:
            continue
        # A generation that could not name its rows (`notify_all`) makes
        # the whole window a reload: rows the ring never listed are not
        # rows a union can carry.
        if changed is None:
            return None
        keys |= changed
    return frozenset(keys)


async def wait_async(since: int,
                     timeout: float = MAX_WAIT_SEC) -> tuple[int, frozenset | None]:
    """`wait`, for a coroutine: same arguments, same answer, same fast paths —
    but parked on an asyncio future instead of a thread.

    WHY IT EXISTS (2026-10-08). `/api/tasks/changes` was a sync route, so every
    long-poll pinned one of anyio's 40 worker threads for up to 25 s inside
    `wait`; every shell document holds one, and so did every embed pane. A
    coroutine waiting on a future costs nothing but the future, and a client
    that goes away (the WebSocket feed cancels its in-flight requests on
    disconnect) takes its waiter with it instead of leaving a thread to sit the
    timeout out.

    The future is registered UNDER `_cond`, in the same critical section that
    read the generation, and `_bump` takes `_cond` to move it — so a bump can
    never land between "the generation is still `since`" and "I am listed",
    which is the one window a lost wakeup could hide in. A fresh future per
    round: one already resolved cannot be awaited again."""
    deadline = time.monotonic() + max(0.0, min(timeout, MAX_WAIT_SEC))
    loop = asyncio.get_running_loop()
    with _cond:
        if since < 0:
            return _generation, frozenset()
        if since > _generation:
            # The client is ahead of us — see `wait` (bugbot #892).
            return _generation, None
    while True:
        with _cond:
            if since > _generation:
                # Re-checked every round: `reset()` (a restart in tests) drops
                # the generation under a parked waiter and wakes it — it must
                # answer "reload", not re-park until the deadline.
                return _generation, None
            if _generation > since:
                return _generation, _keys_since(since)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return _generation, frozenset()
            waiter = (loop, loop.create_future())
            _async_waiters.append(waiter)
        try:
            await asyncio.wait_for(waiter[1], remaining)
        except asyncio.TimeoutError:
            pass
        finally:
            with _cond:
                try:
                    _async_waiters.remove(waiter)
                except ValueError:
                    pass  # `_bump` already took it off the list


def _wake(fut) -> None:
    # Runs ON the waiter's own loop (via call_soon_threadsafe): a future may
    # only be resolved from its loop's thread, and a waiter that timed out or
    # was cancelled in the meantime is already done.
    if not fut.done():
        fut.set_result(None)


# ----------------------------------------------------------------- the writes

def _bump(keys: set[str] | None) -> None:
    global _generation
    with _cond:
        _generation += 1
        _changed.append((_generation, None if keys is None else frozenset(keys)))
        _cond.notify_all()
        # The coroutine side of the same wakeup (`wait_async`). Taken off the
        # list here: each waiter re-registers per round, so a second bump
        # before it has run must not queue a second wake for it.
        waiters = list(_async_waiters)
        _async_waiters.clear()
    for loop, fut in waiters:
        try:
            loop.call_soon_threadsafe(_wake, fut)
        except RuntimeError:
            pass  # that loop has closed (shutdown, a finished TestClient)


def notify(keys: set[str] | None = None) -> None:
    """Announce a change from outside the watcher — the read/archive/delete
    endpoints call this so the page they were called from (and every other
    window) sees the row flip without waiting for a tick."""
    _bump(set(keys or ()))


def notify_all() -> None:
    """Announce a change that cannot be named row by row — every client
    watching reloads the whole listing (`/api/tasks/changes` answers
    ``full: true``).

    The one caller so far is a FOLDER MOVE (fs_mutate `_fs_rename`,
    current_apps rename): the sessions under it were rewritten on disk to the
    new path, the app-state settle ran through `app_fused_dir.ensure` whose
    result names no ids, and a plain `notify()` — a bump with no keys — is one
    the client treats as "nothing about the rows" and skips, so the Tasks page
    sat on the old paths until its 20 s floor refresh (Akshil, 2026-09-21:
    "cut and paste … took 10–15 seconds"). A full reload is one GET, the same
    one the floor makes, and it lands the instant the move answers."""
    _bump(None)


def mark_running(session_id: str, ttl_sec: float = MARK_TTL_SEC,
                 turn: float | None = None, text: str = "",
                 file: str = "") -> None:
    """Say that a turn just started on this session, and announce it.

    The client calls this the moment it sends (`POST /api/tasks/running`),
    which is earlier than anything Claude Code writes — see the module note. The
    bump is what makes the change-poll wake: without it the ring would be right
    and still a listing behind.

    Re-marking an already-marked session just moves the expiry, so a client that
    says it twice costs one extra bump and nothing else. A NEW mark is a new
    turn, so any stand-down bookkeeping the last one left behind — a
    corroborating `busy` sighting — goes with it; nothing about how the
    previous turn ended is entitled to an opinion about this one
    (test_an_older_turns_row_departing_does_not_retire_a_fresh_mark).

    `turn` (the client's `Date.now()` at send) is compared against
    `_last_idle_turn`: a value that is not strictly newer than the last
    `mark_idle` this session saw is a running POST that lost the race to its
    OWN turn's idle POST (running and idle are independent fetches; nothing
    orders their arrival here) — a stale echo, not a new send, and it is
    dropped whole: no mark, no bump, no touching `_mark_busy_seen`.
    `turn=None` (a caller with nothing to compare, or a test) always proceeds,
    exactly as if `_last_idle_turn` had nothing on file for it.

    Records `turn` in `_mark_turns` — the floor `mark_idle` measures a LATER
    idle call against, so a follow-up turn's mark cannot be retired by an
    idle that names the turn before it.

    `text` is the words that were sent and `file` the target they were sent
    about. Both optional, both purely DESCRIPTIVE — nothing about liveness
    reads them — and both kept only for as long as the mark is (`sent_marks`,
    `_expire_marks`). They are what the Tasks row draws while the transcript is
    still being written, and what places a brand-new chat's placeholder row in
    the right project. `text` is capped at `MARK_TEXT_MAX`; a caller with
    nothing to say passes neither and gets the mark this always was."""
    if not session_id:
        return
    now = time.time()
    with _cond:
        if turn is not None:
            last_idle_turn = _last_idle_turn.get(session_id)
            if last_idle_turn is not None and turn <= last_idle_turn:
                return
        # A RE-MARK WITH NOTHING TO SAY KEEPS WHAT THE LAST ONE SAID. Re-attach,
        # reload and the poll's own "I now know the session id" ping all mark
        # without words on purpose — they are not sends — and the listing is
        # drawing the words the send did carry. Blanking them here would drop
        # the folded message mid-turn and file a placeholder `done` while the
        # turn is still open (bugbot). Only a live mark is inherited from: an
        # expired one described a send that is over.
        prev = _marks.get(session_id)
        if prev is not None and prev["until"] <= now:
            prev = None
        text = str(text or "")[:MARK_TEXT_MAX] or (prev["text"] if prev else "")
        file = str(file or "") or (prev["file"] if prev else "")
        _marks[session_id] = {
            "until": now + max(0.0, ttl_sec),
            "at": prev["at"] if prev and text and text == prev["text"] else now,
            "turn": turn,
            "text": text,
            "file": file,
        }
        if turn is not None:
            _mark_turns[session_id] = turn
        else:
            _mark_turns.pop(session_id, None)
        _mark_busy_seen.discard(session_id)
    _bump({session_id})


def mark_idle(session_id: str, turn: float | None = None) -> None:
    """Say that a turn just ENDED on this session, and announce it.

    The other half of `mark_running` (`POST /api/tasks/idle`): the page that
    sent a turn is also the first to know it landed — the final result, a
    stop, an error — which is sooner than a registry row disappearing and far
    sooner than the mark's own TTL. Retiring the mark here is what makes a
    three-second turn read `done` in about a second instead of wearing a
    running ring for the rest of `MARK_TTL_SEC`; the TTL remains the safety
    net for a page that never gets to call this (closed tab, lost network).

    Everything the mark carried goes with it — the words, the target, the
    corroborating sighting, the client turn — because all of it described THAT
    send and none of it outlives the send (`_marks`).

    Idempotent and announced whether or not a mark was actually standing —
    the caller is reporting a fact about the TURN, not asking whether the
    watcher had an opinion, and a duplicate or late call must cost one bump
    and nothing else, the same contract `mark_running` keeps.

    Records `turn` in `_last_idle_turn` (keeping the newer of the two, in case
    a stale idle call ever arrives out of order itself) so a `mark_running`
    that shows up afterward claiming that turn or an earlier one is recognized
    as the late half of the turn THIS call already closed, not a new one —
    see `mark_running`.

    `turn` is ALSO compared against `_mark_turns`, the reverse of that same
    race: `noteTurnIdle` awaits its seat's `mark_running` POST before firing,
    which delays the stand-down rather than ordering it, so a FOLLOW-UP turn's
    `mark_running` can still land first. Without this check, this call would
    retire that newer mark — a stale idle standing down a turn that has not
    happened yet — and the row would read `done` until the registry (or that
    turn's own eventual `mark_idle`) caught up. A `turn` that is older than the
    mark currently standing is dropped whole for `_marks`/`_mark_busy_seen`
    (the live mark is left exactly as it was); it still updates
    `_last_idle_turn` when it is the newer value there, so a `mark_running`
    later claiming that same stale turn is refused by `mark_running`'s own
    check, and it does not bump — nothing observable changed."""
    if not session_id:
        return
    with _cond:
        if turn is not None:
            mark_turn = _mark_turns.get(session_id)
            if mark_turn is not None and turn < mark_turn:
                prev = _last_idle_turn.get(session_id)
                if prev is None or turn > prev:
                    _last_idle_turn[session_id] = turn
                return
        _marks.pop(session_id, None)
        _mark_turns.pop(session_id, None)
        _mark_busy_seen.discard(session_id)
        if turn is not None:
            prev = _last_idle_turn.get(session_id)
            if prev is None or turn > prev:
                _last_idle_turn[session_id] = turn
    _bump({session_id})


def _pid_known(session_id: str, pid_s: str) -> bool:
    """Has a registry file shown `pid_s` holding `session_id` — now, or before
    the session departed (`_former_pids`)? Caller holds `_cond`. The one
    question `mark_turn_ended`/`mark_turn_started` scope a host's `pid` by:
    a departed process is still THAT process, and its late event must not
    speak for whichever process holds the session now."""
    if not pid_s:
        return False
    if pid_s in _session_pids.get(session_id, ()):
        return True
    return pid_s in _former_pids.get(session_id, ())


def mark_turn_ended(session_id: str, run_id: str = "",
                    at: float | None = None, pid: int | None = None) -> None:
    """The queue manager's own word that this session's TURN just ended —
    `POST /api/tasks/queue/event` (`turn_ended`/`exited`), the session host
    reporting a `result` row it tailed off `out.jsonl`. Sooner and more certain
    than anything this module infers on its own: the registry row can go on
    saying `busy` until Claude Code next rewrites it, and a bare transcript
    tail is still inside `session_liveness`'s window for the closing records
    the CLI has not finished writing.

    Unlike `mark_idle` — the SENDING page's own account of a turn it started,
    racing its own `mark_running` on a client `turn` token — this caller has no
    turn of its own to race: it is reporting a fact about a turn from OUTSIDE
    the send/idle pair entirely.

    `at` is WHEN THE TURN ENDED, not when this HTTP call happened to arrive:
    the session host stamps it the instant it saw the `result` row's edge (or,
    for `exited`, the instant it saw the child gone), and the endpoint
    (`queue_events.py`) forwards it through unchanged. A caller with nothing
    better — a test, or a host old enough to predate this — leaves it `None`
    and gets the arrival time, exactly the old behaviour.

    Bugbot: "ended mark clobbers overlapping turns". A `result` row's own POST
    can lose the race to events that are, in truth, LATER than it — a
    follow-up's `mark_running` landing first, or the registry being rewritten
    `busy` again before this slow HTTP call gets here — because none of them
    share a clock with the arrival order of requests at this process. `at`
    fixes that: it is the one thing every caller agrees on independent of
    delivery order, so ordering by `at` rather than by "whichever call reached
    this function first" is what stops an older turn's ended event from
    retiring a newer turn's mark.

    Two effects, both keyed off `at` rather than `time.time()`:

    * `_ended[session_id]` is stamped to `at` — but NEVER BACKWARDS. An event
      whose `at` is not strictly newer than what is already on file is an
      older or duplicate delivery (the one retry `session_host._send_event`
      can produce, or an `exited` arriving after the `turn_ended` for the same
      edge) and changes nothing at all — no stamp, no mark touched, no bump.
    * the live SENT MARK (`_marks`), if any, is retired only when it describes
      THIS turn or an older one: `mark["at"] <= at`. A mark stamped AFTER `at`
      is a follow-up send that already landed — a fresh `mark_running` for a
      later turn, or a corroborating `busy` sighting recorded before this slow
      event arrived — and popping it would be exactly the bug: the listing
      would read the session idle for the rest of a turn that is still
      running. Left alone, `is_turn_ended` sees it directly
      (`mark["at"] > ended_at`) and answers "not ended" for as long as that
      mark stands, which is the correct outcome without this function having
      to know anything about WHY the mark is newer.

    `run_id` is accepted because the endpoint has it on hand and nothing else
    needs it yet; not stored.

    `pid` is the `claude` process the session host was holding, when it said.
    A pid a registry file has shown on this session (`_session_pids`) gets a
    stamp of its own (`_ended_by_pid`, never backwards per pid), which
    `is_turn_ended` reads as news about THAT process's rows only — a run
    resumed on the same session while an old host idles toward its reap is
    another pid, and its turn is not over. Such an event retires the send
    mark only when its pid is the session's standing row: the mark is the
    standing run's floor, not the other process's. `None` (the stop paths, an
    old host) and a pid that holds no registry file for the session — not the
    pid Claude Code registered (a launcher shim), or one that never got to
    write its file — stamp `_ended`, unscoped. A pid whose file is written but
    not yet read by the watcher is looked up directly (`session_for_pid`).

    Bumps and notifies at once, like `mark_running`/`mark_idle` — but only when
    something actually changed; an ignored older/duplicate event costs no
    generation."""
    if not session_id:
        return
    ended_at = time.time() if at is None else float(at)
    pid_s = "" if pid is None else str(pid)
    with _cond:
        known = _pid_known(session_id, pid_s)
    # A process can have written its registry file before the watcher's next
    # tick has read it (CodeRabbit, PR #1642): ask the file itself before
    # calling the pid unknown. Outside the lock — it can read a file.
    if pid_s and not known and session_for_pid(pid_s) == session_id:
        with _cond:
            _session_pids.setdefault(session_id, set()).add(pid_s)
    with _cond:
        scoped = _pid_known(session_id, pid_s)
        stamps = _ended_by_pid.setdefault(session_id, {}) if scoped else _ended
        key = pid_s if scoped else session_id
        prev_ended = stamps.get(key)
        if prev_ended is not None and ended_at <= prev_ended:
            return  # older or duplicate delivery: a stamp never moves back
        stamps[key] = ended_at
        row = _registry.get(session_id)
        # A SCOPED end retires the mark only when its pid is the standing
        # row's. No row at all is the respawn gap as often as a departure: the
        # mark is the new turn's floor until the new row lands, and a dead
        # process's end is not that turn's (the mark's own TTL still bounds a
        # session that truly died).
        standing = not scoped or (row is not None and str(row.get("pid") or "") == pid_s)
        mark = _marks.get(session_id)
        if standing and mark is not None and mark["at"] <= ended_at:
            # The mark describes this turn (or one before it) — it is over.
            # A NEWER mark (`mark["at"] > ended_at`) is left standing; see the
            # docstring above.
            _marks.pop(session_id, None)
            _mark_turns.pop(session_id, None)
            _mark_busy_seen.discard(session_id)
    _bump({session_id})
    # The browser tabs the chat drove are let go (D1818). Looked up, not
    # imported: only the server process has them. On a thread: it waits for
    # the app's main thread.
    drive = sys.modules.get("fused_render.browser_drive")
    if drive is not None:
        threading.Thread(target=drive.turn_over, args=(session_id,), daemon=True).start()


def mark_turn_started(session_id: str, run_id: str = "",
                      at: float | None = None, pid: int | None = None) -> None:
    """The session host's word that the CLI just OPENED a turn on its own —
    `POST /api/tasks/queue/event` (`turn_started`), the host seeing turn rows
    land after a `result` row on the `out.jsonl` it tails (`_turn_state`).

    THE TURN NOBODY ELSE ANNOUNCES (T329, Akshil, 2026-10-20). A subagent
    hand-back or a task notification is picked up by the CLI itself, on the
    same held-open stdin: no page sent it, so there is no `mark_running`, and
    with background jobs still going the CLI leaves its registry row `busy`
    — the row never gets the rewrite `is_turn_ended` watches for. So the end
    the host reported for the previous turn outranked everything for the whole
    of the next one, and the listing read Done while the chat said Brewing.
    This is the matching fact: the same scoping as `mark_turn_ended` (a pid a
    registry file has shown is that process's own, otherwise the session's),
    the same never-backwards rule, and `is_turn_ended` weighs it against the
    end that would otherwise speak for the row — a start strictly newer than
    that end means the turn is open again.

    A COUNTERWEIGHT ONLY. It cancels an end; it never asserts running on its
    own. `live_from_registry` still needs the row to say `busy`/`shell`, so a
    row the CLI rewrote `idle` reads idle whatever this says: the host's
    reopen rule (`_turn_state`, any non-bookkeeping row after a `result`) has
    misread stray rows before, and a start that could outrank the registry
    would pin such a session In Progress with nothing left to clear it. With
    the registry's say-so required, the worst case is a busy row that stays
    In Progress until the CLI itself writes idle — which it does.

    Fires for every reopen the host sees, a page-sent follow-up included:
    harmless there, the page's mark and the CLI's busy rewrite already carry
    that turn, and the next end lands after this by `at`.

    Touches no send mark: a mark is the sending page's own account of a turn
    it started. `run_id` is accepted for symmetry with `mark_turn_ended` and
    not stored."""
    if not session_id:
        return
    started_at = time.time() if at is None else float(at)
    pid_s = "" if pid is None else str(pid)
    with _cond:
        known = _pid_known(session_id, pid_s)
    if pid_s and not known and session_for_pid(pid_s) == session_id:
        with _cond:
            _session_pids.setdefault(session_id, set()).add(pid_s)
    with _cond:
        scoped = _pid_known(session_id, pid_s)
        stamps = _reopened_by_pid.setdefault(session_id, {}) if scoped else _reopened
        key = pid_s if scoped else session_id
        prev = stamps.get(key)
        if prev is not None and started_at <= prev:
            return  # older or duplicate delivery: a stamp never moves back
        stamps[key] = started_at
    _bump({session_id})


def _expire_marks(now: float) -> set[str]:
    """Session ids whose mark has just run out — CHANGED KEYS, because they are.

    A mark going away is the moment a row stops being running on our say-so, and
    no byte on disk marks it. Announced once: the id is dropped here, so the
    next tick has nothing left to expire. The words and the target it carried go
    with it — which is also what retires a PLACEHOLDER row built out of nothing
    else (`routers/tasks.py` `_collect`): a send whose run died on the spot and
    wrote no transcript leaves no row behind, because nothing happened.

    Also evicts any `_last_idle_turn` entry old enough
    (`_LAST_IDLE_TURN_TTL_SEC`) that nothing still racing against it could
    plausibly arrive — that dict has no other way to shrink (bugbot
    #4019069906): nothing pops an entry outright, since a session can always
    send one more `mark_running` to compare against."""
    with _cond:
        gone = {sid for sid, mark in _marks.items() if mark["until"] <= now}
        for sid in gone:
            del _marks[sid]
            _mark_turns.pop(sid, None)
            _mark_busy_seen.discard(sid)
        stale_cutoff = (now * 1000.0) - (_LAST_IDLE_TURN_TTL_SEC * 1000.0)
        stale = [sid for sid, turn in _last_idle_turn.items() if turn < stale_cutoff]
        for sid in stale:
            del _last_idle_turn[sid]
        # The pids a departed session held are only needed for as long as a
        # late event about one of them can still plausibly arrive.
        former_cutoff = now - _FORMER_PIDS_TTL_SEC
        for sid, pids in list(_former_pids.items()):
            for pid in [pid for pid, at in pids.items() if at < former_cutoff]:
                del pids[pid]
            if pids:
                continue
            del _former_pids[sid]
            # A late event about one of them stamped a per-pid dict on a
            # session that had already departed (`_settle` collapses those
            # only AT departure) — let it go with the pids, unless the
            # session has since come back and the dicts are live again.
            if sid not in _registry:
                _ended_by_pid.pop(sid, None)
                _reopened_by_pid.pop(sid, None)
    return gone


def _note_registry_status(sid: str, status: object) -> None:
    """A registry sighting for `sid` — a fresh reparse, or a departure passing
    `status=None`. Corroborates an active mark when the status is a running
    one (`busy`/`shell`); retires the mark when it is not, but ONLY if a
    running status was already seen for it while THIS mark was alive.

    That qualifier is the whole fix (bugbot #1163's flicker, the opposite
    shape of this one): a registry row that was already `idle`, or gone,
    before the mark existed belongs to the turn before this send and has
    nothing to say about it — only a row this mark can point to and say "that
    was me, and now it isn't" is allowed to stand it down early. Without it,
    `test_an_older_turns_row_departing_does_not_retire_a_fresh_mark` would see
    a brand-new mark wiped out by the PREVIOUS turn's process finally being
    reaped."""
    running = isinstance(status, str) and status in RUNNING_STATUSES
    with _cond:
        if running:
            if sid in _marks:
                _mark_busy_seen.add(sid)
            return
        if sid in _mark_busy_seen:
            _mark_busy_seen.discard(sid)
            _marks.pop(sid, None)
            _mark_turns.pop(sid, None)


# --------------------------------------------------------------- one tick

def _pid_alive(pid) -> bool:
    """Is there a process with this pid? Asked once a second per live session,
    so it must be a syscall, not a subprocess."""
    if not isinstance(pid, int) or pid <= 0:
        return True  # no pid to check: trust the file
    try:
        _platform.probe_pid(pid)
    except ProcessLookupError:
        return False
    except OSError:
        return True  # exists but not ours (EPERM)
    return True


def _wake_schedule() -> None:
    """Tell the scheduler a folder may just have freed.

    THIS IS THE "wake, not wait" half of the queue. This loop already stats the
    live registry and this app's own run dirs once a second, so it learns the
    two events that hand a folder over — a run STOPPED (status left
    RUNNING_STATUSES, the row departed, the pid died) and a permission card
    RAISED or ANSWERED (a run parked on a card holds nothing, so raising frees
    the folder and answering takes it back) — long before the scheduler's own
    30-second timer would. Without the ring the next queued task starts up to
    half a minute after the one in front of it freed the folder, which reads as
    a queue that is not moving.

    A HINT, never a mechanism: `schedule.wake` only shortens the wait, every
    rule about what fires stays in `schedule.tick`, and a ring that finds
    nothing costs one early pass. Imported inside the function because the
    scheduler reaches this module the other way round (through
    `project_queue`), so a module-level import would close the cycle.

    NOT gated on the project-queue flag (Akshil, 2026-09-16): the queue is the
    one-task-per-folder RULE, and this is a sync improvement — the scheduler's
    own per-session hold (a follow-up waiting for the turn in front of it) ends
    on the same event, and before this ring it waited out the 30-second poll
    with the flag off too."""
    try:
        from fused_render import schedule

        schedule.wake()
    except Exception:  # noqa: BLE001 — a watcher must outlive any one bad ring
        pass


def _settle(sid: str) -> dict | None:
    """Re-derive `_registry[sid]` from every live registry file naming the
    session (`_sess_rows`); the row now standing, or None when no file holds it
    any more — and then the session has DEPARTED. Caller holds `_cond`.

    Two files, one session: a running status beats an idle one (the session is
    mid-turn if any process on it is), then the newest rewrite wins.
    `_registry_mtime` follows the row that stands — it is that row's rewrite
    `is_turn_ended` must measure."""
    best = None
    for path, owner in _sess_sids.items():
        if owner != sid or path not in _sess_rows:
            continue
        row, mtime = _sess_rows[path]
        rank = (row.get("status") in RUNNING_STATUSES, mtime)
        if best is None or rank > best[0]:
            best = (rank, row, mtime)
    if best is None:
        _registry.pop(sid, None)
        former = _session_pids.pop(sid, None)
        if former:
            now = time.time()
            _former_pids.setdefault(sid, {}).update({pid: now for pid in former})
        # No process left to tell apart: the newest per-pid end becomes the
        # session's own, unscoped — the departed session's turn stays ended
        # for `_running_now`'s transcript-tail read, as it always did.
        #
        # EVERY pid's end folds — a former pid's late end included: nothing
        # holds the session now, so "ended" is the right answer whichever
        # process said it, and a run whose host died without reporting its
        # own end still reads ended off the one that came before it.
        newest = max((_ended_by_pid.pop(sid, None) or {}).values(), default=None)
        if newest is not None:
            _ended[sid] = max(newest, _ended.get(sid, newest))
        # …but ONLY THE DEPARTING RUN'S OWN STARTS do (CodeRabbit, PR #1829):
        # a former pid's late `turn_started` sits in the same dict
        # (`_pid_known`), and folded here it would outrank the end the run
        # that just departed reported for itself — `is_turn_ended` reading a
        # departed session as reopened, by a process that was gone before the
        # run began. With no pids of its own to go by (a late event on a
        # session already departed), everything folds, as before. The two
        # keep their order for `is_turn_ended`'s row-less read.
        starts = _reopened_by_pid.pop(sid, None) or {}
        if former:
            starts = {pid: at for pid, at in starts.items() if pid in former}
        restart = max(starts.values(), default=None)
        if restart is not None:
            _reopened[sid] = max(restart, _reopened.get(sid, restart))
        _departed[sid] = time.time()
        return None
    _registry[sid] = best[1]
    _registry_mtime[sid] = best[2]
    _departed.pop(sid, None)
    return best[1]


def _depart_path(path: str, keys: set[str]) -> None:
    """One registry file stopped counting (deleted, its pid dead, or it now
    names another session): forget it, and re-settle the session it held. The
    session departs only when no other live file still holds it."""
    with _cond:
        sid = _sess_sids.pop(path, None)
        _sess_rows.pop(path, None)
        if not sid:
            return
        standing = _settle(sid)
    if standing is None:
        _tr_paths.pop(sid, None)
        _tr_sizes.pop(sid, None)
    _note_registry_status(sid, None if standing is None else standing.get("status"))
    keys.add(sid)


def _read_registry() -> set[str]:
    """Reconcile `sessions/*.json` with `_registry`; return the session ids
    whose record appeared, changed, or went away.

    Rings the scheduler once (`_wake_schedule`) when any session STOPPED
    running in this pass — the row went away, the pid died, or the status left
    RUNNING_STATUSES. That transition is what the project queue is waiting for,
    and this is the loop that sees it first."""
    keys: set[str] = set()
    stopped = False
    # Every backend's registry in one pass: the rows are keyed by PATH below,
    # so a Claude pid and a Copilot pid can never collide even when the same
    # number is reused across the two dirs.
    listed: list[str] = []
    for root in _sessions_roots():
        try:
            names = os.listdir(root)
        except OSError:
            continue
        listed.extend(os.path.join(root, name) for name in names)
    seen: set[str] = set()
    for path in listed:
        if not path.endswith(".json"):
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        # mtime AND size: a rewrite inside the filesystem's timestamp
        # granularity still changes what it says.
        mtime = (st.st_mtime_ns, st.st_size)
        seen.add(path)
        if _sess_mtimes.get(path) == mtime:
            # Unchanged file — but a crash or a kill leaves the file behind
            # untouched, so the pid is asked every tick, not only on rewrite
            # (bugbot, PR #892). One kill(pid, 0) per live session. THIS
            # file's pid, not the session's standing row's: that can be
            # another process on the same session (`_sess_rows`).
            held = _sess_rows.get(path)
            if held is not None and not _pid_alive(held[0].get("pid")):
                _depart_path(path, keys)
                stopped = True
            continue
        _sess_mtimes[path] = mtime
        try:
            with open(path, "r", encoding="utf-8") as f:
                row = json.load(f)
        except (OSError, ValueError):
            continue  # half-written: the next rewrite bumps mtime again
        if not isinstance(row, dict):
            continue
        sid = row.get("sessionId")
        if not isinstance(sid, str) or not sid:
            continue
        if not _pid_alive(row.get("pid")):
            # A crashed claude leaves its file behind; a dead pid is not a
            # live session, and must not paint a running badge forever. The
            # mtime stays recorded so the file is not re-read every tick.
            if _sess_sids.get(path):
                _depart_path(path, keys)
                stopped = True
            continue
        old_sid = _sess_sids.get(path)
        if old_sid and old_sid != sid:
            _depart_path(path, keys)
            stopped = True
        with _cond:
            was = (_registry.get(sid) or {}).get("status")
        # THE FILE'S OWN mtime, not `time.time()`: `is_turn_ended` compares
        # it against a `mark_turn_ended` stamp to tell a genuine REWRITE from
        # the same stale row being re-parsed after an unrelated file elsewhere
        # changed — this branch only runs when `_sess_mtimes` above already
        # proved the file moved.
        with _cond:
            _sess_sids[path] = sid
            _sess_rows[path] = (row, st.st_mtime)
            if row.get("pid"):
                _session_pids.setdefault(sid, set()).add(str(row["pid"]))
            standing = _settle(sid)
            # A row busy strictly after `_ended[sid]` — or after its own
            # pid's stamp — is the resurrection `is_turn_ended` watches for: a
            # genuinely later turn on the same session. That stamp's job is
            # done; drop it here rather than leave it for `is_turn_ended` to
            # keep discounting on every future read.
            if row.get("status") in RUNNING_STATUSES:
                ended_at = _ended.get(sid)
                if ended_at is not None and st.st_mtime > ended_at:
                    del _ended[sid]
                stamps = _ended_by_pid.get(sid, {})
                pid_s = str(row.get("pid") or "")
                if pid_s in stamps and st.st_mtime > stamps[pid_s]:
                    del stamps[pid_s]
        status = (standing or {}).get("status")
        _note_registry_status(sid, status)
        keys.add(sid)
        # busy/shell -> anything else: the turn ended, and whatever was queued
        # behind that folder can go now. `waiting` counts as stopped on purpose
        # — a run parked on a card holds nothing (project_queue.holders).
        if was in RUNNING_STATUSES and status not in RUNNING_STATUSES:
            stopped = True
    for path in list(_sess_mtimes):
        if path in seen:
            continue
        _sess_mtimes.pop(path, None)
        if _sess_sids.get(path):
            _depart_path(path, keys)
            stopped = True
    if stopped:
        _wake_schedule()
    # Corroboration is invited every tick, not only when the file itself
    # changed: a mark set against an ALREADY-busy row that never rewrites
    # again must still count as seen once, or its eventual departure would
    # read as the untouched-turn-before case
    # (test_an_older_turns_row_departing_does_not_retire_a_fresh_mark) instead
    # of what it actually is — a row this mark can rightly be stood down by.
    with _cond:
        marked_sids = list(_marks)
    for sid in marked_sids:
        with _cond:
            row = _registry.get(sid)
        if row is not None:
            _note_registry_status(sid, row.get("status"))
    return keys


def _read_live_transcripts() -> set[str]:
    """Session ids whose transcript grew — checked only for sessions a running
    `claude` holds, which is the only kind that can grow."""
    keys: set[str] = set()
    with _cond:
        registered = sorted(_registry)
    for sid in registered:
        path = _tr_paths.get(sid)
        if not path or not os.path.exists(path):
            # Root by root through `tasks_store`'s list rather than letting
            # `transcript_path` walk its own: the tests patch
            # `tasks_store.PROJECTS_DIR`, and this is the module they patch
            # it for.
            path = next((p for _b, root in tasks_store.projects_roots()
                         for p in [session_liveness.transcript_path(sid, root)]
                         if p), "")
            if not path:
                continue
            _tr_paths[sid] = path
        try:
            size = os.path.getsize(path)
        except OSError:
            continue
        last = _tr_sizes.get(sid)
        _tr_sizes[sid] = size
        if last is None:
            # First sight of this transcript. News if it was born under a
            # session we are already watching (the first turn just landed); a
            # baseline otherwise.
            if _primed:
                keys.add(sid)
            continue
        if size != last:
            keys.add(sid)
    return keys


def _read_permission_cards() -> set[str]:
    """Session ids whose live run just RAISED or ANSWERED a permission card.

    THE ONE NEEDS-ATTENTION FACT NOTHING ELSE ANNOUNCES. `_status` reads
    `needs_attention` off `_parked_runs()` — a scan of the runs tree for cards
    with no decision — so the lane is correct on every listing and up to a full
    poll late in arriving, which for the one status that means "a person has to
    come and do something" is the worst possible latency.

    It has to be watched from HERE, and that is not a style choice. The card is
    WRITTEN by `permission_server.py`, an MCP server the CLI spawns, and it is
    ANSWERED by `agent._decide`, which runs in the executor's subprocess
    (`executor._run_python` — the claude agent is deliberately not on the
    in-process allowlist). Neither is this process, neither may import
    `fused_render` at all (SPEC PY-15 / D166), so neither can call `notify`.
    What both DO is write a file into the run's `perm/` directory, and this
    process can see that for the price of one `stat`.

    So: the newest `PERM_SCAN_LIMIT` run dirs, one stat each, and a session id
    only for the handful whose directory actually moved. A run's FIRST sighting
    is a baseline and announces nothing — `_start` creates `perm/` empty before
    the CLI can raise anything, so the baseline always lands first, and treating
    a new run dir as news would ring on every spawn for a card that does not
    exist.

    Best-effort throughout, like every other read in this module: no agent
    module, no runs tree, an unreadable meta — all mean "no news", never a dead
    watcher.
    """
    try:
        from fused_render.server.routers import tasks as tasks_router

        agent = tasks_router._agent_module()
        if agent is None:
            return set()
        runs = agent.RUNS
        perm_dir_of = agent._perm_dir
        names = sorted(os.listdir(runs), reverse=True)[:PERM_SCAN_LIMIT]
    except Exception:  # noqa: BLE001 — a watcher must outlive a bad scan
        return set()
    keys: set[str] = set()
    seen: set[str] = set()
    for name in names:
        run_dir = os.path.join(runs, name)
        seen.add(run_dir)
        # The stamp is THE FILES, not the directory: a directory's mtime is not
        # a portable signal (a rewrite in place leaves it alone, and two writes
        # inside its granularity read as one), and a perm/ dir holds a handful
        # of small files at most — a card and its answer per prompt.
        perm_dir = perm_dir_of(run_dir)
        try:
            names_in = os.listdir(perm_dir)
        except OSError:
            continue  # no card directory: this run has never been carded
        files = []
        for entry in names_in:
            try:
                st = os.stat(os.path.join(perm_dir, entry))
            except OSError:
                continue
            files.append((entry, st.st_mtime_ns, st.st_size))
        stamp = tuple(sorted(files))
        last = _perm_stamps.get(run_dir)
        _perm_stamps[run_dir] = stamp
        if last is None or last == stamp:
            continue  # baseline, or nothing moved
        try:
            with open(os.path.join(run_dir, "meta.json"), encoding="utf-8") as fh:
                meta = json.load(fh)
            if not isinstance(meta, dict):
                continue
            keys |= {sid for sid in tasks_router._run_sessions(agent, run_dir, meta)
                     if sid}
        except Exception:  # noqa: BLE001 — one unreadable run, not a dead tick
            logger.debug("could not name the session behind a permission card "
                         "in %s", run_dir, exc_info=True)
    for run_dir in [d for d in _perm_stamps if d not in seen]:
        # Out of the window the listing itself looks at, so nothing it does can
        # be a row any more. Dropped rather than remembered for ever — this dict
        # would otherwise keep one tuple per run dir the machine has ever made.
        del _perm_stamps[run_dir]
    return keys


def watch_background(runs: dict) -> None:
    """Replace the set of runs `tick` stats for background-work news.

    `runs` is `{run_dir: (bytes of out.jsonl the listing parsed, {session
    ids})}` — `routers/tasks.py _hosted_runs`' pending half, handed over by
    every listing build. A run already watched keeps the size this module last
    saw (news it has already rung is not news again); a new one starts from the
    size the listing read, so a row that changed between that read and this
    call still rings."""
    global _bg_runs
    fresh: dict[str, tuple] = {}
    with _cond:
        for run_dir, (size, sids) in list(runs.items())[:BG_WATCH_LIMIT]:
            held = _bg_runs.get(run_dir)
            fresh[run_dir] = (held[0] if held else size, frozenset(sids))
        _bg_runs = fresh


def _read_background_runs() -> set[str]:
    """Session ids whose run is holding background work and whose `out.jsonl`
    just gained a `background_tasks_changed` row.

    THE ONE CHANGE TO THAT WORK NOTHING ELSE ANNOUNCES. A row whose reply has
    ended with a `run_in_background` Bash (or a background Agent, or a Monitor)
    still going carries `background_jobs` (`routers/tasks.py
    _hosted_runs`), and the registry has ALREADY flipped to idle by then — so
    when the CLI writes the row that empties that list and stays idle (a task
    killed, or one that finished with nothing to wake the model for), no
    registry rewrite and no transcript growth says so. The host writes that row
    into `out.jsonl`, so the watch is one `stat` per run, and on growth a read
    of the NEW bytes only, ringing just when they hold the row that changes the
    answer. A background Agent streams its own rows into the same file every
    second; those are not news and must not cost a rebuild each."""
    with _cond:
        watched = dict(_bg_runs)
    keys: set[str] = set()
    for run_dir, (seen, sids) in watched.items():
        path = os.path.join(run_dir, "out.jsonl")
        try:
            size = os.path.getsize(path)
        except OSError:
            size = None
        if size == seen:
            continue
        news = True
        if size is not None and seen is not None and seen < size <= seen + BG_READ_MAX:
            # Back up by the marker's length, so a row split across two
            # ticks' reads is still seen whole by the second.
            start = max(0, seen - len(_BG_MARKER))
            try:
                with open(path, "rb") as fh:
                    fh.seek(start)
                    news = _BG_MARKER in fh.read(size - start)
            except OSError:
                news = True
        if news:
            keys |= sids
        with _cond:
            if run_dir in _bg_runs:
                _bg_runs[run_dir] = (size, sids)
    return keys


# (mtime_ns, size) of each shared store last seen, keyed by path. These are
# edited by OTHER processes — the machine-duties leader's scheduler writes the
# schedule store and the queue index for every app on the machine — and a lean
# page long-polls THIS process, which would otherwise never hear about them.
_store_stamps: dict[str, tuple[int, int] | None] = {}


def _store_paths() -> list[str]:
    # Deferred: both modules reach back into this one.
    from fused_render import queue_manager, schedule

    return [schedule.store_path(),
            os.path.join(tasks_store.duties_dir(), queue_manager.INDEX_FILE)]


#: Per-path content signature of the stores whose file also changes for reasons
#: that carry no news (see `_content_signature`); None when it could not be read.
_store_sigs: dict[str, str | None] = {}


def _content_signature(path: str) -> str | None:
    """A digest of the schedule store with the `watcher_at` heartbeat left out.

    The watching process rewrites that one field every 30 s for as long as a
    turn runs, which moves the file's mtime without telling a page anything;
    treating it as an edit sent every process's long-poll a full reload twice
    a minute. None means "could not tell" and the caller falls back to calling
    the stat change real."""
    import hashlib
    import json

    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        rows = data.get("entries") if isinstance(data, dict) else None
        if isinstance(rows, list):
            data = {**data, "entries": [
                {k: v for k, v in e.items() if k != "watcher_at"}
                if isinstance(e, dict) else e for e in rows]}
        blob = json.dumps(data, sort_keys=True, default=str)
    except (OSError, ValueError, AttributeError):
        return None
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()


def _read_store_files() -> bool:
    """Did any shared store change on disk since the last pass? Both are
    replaced atomically, so a change always shows as a new mtime or size. The
    edit cannot be named row by row from here, so the caller announces a full
    reload. The schedule store's heartbeat-only rewrites do not count."""
    from fused_render import schedule

    changed = False
    for path in _store_paths():
        try:
            st = os.stat(path)
            stamp = (st.st_mtime_ns, st.st_size)
        except OSError:
            stamp = None
        if path in _store_stamps and _store_stamps[path] != stamp:
            if path == schedule.store_path() and stamp is not None:
                sig = _content_signature(path)
                if sig is None or sig != _store_sigs.get(path):
                    changed = True
                _store_sigs[path] = sig
            else:
                changed = True
        elif path == schedule.store_path() and path not in _store_sigs and stamp is not None:
            _store_sigs[path] = _content_signature(path)
        _store_stamps[path] = stamp
    return changed


def tick() -> set[str]:
    """One pass over the registry, the transcripts it names, the permission
    cards this app's own runs have raised or had answered, and the marks that
    have run out. Bumps the generation if anything moved and returns the
    affected task keys. The first call is a baseline and announces nothing —
    the page's first full listing already has it all."""
    global _primed
    keys = _read_registry()
    keys |= _read_live_transcripts()
    # A card can only be raised by a run that is alive, and a live run is either
    # in the registry or still inside its send mark — so an idle server, with
    # neither, skips the runs-tree scan altogether. The runs tree is never
    # pruned and grows for the life of the machine; paying a listdir of it once
    # a second for nothing was the wrong default (regression review).
    with _cond:
        anything_live = bool(_registry) or bool(_marks)
    if anything_live:
        card_keys = _read_permission_cards()
        keys |= card_keys
        if card_keys:
            # A card is the OTHER way a folder changes hands, and until now the
            # only one nothing rang for: raising it parks the run (the folder is
            # free — `project_queue.holders` does not count a `waiting` run),
            # answering it takes the folder back. Akshil's QA, 2026-09-16: a task
            # queued behind a blocked one waited out the scheduler's 30-second
            # poll. One ring per tick, and never on the priming pass — a run's
            # first sighting is a baseline that names nobody, so `card_keys` is
            # empty there.
            _wake_schedule()
    # Unconditional: a handful of stats at most, and empty unless a listing
    # found a run holding background work.
    keys |= _read_background_runs()
    # LAST, so a mark whose registry row arrived in the same tick is retired
    # against a listing that already knows better. The row does not flicker
    # either way — `_live` reads `busy` over a mark — but the announcement
    # belongs after the fact that replaces it.
    keys |= _expire_marks(time.time())
    stores_moved = _read_store_files()
    if not _primed:
        _primed = True
        return set()
    if stores_moved:
        # One full reload covers `keys` too, and a tick bumps at most once.
        _bump(None)
        return keys
    if keys:
        _bump(keys)
    return keys


# ------------------------------------------------------------------ the loop

def _loop() -> None:
    while True:
        try:
            tick()
        except Exception:  # noqa: BLE001 — a watcher must outlive any one bad tick
            pass
        time.sleep(TICK_SEC)


def start() -> None:
    """Start the watcher thread, once per process. From the app's startup
    event, never from create_app — tests build apps without lifespan and must
    not spawn a thread that reads the developer's real ~/.claude.

    Two near-simultaneous first callers (e.g. two requests landing together
    under `lean`, which calls this on every request) must not both pass the
    `_started` check and each spawn a watcher thread — `_start_lock` guards
    only the check-then-set so that whichever caller wins publishes
    `_started = True` before the other's check runs. `tick()` and the thread
    spawn stay OUTSIDE the lock: they only need to happen once, which the
    guard above already ensures, and keeping them out means a slow first
    `tick()` never blocks a second caller from returning promptly."""
    global _started
    with _start_lock:
        if _started:
            return
        _started = True
    try:
        tick()  # prime synchronously so the first request has the registry
    except Exception:  # noqa: BLE001
        pass
    threading.Thread(target=_loop, daemon=True, name="fused-tasks-watch").start()


def reset() -> None:
    """Forget everything. For tests."""
    global _generation, _primed
    with _cond:
        _generation = 0
        _changed.clear()
        _registry.clear()
        _departed.clear()
        _registry_mtime.clear()
        _ended.clear()
        _ended_by_pid.clear()
        _reopened.clear()
        _reopened_by_pid.clear()
        _marks.clear()
        _mark_turns.clear()
        _mark_busy_seen.clear()
        _last_idle_turn.clear()
        _bg_runs.clear()
        # Wake, not just drop: a parked wait_async would otherwise sleep out
        # its full deadline against a generation that just went back to 0.
        waiters = list(_async_waiters)
        _async_waiters.clear()
    for loop, fut in waiters:
        try:
            loop.call_soon_threadsafe(_wake, fut)
        except RuntimeError:
            pass  # that loop has closed (shutdown, a finished TestClient)
    _primed = False
    _sess_mtimes.clear()
    _sess_sids.clear()
    _sess_rows.clear()
    _session_pids.clear()
    _former_pids.clear()
    _tr_paths.clear()
    _tr_sizes.clear()
    _perm_stamps.clear()
    _store_stamps.clear()
    _store_sigs.clear()
