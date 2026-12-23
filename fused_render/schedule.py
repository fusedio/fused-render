"""Scheduled Claude messages: a durable list of "send this prompt to this
target at this time", plus the loop that sends them.

The app already knows how to start a detached Claude Code session from the
server process (`claude_spawn`). What it had no way to say was *later*. This
module is that word, and it is deliberately the whole of it: the schedule lives
here, the firing decision lives here, and the only thing the OS is asked for is
to have the app running (`schedule_wake`).

**Why the app owns the send rather than cron/launchd owning it.** An external
scheduler can run `claude -p` perfectly well — and would run it in a different
world. `supervisor/paths.py:child_environment` injects some twenty variables
into every child the app spawns (state dir, cache dirs, the bundled
uv, `TMPDIR`, and the `CLAUDE_CONFIG_DIR` passthrough that a relocation once
broke), and `_plugin_argv` hands the session fused-render's skills only when
that env contract is present. A crontab line reproduces none of it, so the
scheduled turn silently becomes a different install: other state dir, no
skills. On macOS it is worse than different — D72's TCC finding is that a
process which is not the app does not inherit the app's Documents/Desktop
grants, so a cron-launched turn touching ~/Documents raises a consent prompt
with nobody present to answer it, and the credentials it needs live in the login
Keychain of a GUI session it is not in. Firing from inside the server process
makes a scheduled turn environmentally identical to one the user typed.

**What that costs, stated plainly: nothing fires while the app is not running.**
That is the trade this design accepts, and the two mechanisms below are what
make it survivable rather than silent:

* **Wall-clock, not tick-counting.** Every tick asks "what is due *now*",
  comparing stored timestamps against the clock. Nothing counts elapsed ticks,
  so a laptop that slept through a due time fires on the tick after it wakes,
  and an app that was quit fires on the tick after it next starts. Catch-up
  is not a feature here; it is what the absence of tick-counting gets for free.
* **A QUEUE, rather than a bound on how late is still worth sending.** This is
  the part that changed, and the old reasoning is worth keeping visible because
  the new rule is an answer to it rather than a denial of it. The bound existed
  because unbounded catch-up is its own bug: a message meant for Tuesday's 9am
  standup, fired unattended on Friday afternoon against a repo that has moved
  on, is worse than one that never fired. The default was a day; past it an
  entry became `missed` — visible, never sent.

  What that got wrong is *who decides*. A day is a guess about the user's
  habits made by a constant, and the user was never asked. So the decision moved
  to them: missed work is **queued** and runs when the app next opens, and the
  queue is a surface with cancel-each and cancel-all on it (`queue`,
  `cancel_queued`, and the popover the shell raises from them). Silently
  discarding a message is no longer something this module does on its own.

  Three rules make that safe rather than reckless, and each is load-bearing:

  1. **One-offs are unbounded, because an unsent one-shot is GONE.** Ten
     one-offs missed over two weeks all fire on open. `max_late_seconds()`
     therefore answers `None` by default — no bound. An operator who sets
     `FUSED_RENDER_SCHEDULE_MAX_LATE` explicitly still gets one, and it still
     produces `missed` exactly as before; the env var is the escape hatch for
     an install that wants the old shape.
  2. **Recurring occurrences COALESCE — only the latest missed run is sent**
     (`_coalesce`). The surviving half of the old 120-second occurrence bound:
     replaying a week of "daily at 9am" into one thread is not what the words
     meant, and the next run is already coming. The dropped runs are counted
     and reported on the survivor (`skipped`, `skipped_note`) rather than
     vanishing.
  3. **Scheduling into the past is allowed** and is recorded with the due time
     the user picked, so history reads truthfully. Because the queue runs in
     due order, a due time in the past sorts ahead of everything later — it is
     at the head of the queue and goes on the next tick. **A REPEAT anchored in
     the past reads the same way**: the LATEST slot at or before now is
     materialized once and goes immediately, the slots before it never happen,
     and the series then continues from now (`_catch_up_base`). That is rule (2)
     arrived at from the other side, and it is literally the same walk.

  Nothing here counts ticks either: coalescing walks the recurrence with
  wall-clock arithmetic, asking "which occurrences lie between this entry's due
  time and now", and never "how many ticks did we miss".

**The claim-before-spawn order matters.** An entry is written `sending` BEFORE
the helper is spawned, not after. If the process dies mid-spawn the entry is
`sending`, not `pending`, so the next boot does not send it again — a stuck
entry that a sweep later reports as interrupted. That is the safe direction to
fail: an unsent message is a disappointment, a message sent five times over five
crash-restarts is an agent running unattended five times.

**Permission mode.** A scheduled turn has no page attached, so it inherits the
apps API's problem (see `_SCHEDULED_PERMISSION_MODE`) and its answer, with one
extra wrinkle: the apps API's session is one the user is about to look at, and
this one is by definition unattended. The mode is therefore per-entry and
recorded with the entry, so "auto" is a choice made per message rather than a
property of scheduling.

**Nobody is looking when any of this happens**, which is the premise of the
feature and therefore the premise of its reporting: a row on a page the user has
to think to visit is not how they should learn that last night's message failed.
Two surfaces close that, and the block above `_JOB_PREFIX` is where they are
explained — a live job row (what is it doing, including "parked on a permission
card") and an event log the shell toasts (what happened while I was away).

No import of anything under `fused_render.server` — the router imports this
module; keep it acyclic.
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone

from fused_render import _platform
from fused_render._view_url_codec import canonical_fs_path
from fused_render import (_startonce, claude_remote, claude_spawn, cron, recur,
                          session_cap, tasks_store)
from fused_render.shell import storage

logger = logging.getLogger(__name__)

# The store. Branch-aware via storage.home_dir(), so a dev checkout on a branch
# ref never fires the baseline install's messages (its own dir, its own list).
_STORE_NAME = "scheduled_messages.json"

# ---------------------------------------------------------------- the states
#
# `pending` is the only state the loop acts on, and `sending` is the only
# non-terminal one it can leave behind (see the claim-before-spawn note above).
PENDING = "pending"
SENDING = "sending"
SENT = "sent"
MISSED = "missed"
ERROR = "error"
CANCELLED = "cancelled"
# A recurring TEMPLATE, not a message: never claimed, never sent. Each tick
# materializes its next run as an ordinary `pending` occurrence (carrying
# `template_id`), so everything downstream — claiming, job rows, events, the
# watcher — only ever handles one-shots. See `_materialize`.
#
# TWO kinds of template share this state, and deliberately so: a cron one
# (`repeats`, a 5-field line) and a structured one (`rule` + `anchor` + `made`,
# see recur.py). Everything between the template and the send is identical for
# both — only "when is the next one" differs, which is `_next_template_due` and
# nothing else. A third state for the new kind would have made every consumer
# (the listing's live/handled split, cancel's cascade, restore's guard, the
# router's projection) grow a second branch to say the same thing twice.
RECURRING = "recurring"
STATES = (PENDING, SENDING, SENT, MISSED, ERROR, CANCELLED, RECURRING)

# How often the loop looks. A scheduled message is a minute-granularity promise
# at best (the user picks a wall-clock time, not a deadline), and a tick is one
# small JSON read, so this is chosen for "fires close enough to the stated
# minute" rather than for precision.
POLL_INTERVAL_S = 30

# How late an overdue message may still be sent. **None means no bound**, which
# is the default: a missed one-off is queued and runs when the app next opens,
# however old (see the module docstring). It was 24h, and the env var — which
# still works, and still produces `missed` past its value — is what an install
# that wants the old shape sets. "A day" was always a judgement about the user's
# habits rather than a fact, and the queue is where that judgement now lives.
_DEFAULT_MAX_LATE_S: int | None = None
_MAX_LATE_ENV = "FUSED_RENDER_SCHEDULE_MAX_LATE"

# How many occurrences `_coalesce` will walk past in one pass before giving up
# and firing what it has reached.
#
# A bound on WORK, not on lateness — nothing here decides whether a message is
# too old, only how long one sweep may spend catching a recurrence up. An app
# closed for a year with an every-minute rule is half a million steps of
# recurrence arithmetic on the tick that reopens it, and the tick thread is the
# one that also fires everything else due. Hitting the cap costs only precision
# in the REPORT: the survivor fires at the occurrence the walk reached rather
# than at the very latest one, and `_materialize` still puts the successor ahead
# of `now`, so no backlog is left behind either way.
_COALESCE_MAX_STEPS = 20000

# How long an entry may sit in `sending` before a sweep calls it interrupted.
# Generously past the helper's own 60s timeout: the window this covers is the
# process dying between the claim and the result, not a slow spawn.
_SENDING_STUCK_S = 300

# Mode the scheduled session runs in when the caller names none. Same reasoning
# as the apps API's `_APP_SESSION_PERMISSION_MODE`: nobody is polling `decide`,
# so under the strict default ("prompt") the first tool call parks a request in
# the run's perm/ dir and blocks until PERMISSION_WAIT expires and the server
# denies it — a message that "sent" and did nothing. "auto" lets the CLI's own
# classifier approve what it judges safe and park the rest, which is the most a
# turn nobody is watching can honestly be given.
_SCHEDULED_PERMISSION_MODE = "auto"

# The modes agent.py accepts — the same four, in the same spelling. Hardcoded
# rather than imported, because importing means loading the template backend (a
# module-level `exec_module`) on every validation.
#
# Copying it is only safe because a TEST holds the copies together
# (test_claude_schedule_pill.py, the technique agent.py's own SWITCHABLE_MODES
# comment names). The first version of this line omitted `acceptEdits` while its
# comment called the list four words long, and the failure mode is worth
# recording: `_start` re-validating downstream means drift can never buy a
# scheduled turn MORE auto-approval than the template offers — but it can do the
# opposite, and did. A composer sitting on `acceptEdits` had its schedule refused
# with "expected one of (...)", naming a mode the user had never chosen.
PERMISSION_MODES = ("prompt", "auto", "acceptEdits", "plan", "risky")
# Least permissive first: what an unattended retry may never rise above (D1717).
_MODE_RANK = ("plan", "prompt", "risky", "acceptEdits", "auto")


def least_permissive(*modes: str) -> str:
    """The least permissive of the known modes given ("" when none is known):
    a background retry runs on the chat's own mode, never one above it and
    never above the scheduler's default (D1717)."""
    from fused_render.agent_backends import roots
    known = [m for m in map(roots.canonical_permission_mode, modes) if m in _MODE_RANK]
    return min(known, key=_MODE_RANK.index) if known else ""

# ------------------------------------------------------------------ reporting
#
# A scheduled message is the one kind of work in this app that NOBODY is looking
# at when it happens — that is its whole premise — so the two surfaces below are
# not decoration, they are the only way a user finds out what it did.
#
#   the JOB REGISTRY (jobs.py, D244) answers "what is it doing right now": one
#     `task` row per send, live in the shell's download manager from anywhere in
#     the app, carrying the turn's phase and — the one worth having — whether it
#     is parked on a permission card nobody has answered.
#   the EVENT LOG below answers "what happened while I was away": an
#     append-only, monotonically-ided log the shell polls and turns into toasts,
#     a bounded, polled log.
#
# Both are best-effort and neither is authoritative: the store is the record.

# `sys:` marks a job this process owns, which is what lets the manager's ✕ be a
# real cancel rather than a request (jobs.OWNER_SERVER). One id per entry, so a
# re-report after a server restart re-attaches to the same row.
_JOB_PREFIX = "sys:schedule:"

# Bounded: this is a running narration for the UI to
# toast, not history. The store holds every entry's outcome durably.
_EVENTS_MAX = 100

# What the shell narrates. `started`/`done` are suppressible info notifications
# — seen once already if the run's own target
# was open when it happened, never lost if it wasn't. `failed`/`missed` are
# errors that always notify and always stay in the panel.
#
# THERE IS NO EVENT FOR A RUN PARKED ON A CARD (Akshil, 2026-09-03). One was
# added on this branch and taken straight back out: a toast for it interrupted
# the reader for something the Tasks page already says on its own — the row
# wears the Needs attention ring and sorts to the top of the list, which is
# where somebody goes to act on it anyway. This log is for what happened while
# nobody was looking, and a run that is still going has not happened yet.
#
# `started` is not "parked on a card" — it is the moment a scheduled run leaves
# the queue and actually spawns, which the Akshil note never addressed (that
# note is about a run sitting IN NEEDS-ATTENTION, not one just beginning).
# §5 wants it: an unattended run's "your message went out" is only reachable
# through this log, since a live tail is the only other place it shows.
EVENT_STARTED = "started"
EVENT_DONE = "done"
EVENT_FAILED = "failed"
EVENT_MISSED = "missed"
EVENT_KINDS = (EVENT_STARTED, EVENT_DONE, EVENT_FAILED, EVENT_MISSED)

_events: list[dict] = []
_event_seq = 0
# The highest event id a client has confirmed it narrated. **Server-side on
# purpose**, and the correction to the first shape of this feature, which copied
# a "first successful poll is a silent baseline" rule.
#
# That rule is exactly wrong here: a baseline only ever swallows a previous
# session's log, whereas THIS log's most
# important events — the `missed` verdicts from the catch-up pass — are emitted
# by the loop's first tick, which lands well before the shell has loaded. A
# client-side baseline therefore marked them seen and never said a word, which is
# the precise failure the log was added to prevent.
#
# So the client narrates everything it is given and confirms what it narrated;
# the server is what remembers, which also makes a reload silent for free. The
# mark is in memory next to the ring it indexes: both describe THIS run of the
# app, and the durable record of every outcome is the store.
_delivered = 0
_events_lock = threading.Lock()

# Serialises the read-modify-write of the store. `storage.write_json` is atomic
# per write (temp + os.replace) but the store is read-modify-written from the
# loop thread, the request thread, and the recording threads, and last-write-wins
# across THOSE would drop a cancel or resurrect a fired entry.
_lock = threading.RLock()

# The same read-modify-write, across PROCESSES. `_lock` only serialises threads
# of one process, but several `fused-render open` processes (and `serve`) share
# one store, and only the machine-duties leader ticks: a non-leader's cancel
# racing the leader's claim would be overwritten by whichever wrote last with a
# snapshot taken before the other's change — a cancelled message that still
# fires. Every RMW therefore runs under `_store_lock()`, which takes `_lock`
# first and a sibling flock on the store second (never the reverse), and
# RE-READS inside it. `flock` is not reentrant, so nesting is counted: the depth
# is only touched while `_lock` is held, i.e. by one thread at a time.
_store_depth = 0


@contextlib.contextmanager
def _store_lock():
    global _store_depth
    with _lock:
        if _store_depth:
            _store_depth += 1
            try:
                yield
            finally:
                _store_depth -= 1
            return
        with tasks_store.locked_path(store_path() + ".lock"):
            _store_depth = 1
            try:
                yield
            finally:
                _store_depth = 0

# Serialises the wake stub's launchctl pair. Separate from `_lock` because
# `_sync_wake` must not hold the store lock across two subprocesses; see there for
# why it also has to RE-READ rather than take a snapshot from its caller.
# Lock order is `_wake_lock` then `_lock`, never the reverse.
_wake_lock = threading.Lock()

# Entry ids whose turn THIS process is watching.
#
# The store cannot answer that question, and that is the whole reason this exists:
# `sent` with no `turn` is what a LIVE turn looks like and equally what one
# abandoned by a killed process looks like. Only the difference decides whether the
# sweep should close the entry, and only a live process knows it.
_watched: set[str] = set()
_watched_lock = threading.Lock()

_starter = _startonce.StartOnceThread()

# THE LOOP'S DOORBELL — how work that is due NOW gets sent now.
#
# The loop used to `time.sleep(POLL_INTERVAL_S)`, which is right for asking
# "what came due while I was asleep" and wrong for the one case the user
# actually watches: scheduling something for a time that has already passed, or
# restoring a skipped run whose time has gone. Those are due the instant they
# are stored, and the tick that would send them was up to 30 seconds away —
# then the Tasks page's own poll (10-30s) on top of that. A message asked for
# NOW sat reading "Upcoming" for the best part of a minute with nothing
# happening, which is indistinguishable from a scheduler that is not running.
#
# So a mutation that stores past-due work rings this, and the loop wakes. It is
# a HINT AND NEVER A MECHANISM: every rule about what fires stays in `tick`,
# which still runs on its own timer, so a missed ring costs latency and nothing
# else. That is what makes it safe to ring from a request thread (`Event.set`
# is atomic and idempotent), and why the loop clears the flag AFTER waking
# rather than before ticking — a ring that lands mid-tick then wakes the pass
# after it, instead of being swallowed by the pass that was already running
# when it arrived.
_wake = threading.Event()


def _soon_pending(entries: list[dict], now: datetime) -> list[float]:
    """Seconds-from-now for every PENDING entry due inside the poll window but
    not yet due — `_claim_due`'s job stops at `<= now`. Shared by `_ring`
    (arms a timer without waiting on `tick` to run at all) and by `tick`
    itself, which folds this into its own end-of-pass `_rearm` call: `_rearm`
    owns one timer for the whole module, and without this a soon-due entry
    `_ring` armed a timer for could be silently cancelled by `tick`'s own
    end-of-pass rearm (for holds that end on a clock), which replaces
    whatever `_ring` set, knowing nothing about it (Bugbot, 2026-09-16)."""
    soon: list[float] = []
    for entry in entries:
        if entry.get("state") != PENDING:
            continue
        try:
            ahead = (parse_due(entry.get("due")) - now).total_seconds()
        except ValueError:
            continue
        if 0 < ahead < POLL_INTERVAL_S:
            soon.append(ahead)
    return soon


def _ring(entries: list[dict] | None = None, now: datetime | None = None) -> bool:
    """Wake the loop if anything in `entries` is pending and already due.

    Reads the store when handed nothing. The test is deliberately the cheap
    half of `_claim_due`'s — pending, and due — because a spurious ring costs
    one early tick that finds nothing to do, while a missed one costs the user
    the whole poll interval.

    Scans every entry rather than returning on the first due one: an
    already-due entry and a soon-due one can both be pending at once, and the
    soon-due one still needs its timer armed even though this call is about
    to wake the loop for the other one (Bugbot, 2026-09-16 — the earlier
    version returned before it got there, so the soon-due entry waited out
    the whole 30-second poll whenever anything else was also due)."""
    now = now or _now()
    if entries is None:
        with _lock:
            entries = _read()
    due_now = False
    for entry in entries:
        if entry.get("state") != PENDING:
            continue
        try:
            if parse_due(entry.get("due")) <= now:
                due_now = True
                break
        except ValueError:
            continue
    if due_now:
        _wake.set()
    # DUE INSIDE THE POLL WINDOW: arm the timer for that moment. A message the
    # page sends as "now" is stamped a few hundred milliseconds ahead of this
    # read (`delay_seconds`, a client clock), so it was never `<= now` here and
    # sat in Upcoming until the 30-second loop came round — one to seven
    # seconds of a new task reading as not started (Akshil, 2026-09-16), the
    # exact wait `_ring` exists to remove. Same single timer the tick's holds
    # use; the tick re-arms it for whatever is left when it fires.
    soon = _soon_pending(entries, now)
    if soon:
        _rearm(soon)
    return due_now


def wake() -> None:
    """Ring the loop's doorbell unconditionally — "look again, now".

    A HINT, exactly like `_ring`, and never a mechanism: every rule about what
    fires stays in `tick`, so a ring that lands at the wrong moment costs one
    early pass that finds nothing. `_ring` asks the store whether anything is
    due before ringing; this is for callers that already know something changed
    OUTSIDE the store and cannot answer that question — the watcher seeing a
    run's process exit, a turn ending in this process. Their news is "a folder
    just freed", which no entry's due time records.
    """
    _wake.set()


# ------------------------------------------------------------- the second ring
#
# `_turn_ended` rings the loop the moment a verdict lands, which is what makes
# "the next task starts in about a second" true for every hold that ends on an
# EVENT. One does not: a transcript that reads live until its 45-second window
# runs out. Nothing rings when that lapses, so a tick that held something for it
# would wait out the whole 30-second poll. (The folder holds have no clock at
# all any more — the queue manager frees a folder on an event and pumps,
# PR 2, 2026-09-17.)
#
# THE TIMER IS SET FOR WHEN THE CLOCK ACTUALLY RUNS OUT (round-3 review,
# 2026-09-12). It used to ring two seconds later and then — keyed on the set of
# entries held, which does not change while the hold stands — never again, so
# for the 45-second transcript window it exists for it rang once, far too early,
# and left the 30-second poll to do the work anyway. The pass that holds knows
# how long each hold has left (`_live_expires_in`), and the earliest of those is
# the moment worth waking for.
_REARM_FLOOR_S = 0.5     # never ring busier than this
_rearm_lock = threading.Lock()
_rearm_timer: threading.Timer | None = None


def _cancel_rearm() -> None:
    """Drop any pending re-ring. One timer at a time is the whole invariant —
    `_rearm` calls this before arming, and a shutdown (or a test) calls it to
    leave nothing behind. The timer is a daemon, so nothing here keeps the
    process alive either way."""
    global _rearm_timer
    with _rearm_lock:
        timer, _rearm_timer = _rearm_timer, None
    if timer is not None:
        timer.cancel()


def _rearm(delays: list[float]) -> None:
    """Ring the loop again when the earliest hold this pass made expires.

    `delays` is seconds-from-now, one per hold that ends on a clock rather than
    on an event; an empty list means every hold this pass made has a bell of its
    own and no timer is needed. Bounded on both ends: never sooner than
    `_REARM_FLOOR_S` (a hold whose clock has already run out re-ticks once, it
    does not spin) and never later than `POLL_INTERVAL_S`, which is the floor
    under all of this and the reason a missed ring costs latency and nothing
    else.

    **Idempotent per pass, not per episode.** Called on every tick, and every
    call replaces the one timer this module owns — a hold that stands for ten
    minutes therefore costs one timer at a time, re-armed to the remaining time
    as the clock runs down, rather than one timer per tick piling up or (the bug
    this replaces) one timer for the whole episode fired two seconds in.

    A hint like `wake` itself: the timer only sets an Event, every rule about
    what fires stays in `tick`, and a ring that lands on a state that has not
    moved costs one early pass that finds nothing. Best-effort — a timer that
    cannot start leaves the ordinary poll interval doing what it always has."""
    global _rearm_timer
    _cancel_rearm()
    if not delays:
        return
    delay = min(max(min(delays), _REARM_FLOOR_S), float(POLL_INTERVAL_S))
    try:
        timer = threading.Timer(delay, wake)
        timer.daemon = True
        timer.start()
    except Exception:  # noqa: BLE001 — the 30s poll is the floor under this
        logger.debug("could not re-arm the schedule loop", exc_info=True)
        return
    with _rearm_lock:
        _rearm_timer = timer


def _live_expires_in(session_id: str, now: datetime) -> float:
    """Seconds until the per-session transcript hold on `session_id` lapses by
    itself — 0.0 when nothing can be read, which asks for no timer at all.

    `_session_live` is true while the tail's last real activity is inside
    `RUNNING_WINDOW_SEC`, so that moment is when this hold ends if nothing else
    ends it first. The echo window (`VERDICT_ECHO_SEC`) is not a second
    candidate: it can only ever silence a hold that the 45-second window is
    already holding, so the window is always the later of the two and always
    the one that actually frees the entry."""
    try:
        from fused_render import session_liveness

        active = session_liveness.session_activity(session_id, now.timestamp())
    except Exception:  # noqa: BLE001 — an unreadable tail asks for no bell
        logger.debug("could not read the tail for %s", session_id, exc_info=True)
        return 0.0
    if not active:
        return 0.0
    return max(0.0, active + session_liveness.RUNNING_WINDOW_SEC - now.timestamp())


def _notify(keys: set[str]) -> None:
    """Tell the Tasks long-poll which rows moved. Best-effort: a watcher that
    cannot be rung costs one poll interval, never the write that got here."""
    keys = {k for k in keys if k}
    if not keys:
        return
    try:
        from fused_render import tasks_watch

        tasks_watch.notify(keys)
    except Exception:  # noqa: BLE001 — a missed ring is latency, not an error
        logger.debug("could not notify the tasks watcher", exc_info=True)


def _pq():
    """`project_queue`, imported on use.

    That module reads this one back (`run_key` resolves an entry's target
    through `queue_key`, and the tasks router joins the two), so a module-level
    import here would close the cycle — which is why it imports this one inside
    a function too. Everything below is gated on `project_queue.enabled()`, and
    with the flag off the only cost is this lookup."""
    from fused_render import project_queue

    return project_queue


def _qm():
    """The process-wide queue manager, or None when this process has not built
    one.

    Imported on use, exactly like `_pq()` and for the same cycle: the manager is
    built from callables that live in the tasks router, which imports this
    module (`routers/tasks._wire_manager`, registered as the factory when that
    router is imported — which the server always does).

    **The wiring is done here if nobody has done it**, once per process. The
    factory is registered when the tasks router is imported, and the server
    always imports it — but the scheduler must not DEPEND on the order two
    modules happened to load in, or which path the queue takes would be an
    accident of imports rather than a rule. So a first ask that finds no factory
    imports the router for its own sake and asks again.

    **None is still a real answer.** A build where the router cannot be imported
    at all has no manager, and every caller below falls back to the path that
    shipped — which is also the path the flag being off takes."""
    from fused_render import queue_manager

    # Was there one BEFORE this call? A `get()` that builds is this process's
    # first sight of the index, and a fresh index is not yet true (M6).
    fresh = queue_manager.peek() is None
    manager = None
    try:
        manager = queue_manager.get()
    except (RuntimeError, NotImplementedError):
        pass
    if manager is None:
        global _WIRE_TRIED
        if _WIRE_TRIED:
            return None
        _WIRE_TRIED = True
        try:
            from fused_render.server.routers import tasks as tasks_api

            tasks_api._wire_manager()
            manager = queue_manager.get()
        except Exception:  # noqa: BLE001 — no manager is a fall back, not a
            # failure
            logger.debug("no queue manager in this process", exc_info=True)
            return None
    if fresh:
        _resume_once(manager)
    return manager


def _resume_once(manager) -> None:
    """Ring the loop for the first manager this process builds, once.

    **THE FLAG CAN BE FLIPPED ON WITH THE SERVER RUNNING** (M6, 2026-09-17).
    Startup registers the factory and, with the queue off, deliberately builds
    nothing. Flip the pref at 11am and this process has no index at all: the
    listing reads through `queue_manager.peek()`, which never builds, so every
    row draws un-queued until something else happens to reconcile — up to a
    whole 30-second poll away.

    **A RING, NOT A RECONCILE, and that is the careful part.** `reconcile` is
    the manager's sweep and it PUMPS, and pumping spawns
    (`QueueManager.__init__`: "a spawn must never be the side effect of a read,
    a cancel or a gate check. A pass is the one place in the app where starting
    work is the point"). Reconciling from here would put that spawn inside
    whatever door happened to build the manager — a Cancel press, run-now's own
    gate, the folder check on `/api/run` — and run-now in particular would then
    lose the claim race against the sweep it had just triggered. So this rings
    the doorbell instead: the tick wakes in about a second and reconciles on the
    loop's own thread, where starting work is the point. One tick of blindness
    becomes one second of it, and nothing spawns off a read.

    Latched, because the ring is only interesting for the FIRST index this
    process opens; after that the loop is reconciling on every pass anyway."""
    global _RESUMED
    if _RESUMED or manager is None or not _pq().enabled():
        return
    _RESUMED = True
    try:
        wake()
    except Exception:  # noqa: BLE001 — a queue that cannot ring still runs
        logger.debug("could not ring the loop for the new queue index",
                     exc_info=True)


# Latched: the factory is registered once and for ever, and a build where the
# import fails will fail the same way every tick.
_WIRE_TRIED = False
# Latched too: the doorbell is rung for the first index this process opens (M6).
_RESUMED = False


def _claim_folder(manager, folder: str,
                  task_key: str) -> tuple[bool, bool, str]:
    """Take `folder` for `task_key`: `(ok, took, token)`. **One call, because
    look-then-act is the bug** (H3, 2026-09-17).

    `ok` False means another task has it. `took` says whether THIS call is what
    took it, and only a caller that took it may give it back — see
    `QueueManager.claim_took`: run-now on a follow-up whose own chat holds the
    tree gets `(True, False)`, and releasing there ended the live turn.

    Run-now used to ask `is_free` here and file `started` only after `_send`
    returned, and `_send` can be a process spawn: a whole minute could pass
    between the question and the answer being acted on, with the folder reading
    free to every other door for all of it. Two run-nows, or a run-now and a
    tick, both saw a free tree and both sent. `claim` is the manager's atomic
    check-and-own; nothing can slip between the two halves because there are no
    two halves.

    Best-effort in the same direction as every other gate here: a manager that
    cannot answer gives a GO, never a silent drop of the user's message — and
    `took` False with it, because a gate that does not know what it did must not
    undo it.

    `token` is the claim token the manager minted for THIS count
    (`claim_for_send`) — "" whenever nothing is known to have been counted: a
    refusal, a fail-open GO, a manager without tokens. It is the only licence
    to take an absorbed count back (`_uncount_folder`): a fail-open GO counted
    nothing, and taking a count off on its say-so would subtract a real
    send's."""
    if manager is None or not folder or not task_key:
        return True, False, ""
    for_send = getattr(manager, "claim_for_send", None)
    took_fn = getattr(manager, "claim_took", None)
    claim = getattr(manager, "claim", None)
    try:
        if for_send is not None:
            ok, took, token = for_send(folder, task_key)
            return bool(ok), bool(took), (str(token or "") if ok else "")
        if took_fn is not None:
            ok, took = took_fn(folder, task_key)
            return bool(ok), bool(took), ""
        if claim is not None:
            # A manager from before the tri-state: one bool, so "took" is the
            # best guess there is — which is the behaviour this had.
            ok = bool(claim(folder, task_key))
            return ok, ok, ""
        # While T1's `claim` lands: the old two-step, but back-to-back with
        # nothing in between — the gap is instructions, not a spawn.
        if not manager.is_free(folder, task_key):
            return False, False, ""
        manager.started(folder, task_key)
        return True, True, ""
    except Exception:  # noqa: BLE001 — an undecidable gate is an open one
        logger.debug("could not claim %s for %s", folder, task_key, exc_info=True)
        return True, False, ""


def _release_folder(manager, task_key: str) -> None:
    """Give a claimed folder back, for a run-now that claimed it and then did
    not send (a busy conversation, a lost claim race). Owning a tree for a turn
    that never started is how a folder ends up parked for ever."""
    if manager is None or not task_key:
        return
    try:
        manager.turn_ended(task_key)
    except Exception:  # noqa: BLE001 — reconcile is the backstop
        logger.debug("could not release the folder held for %s", task_key,
                     exc_info=True)


def _uncount_folder(manager, entry: dict, task_key: str, token: str) -> None:
    """Take back the one send run-now counted on an owner it did not take
    (`QueueManager.uncount`), proved by the claim's own `token`. Releases
    only when that unsent count is the last one left. A manager without the
    method (a test double, an older build) keeps the old behaviour:
    nothing."""
    uncount = getattr(manager, "uncount", None)
    if uncount is None or not task_key or not token:
        return
    try:
        uncount(_pq().queue_key(str(entry.get("target") or "")), task_key,
                token)
    except Exception:  # noqa: BLE001 — reconcile is the backstop
        logger.debug("could not take back the count run-now left on %s",
                     task_key, exc_info=True)


class BackendRefused(ValueError):
    """`create` refusing a message over its AGENT (D2/D17): switched off, the
    wrong agent for the session it names, or a permission mode that agent
    cannot run. A `ValueError` so every caller's existing 400 still catches
    it; `body` is the full refusal (`error`, `reason`, `backend`) — the same
    shape `registry.disabled_error` and `routers/claude_agent` answer — for a
    router that hands the page something it can act on."""

    def __init__(self, body: dict):
        super().__init__(str(body.get("error") or "backend refused"))
        self.body = dict(body)


class SpawnBusy(Exception):
    """`dispatch_entry` refusing to start a turn that cannot go RIGHT NOW, where
    the reason is a wait rather than a verdict: the conversation already has a
    send in flight, it has a live turn the user is typing into, or the message
    this one follows has not opened its conversation yet.

    Raised rather than answered with None because the two mean opposite things
    to the manager. None is "there is nothing here to start" and the item leaves
    the line; this is "not yet" and the item KEEPS ITS PLACE AT THE HEAD with no
    owner set, to be tried again when the next event rings. Dropping it would
    lose the user's message; owning the folder for it would park the whole line
    behind a turn this queue did not start.

    Defined here rather than in `queue_manager` because this module is the one
    that knows the session rules; the manager imports the name."""


def dispatch_entry(entry_id: str, now: datetime | None = None) -> dict | None:
    """Claim and send ONE pending entry — the queue manager's single spawn site.

    `{"run_id", "session_id"}` for a message that went, None when there is
    nothing to send (no such entry, or it is no longer pending — cancelled, or
    another dispatcher got it first), and `SpawnBusy` when the conversation
    cannot take it yet.

    **The session gates live here, not in the manager.** The manager serialises
    FOLDERS; the two rules that serialise CONVERSATIONS are older than it and
    are about a transcript rather than a working tree — one send at a time per
    session (`_busy_sessions`, this module's own store) and no send into a turn
    that is already open (`_session_live`, the user typing in the chat, less the
    closing rows of a turn we have already filed a verdict for,
    `_verdict_echo`). A manager that knew about them would be a second place
    where a `claude --resume` race is prevented, and the transcript is not its
    business.

    **`_claim` is reused, not reimplemented**, so this races the tick and
    run-now exactly the way two ticks race each other: one wins the
    `pending -> sending` transition under the lock and the others are told the
    entry is no longer pending. There is no second spawn path.

    The answer is read back from the STORE after the send rather than taken from
    `_send`, which records on the entry: `run_id` is written by `_update`, and
    `session_id` may have been LEARNED by the claim (a follower resolving its
    leader's conversation). The manager files its owner under those two."""
    now = now or _now()
    with _lock:
        entries = _read()
    by_id = {str(e.get("id") or ""): e for e in entries}
    entry = by_id.get(entry_id)
    if entry is None or entry.get("state") != PENDING:
        return None
    session = str(entry.get("session_id") or "")
    # The conversation to WRITE onto a follower as it is claimed, "" for
    # everything else — `tick`'s own resolution, moved here with the gates.
    resolved = ""
    if not session:
        resolved, ready = _follow_session(entry, by_id)
        if not ready:
            raise SpawnBusy(
                f"{entry_id}: the message it follows has not run yet")
        session = resolved
    if session and session in _busy_sessions(entries):
        raise SpawnBusy(f"{entry_id}: session {session} has a send in flight")
    if (session and _session_live(session, now)
            and not _verdict_echo(session, entries, now)):
        raise SpawnBusy(f"{entry_id}: session {session} has a live turn")
    if session_cap.held(entry, session):
        raise SpawnBusy(f"{entry_id}: at the session cap")
    claimed = _claim(entry_id, now, resolved)
    if claimed is None:
        return None  # cancelled or claimed in the window since the read above
    _record_dispatch(claimed)
    # In progress from the claim, as in `tick`: the store says `sending` and the
    # page drawing this row has been long-polling for exactly that news.
    _notify(_entry_keys(claimed))
    _send(claimed)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == entry_id), None)
    stored = stored or claimed
    if stored.get("state") == PENDING:
        # `_send` put a Retry now back (`_LEAVE_PENDING`, D1707): nothing
        # went, which is the manager's "not now", never a started run.
        raise SpawnBusy(f"{entry_id}: the chat's last process is still closing")
    return {"run_id": str(stored.get("run_id") or ""),
            "session_id": str(stored.get("session_id")
                              or stored.get("claude_session_id") or "")}


# What a pass dispatched, for the ONE caller that has to report it. `tick`
# returns the entries it claimed and attempted and the tests drive that seam
# directly — but with the manager on the claim happens several frames down
# (`enqueue` -> `pump` -> `spawn` -> `dispatch_entry`) and the return value
# belongs to the manager, not to us.
#
# THREAD-LOCAL, and that is the whole point: a chat admission or a card answer
# on a request thread can spawn through the same door in the same second, and a
# module-level list would report that send as something this tick did.
_dispatch_sink = threading.local()


def _record_dispatch(entry: dict) -> None:
    bucket = getattr(_dispatch_sink, "entries", None)
    if bucket is not None:
        bucket.append(dict(entry))


# How far a `follow_of` chain is walked before the walk simply stops. The shape
# the client makes is two deep — a message typed into a chat whose first message
# is still queued, and a second typed behind that — and the bound is a little
# more so that a hand-edited store (a chain of twenty, or one that points at
# itself) cannot spin a tick. Stopping early costs a follower its leader's key,
# which is the same answer an erased leader already gives.
FOLLOW_HOPS = 4


def leader_of(entry: dict, by_id: dict | None) -> dict | None:
    """The entry at the head of `entry`'s follow chain, or None if it follows
    nothing.

    `follow_of` is the one-off twin of `template_id` + `_chain_session`: a
    message typed into a brand-new chat whose FIRST message is still queued has
    no session to name, so it names the entry it was typed behind instead, and
    everything that groups, orders or dispatches that work reads the leader's
    answer through here. `by_id` is the store the caller already holds, keyed by
    entry id — it is not read from disk here, because every caller is either
    mid-pass over the entries or inside the lock that owns them.

    **The LAST entry that exists, not the id that was written.** A leader the
    user erased does not orphan the chain behind it: the walk stops at whatever
    it reached, so a follower of an erased leader stands alone (exactly as it
    did before this field existed) and a follower of THAT follower groups under
    it. Bounded by `FOLLOW_HOPS`, and a chain that points back at something
    already seen ends there — this walks a store a human can edit, and a cycle
    must cost nothing.

    **A CHAIN LONGER THAN `FOLLOW_HOPS` HAS NO LEADER AT ALL — None, not the
    middle entry the walk happened to stop on** (round-2 review, 2026-09-12).
    Answering with a middle entry files the follower under a key that is itself
    a follower: `_task_key` would put it under `pending:<middle>` while the
    middle entry's own row is `pending:<head>`, so one message would appear
    under two keys and the ring would reach neither row reliably. Standing alone
    is the answer an erased leader already gives, it is a shape only a
    hand-edited store can make, and it costs that entry its place in its chat
    rather than the listing its consistency.
    """
    if not by_id:
        return None
    seen = {str(entry.get("id") or "")}
    leader: dict | None = None
    current = entry
    for _ in range(FOLLOW_HOPS):
        nxt = str(current.get("follow_of") or "")
        if not nxt or nxt in seen:
            break
        found = by_id.get(nxt)
        if found is None:
            break
        seen.add(nxt)
        leader = current = found
    else:
        # Every hop spent and the chain still goes somewhere real: too long to
        # file, so this entry stands alone.
        nxt = str(current.get("follow_of") or "")
        if nxt and nxt not in seen and by_id.get(nxt) is not None:
            return None
    return leader


def _by_id() -> dict:
    """The store keyed by entry id, for a caller that holds no copy of its own.
    Under the lock, like every other read here."""
    with _lock:
        return {str(e.get("id") or ""): e for e in _read()}


def _task_key(entry: dict, by_id: dict | None = None) -> str:
    """The Tasks page's key for one entry — the session it ran in, else the one
    it named, else its LEADER's key, else `pending:<id>`.

    The SAME rule as the tasks router's `_entry_session` plus its fallback, and
    it has to be: `tasks_watch.notify` keys are matched against the rows that
    listing built, so a key spelled differently here would ring a row nobody is
    watching. Which is also why the follower case belongs here: a message typed
    into a queued chat is filed under the LEADER's row, so ringing its own
    `pending:<id>` would ring nothing at all.

    `by_id` is the caller's own copy of the store; the disk is read only for an
    entry that actually follows one, which is the only case that needs it."""
    session = str(entry.get("claude_session_id") or entry.get("session_id") or "")
    if session:
        return session
    from fused_render import tasks_store

    if str(entry.get("follow_of") or ""):
        leader = leader_of(entry, _by_id() if by_id is None else by_id)
        if leader is not None:
            session = str(leader.get("claude_session_id")
                          or leader.get("session_id") or "")
            return session or tasks_store.pending_key(str(leader.get("id") or ""))
    return tasks_store.pending_key(str(entry.get("id") or ""))


def store_path() -> str:
    return os.path.join(storage.home_dir(), _STORE_NAME)


def shots_dir() -> str:
    """Where task-attached images live: ``~/.fused-render/task-shots``.

    NOT the claude template's own ``shots`` dir, which is tempdir-rooted and
    swept on a 12-hour TTL — an annotation is junk once its turn is over, but a
    scheduled task can fire days after its images were attached, and a repeat
    re-reads them on every run. Branch-aware via ``storage.home_dir()`` like
    the store itself.

    **Resolved, and forward-slashed.** The pre-allowed Read rule matches TEXT,
    not inodes, so every spelling of this directory in the system has to be the
    same spelling: `_images` stores `realpath`s on the entry, `_attachments_block`
    puts those in the prompt, and `_send` pre-allows THIS. Left unresolved, the
    two disagree wherever a symlink sits on the path — a symlinked home, or
    macOS' own `/tmp` -> `/private/tmp` — and the headless run is handed paths it
    is not allowed to open (Bugbot, PR #865)."""
    return os.path.realpath(
        os.path.join(storage.home_dir(), "task-shots")).replace("\\", "/")


#: The claude page's wire tag for a message's attachments — a SECOND COPY of
#: `PANE_SHOT_TAG` in frontend/src/apps/claude/protocol/wire.ts, which is the
#: canonical one. It cannot be imported (TypeScript on one side, Python on the
#: other), and it is already spelled a third
#: time in `tasks_store._MACHINERY_STRIP` and a fourth in `agent.py`'s. The
#: parity test in tests/test_schedule_images.py reads the page's constant out of
#: frontend/src/apps/claude/protocol/wire.ts and compares this one to it.
_PANE_SHOT_TAG = "pane-shot"


def _images(value) -> list[str]:
    """Validate a request's ``images`` into stored task-shot paths.

    NO COUNT CAP and NO TYPE CHECK (D618). `IMAGES_MAX` (4) is gone, for the
    reason D615 deleted the chat's byte cap: it protected nothing the shots
    directory's own pruner did not already own, and it refused the gesture the
    feature exists for — dropping the five files a task is about. The key is
    still spelled ``images`` on the wire and in the store, because every entry
    written before today spells it that way and a rename would be a migration
    bought for a word; what it holds is any file the upload endpoint minted.

    Only paths under ``shots_dir()`` are accepted — the upload endpoint is the
    only thing that writes there, so this is what keeps the field from being a
    way to point a scheduled prompt at an arbitrary file on disk. Realpath
    membership, not string prefix on the raw value, so a symlink under the dir
    cannot smuggle a target out of it."""
    if value in (None, ""):
        return []
    if not isinstance(value, list):
        raise ValueError("images: expected a list of attachment paths")
    return [_shot_path(item, "images") for item in value]


def _shot_path(value, field: str) -> str:
    """One request-supplied attachment path, resolved into a shots_dir resident.

    The containment rule, in ONE function, because two fields now carry the
    same paths — ``images`` (the flat list every stored entry has always had)
    and ``attachments`` (the same paths with the user's own filename and kind
    beside them, see `_attachments`). Two copies of a containment check is two
    chances to relax one of them."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field}: expected a list of attachment paths")
    root = os.path.realpath(shots_dir())
    real = os.path.realpath(os.path.expanduser(value.strip()))
    if not _platform.is_within(real, root, strict=True, fs_root_ok=False):
        raise ValueError(f"{field}: not a task attachment path")
    if not os.path.isfile(real):
        raise ValueError(f"{field}: attachment no longer exists")
    return real.replace("\\", "/")


#: What an attachment's `kind` may be. The claude page's own vocabulary minus
#: the two kinds only a browser can produce: "pane" and "overview" are pictures
#: of a screen somebody was looking at, and a scheduled run has no screen (see
#: `_outgoing`). A task attachment is a picture the user brought in ("image") or
#: a file that is not a picture at all ("file") — the same two the upload
#: endpoint mints and the same two the New task card draws.
_ATTACH_KINDS = ("image", "file")

#: How long an attachment's display name may be. It is the filename the user
#: recognises, shown on a chip and named in the prompt — not a place to put a
#: paragraph, and the field arrives from a request body.
_ATTACH_NAME_MAX = 255


def _attachments(value, images: list[str]) -> list[dict]:
    """Validate a request's ``attachments`` into stored ``{path, name, kind}``.

    WHY THIS EXISTS ALONGSIDE ``images``: the fired run's message is the claude
    page's own `<pane-shot>` block now (see `_attachments_block`), and that
    block is read back by the chat to draw a RECEIPT ROW per attachment — a
    thumbnail, or a 📄 and the file's name. A bare path cannot fill that row
    honestly: the stored name is a minted timestamp (`a1b2c3d4.pdf`), and the
    kind of a `.tif` that the upload endpoint transcoded is not the kind its
    extension says. Both facts are known in the browser at attach time and
    nowhere else, so they travel.

    ``images`` DOES NOT GO AWAY, and neither field is required:

      * both sent — what the New task card does — and each is validated on
        its own, `create` storing both exactly as they arrived. They are not
        cross-checked: both fields are already confined to `shots_dir()`, so a
        client that disagreed with itself would only be describing its own
        files oddly, and refusing the schedule over it would turn a cosmetic
        mismatch into a lost task;
      * only ``images`` (every client written before today, and every entry
        already on disk) — the name is the path's basename and the kind is
        guessed from its extension. A worse answer than the browser's, and the
        only one available; it is exactly what the New task card's own Edit
        path does with a stored path (`attachmentKindOf`);
      * only ``attachments`` — ``images`` is derived from it, so `_send`, the
        occurrence copy and every existing reader keep working unchanged.

    Same containment as `_images` (`_shot_path`), because this field is the
    other way a request names a file to put in a prompt."""
    if value in (None, ""):
        return [_derived_attachment(p) for p in images]
    if not isinstance(value, list):
        raise ValueError("attachments: expected a list of "
                         "{path, name, kind} objects")
    out: list[dict] = []
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("attachments: expected a list of "
                             "{path, name, kind} objects")
        path = _shot_path(item.get("path"), "attachments")
        kind = item.get("kind")
        if kind not in _ATTACH_KINDS:
            raise ValueError("attachments: kind must be one of "
                             + ", ".join(_ATTACH_KINDS))
        name = item.get("name")
        if name is not None and not isinstance(name, str):
            raise ValueError("attachments: name must be a string")
        # BASENAME, and never the raw value: this name is only ever DISPLAYED,
        # so a client that sent a path here must not have it read as one — and
        # a newline in it would break the one-line-per-row reading of the block
        # it lands in. An empty one falls back to the stored file's own name
        # rather than refusing: a nameless chip is a small loss, a refused
        # schedule is not.
        name = os.path.basename((name or "").strip().replace("\\", "/"))
        name = name.replace("\r", " ").replace("\n", " ").strip()
        if len(name) > _ATTACH_NAME_MAX:
            raise ValueError(
                f"attachments: name is longer than {_ATTACH_NAME_MAX} characters")
        out.append({"path": path, "name": name or os.path.basename(path),
                    "kind": kind})
    return out


def _stored_attachments(entry: dict) -> list[dict]:
    """An ENTRY's attachments, read back — never re-validated.

    `_attachments` is the request path and it refuses a file that has gone; a
    stored entry has to survive one. A scheduled task can fire days after it
    was written and its files can be moved out from under it, and a
    materialization or a send that RAISED over that would take down the whole
    tick — where the run itself only needs to be handed the path and let the
    Read fail with something the user can read.

    Also the migration: an entry written before the field existed has only
    ``images``, and gets basename/extension answers (`_derived_attachment`)."""
    stored = entry.get("attachments")
    if isinstance(stored, list) and stored:
        out: list[dict] = []
        for item in stored:
            if not isinstance(item, dict):
                continue
            path = str(item.get("path") or "").strip()
            if not path:
                continue
            kind = item.get("kind")
            fallback = _derived_attachment(path)
            out.append({
                "path": path,
                "name": str(item.get("name") or "").strip() or fallback["name"],
                "kind": kind if kind in _ATTACH_KINDS else fallback["kind"],
            })
        if out:
            return out
    return [_derived_attachment(str(p)) for p in (entry.get("images") or [])
            if isinstance(p, str) and p.strip()]


def _derived_attachment(path: str) -> dict:
    """One `{path, name, kind}` for a path that arrived WITHOUT one — a legacy
    entry, or a client still sending only ``images``.

    The extension is all there is to go on, and it is the same list the New
    task card guesses from (`DRAWABLE_EXTS` in NewJobModal.tsx): only formats a
    browser actually draws count as "image", because the receipt row this feeds
    puts an `<img>` on a picture and a 📄 on everything else — and an `<img>`
    pointed at a `.csv` is a broken-image glyph, which reads as a bug."""
    ext = os.path.splitext(path)[1].lower()
    return {"path": path, "name": os.path.basename(path),
            "kind": "image" if ext in _DRAWABLE_EXTS else "file"}


#: Mirror of `DRAWABLE_EXTS` in frontend/src/shell/NewJobModal.tsx — the formats
#: a browser can draw. Duplicated rather than shared because one side is Python
#: and the other TypeScript; a test pins the pair (D146: the duplicated rule
#: gets a test, not a comment).
_DRAWABLE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif",
                            ".bmp", ".svg", ".ico"})


def max_late_seconds() -> int | None:
    """The catch-up bound in seconds, or **None for no bound** — which is the
    default, and what makes a missed one-off queue rather than expire.

    An operator who sets `FUSED_RENDER_SCHEDULE_MAX_LATE` to a positive number
    still gets the old behaviour: past that many seconds an entry becomes
    `missed`, visible and never sent.

    Anything else falls back to the default, unbounded. That covers a nonsense
    value (the env var is a string a human typed) and 0/negative, which used to
    be refused because a zero bound would have meant "expire everything the
    instant it is late" — under the new default it means what it always fell
    back to, which is now "no bound"."""
    raw = os.environ.get(_MAX_LATE_ENV)
    try:
        seconds = int(float(raw))
    except (TypeError, ValueError, OverflowError):
        return _DEFAULT_MAX_LATE_S
    return seconds if seconds > 0 else _DEFAULT_MAX_LATE_S


def _entry_bound(entry: dict) -> int | None:
    """How late THIS entry may be and still be sent, or None for no bound.

    Per-entry, because the store is a JSON file a human may edit and because an
    occurrence written by an older version carries its own `max_late` (the
    120-second skip-not-catch-up bound that coalescing replaced). Read
    defensively for the same reason: a `max_late` that came back as a string, a
    bool, or a negative must not decide whether a message is sent — it falls
    back to the global answer."""
    bound = entry.get("max_late")
    if isinstance(bound, (int, float)) and not isinstance(bound, bool) and bound > 0:
        return int(bound)
    return max_late_seconds()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _emit(kind: str, entry: dict, detail: str = "") -> None:
    """Append one event for the shell to narrate.

    Ordering is by the monotonic `id`, not by `ts` — a poller tracks a
    high-water mark against it, and wall-clock is only there to be shown.
    Called OUTSIDE `_lock` by every caller: it takes its own (short, in-memory)
    lock, and keeping the two un-nested means neither can ever wait on the
    other.

    A Retry now (`retry_of`, D1707) and a typed message said again
    (`resay_of`, D1717) emit nothing: the chat they ran in already says how it
    went — a "Scheduled message failed" toast over the card it just re-drew is
    noise."""
    global _event_seq
    if "retry_of" in entry or entry.get("resay_of"):
        return
    # THE JOB'S OWN RE-ASK (`auto_retry`, D1717) narrates only its success: a
    # probe that fails again every two minutes said nothing new about a task
    # that was already blocked, and a toast per probe is noise.
    if entry.get("auto_retry") and kind != EVENT_DONE:
        return
    with _events_lock:
        _event_seq += 1
        _events.append({
            "id": _event_seq,
            "kind": kind,
            "entry_id": str(entry.get("id") or ""),
            "target": str(entry.get("target") or ""),
            # The prompt, not a summary: a toast saying "a scheduled message
            # failed" sends the user hunting, and the first words of what they
            # asked for are what identifies it to them.
            "message": str(entry.get("message") or "")[:200],
            "detail": detail,
            # Whether this was a task somebody RAN (New task with the when-row
            # untouched, a new app's scaffolding task) rather than one they
            # scheduled. The shell's toast reads it: "Scheduled message ran"
            # is a lie about a task that ran because the user just clicked.
            "immediate": _flag(entry.get("immediate")),
            "ts": time.time(),
        })
        del _events[:-_EVENTS_MAX]


def event_log() -> list[dict]:
    """Every event still in the ring, oldest first — regardless of delivery.
    For tests and debugging; the shell reads `undelivered_events`."""
    with _events_lock:
        return list(_events)


def undelivered_events() -> list[dict]:
    """Events no client has confirmed narrating yet, oldest first.

    A plain read: draining is `ack_events`, so a page that merely LOOKS at this
    (a duplicate poll, a second window, a speculative fetch) cannot cost the user
    a notification."""
    with _events_lock:
        return [e for e in _events if e["id"] > _delivered]


def ack_events(event_id: int) -> int:
    """Confirm every event up to `event_id` has been narrated; returns the mark.

    Only ever moves FORWARD, so an out-of-order or replayed ack cannot re-arm
    events that were already shown. The client acks AFTER narrating, which means
    a client that dies in between sees them once more on its next poll — a
    duplicate toast rather than a silent miss, which is the right way round for a
    feature whose whole job is telling you what you did not see."""
    global _delivered
    with _events_lock:
        if isinstance(event_id, int) and event_id > _delivered:
            _delivered = event_id
        return _delivered


def _job_id(entry_id: str) -> str:
    return _JOB_PREFIX + entry_id


def _report(entry_id: str, **fields) -> dict | None:
    """One progress tick against this entry's job row; returns the record.

    Best-effort, like every reporter in this app: a registry that refuses a
    field must not cost a scheduled message its send. The RETURN is load-bearing
    though — it is how the watcher learns the manager's ✕ was pressed, so a
    plain `_report(id)` with no fields is a legitimate "read it back" call.

    `tier=jobs.TRANSIENT` on every call, not just the terminal one: nobody
    asked for a scheduled run's own row and a send that worked leaves nothing
    behind to open, so it is never kept once terminal (SPEC
    actionable-notifications). `**fields` comes after it so a future caller
    could still override per-call, but no caller here does.

    `origin="Scheduler"` on every call for the identical reason `tier` is: a
    scheduled entry fires with no page open at all, so "Scheduler" is this
    row's one true source regardless of which entry or which tick."""
    try:
        from fused_render import jobs

        return jobs.upsert(
            {"id": _job_id(entry_id), "tier": jobs.TRANSIENT,
             "origin": "Scheduler", **fields}, server=True
        )
    except Exception:  # noqa: BLE001 — reporting is never authoritative
        logger.debug("could not report scheduled-message job state", exc_info=True)
        return None


def _job_title(entry: dict) -> str:
    """The row's label: the prompt's first line, which is what the user typed
    and therefore what they will recognise in a column of unrelated work."""
    first = str(entry.get("message") or "").strip().splitlines()
    return (first[0] if first else "Scheduled message")[:100]


def parse_due(value) -> datetime:
    """An ISO 8601 instant as an aware UTC datetime.

    A naive string is read as LOCAL time, not UTC: it came from a human (or a
    date input) who wrote the time on their own clock, and reading "09:00" as
    UTC would fire it at the wrong hour for everyone not on UTC. Raises
    ValueError with a usable message — the router turns that into a 400."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("due: expected an ISO 8601 timestamp")
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        raise ValueError(f"due: not an ISO 8601 timestamp: {value!r}") from None
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()  # naive -> this machine's zone
    return parsed.astimezone(timezone.utc)


# --------------------------------------------------------------- the store


def _read() -> list[dict]:
    """The stored entries, in order. A missing or corrupt store reads as empty —
    same posture as every other registry here (bookmarks, recents): the
    schedule degrades to "nothing scheduled", it never raises into a listing."""
    data = storage.read_json(store_path())
    if not isinstance(data, dict):
        return []
    entries = data.get("entries")
    if not isinstance(entries, list):
        return []
    return [e for e in entries if isinstance(e, dict) and e.get("id")]


def _write(entries: list[dict]) -> None:
    storage.write_json(store_path(), {"entries": entries})


def _text(value) -> str:
    """One free-text field off an entry (or off a request body), as a string.

    Anything that is not a string reads as empty rather than raising. The store
    is a JSON file a human may edit and the router hands this module a raw dict,
    so a `title` that came back as a number, a list, or null must cost the entry
    nothing — an empty title falls through to the next branch of the title
    precedence (`ai-title`, then the message's first line), which is exactly the
    behaviour of not setting one."""
    return value.strip() if isinstance(value, str) else ""


def _flag(value) -> bool:
    """One boolean field, read the same way and for the same reason.

    `bool(value)` is deliberately NOT what this does: the strings a hand-edited
    store or a sloppy client can carry ("false", "no", "0") are all truthy, and
    silently reading "false" as True would flip a schedule's threading model
    without anybody asking. Only a real `true` means true; everything else is
    the default."""
    return value is True


def _pending_due(entries: list[dict]) -> list[str]:
    return [str(e.get("due") or "") for e in entries if e.get("state") == PENDING]


def _watching(entry_id: str, on: bool) -> None:
    """Mark (or unmark) an entry as having a live watcher in THIS process."""
    with _watched_lock:
        if on:
            _watched.add(entry_id)
        else:
            _watched.discard(entry_id)
            _beats.pop(entry_id, None)


def _is_watched(entry_id: str) -> bool:
    with _watched_lock:
        return entry_id in _watched


# A watch is proven by `watcher_pid` + a heartbeat (`watcher_at`) on the stored
# entry, because `_watched` is per-process and the sweep runs in whichever
# process holds the machine-duties lease — which is often NOT the one that sent
# the message (a lean `open` process sends a page's message; the leader may be
# another process, or the desktop `serve`). Without a stamp the leader's sweep
# reads every such entry as "nobody is watching" and closes a live turn.
#
# The heartbeat is what makes a pid trustworthy: a pid alone is reused by the
# OS. `_turn_tick` refreshes it every `_WATCH_BEAT_S`; a watcher silent for
# `_WATCH_STALE_S` is treated as gone even if its pid still answers.
_WATCH_BEAT_S = 30.0
_WATCH_STALE_S = 120.0
_beats: dict[str, float] = {}


def _watcher_stamp() -> dict:
    return {"watcher_pid": os.getpid(), "watcher_at": _now().isoformat()}


def _pid_running(pid: int) -> bool:
    """`os.kill(pid, 0)` sends no signal, it only probes."""
    try:
        _platform.probe_pid(pid)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True


def _watcher_alive(entry: dict, now: datetime) -> bool:
    """Is ANOTHER process still watching this entry's turn? This process's own
    answer is `_is_watched` and is authoritative: our own pid on an entry we
    are not watching means the watch thread is gone."""
    try:
        pid = int(entry.get("watcher_pid") or 0)
    except (TypeError, ValueError):
        return False
    if not pid or pid == os.getpid():
        return False
    try:
        beat = parse_due(entry.get("watcher_at"))
    except ValueError:
        return False
    if (now - beat).total_seconds() > _WATCH_STALE_S:
        return False
    return _pid_running(pid)


def _heartbeat(entry_id: str) -> None:
    """Refresh this watch's stamp, at most every `_WATCH_BEAT_S`."""
    t = time.monotonic()
    if t - _beats.get(entry_id, 0.0) < _WATCH_BEAT_S:
        return
    _beats[entry_id] = t
    _update(entry_id, **_watcher_stamp())


_INTERRUPTED = "interrupted: the app stopped while this message's turn was running"


def _followable(run_id: str) -> bool:
    """Can this run still be followed to a verdict? The run is a detached
    process that outlives whoever started it, and `agent._poll` reads its own
    files, so a run that is still going — or that finished while nobody
    watched — answers. One that left no files at all says `unknown run_id`."""
    try:
        data = claude_spawn.load_agent()._poll(run_id)
    except Exception:  # noqa: BLE001
        return False
    return isinstance(data, dict) and data.get("error") != "unknown run_id"


def _resolve_orphan(entry: dict) -> None:
    """A `sent` entry with no live watcher anywhere. Follow its run if it can
    still be followed (the previous leader died, its Claude child did not);
    otherwise it really was interrupted."""
    run_id = str(entry.get("run_id") or "")
    if run_id and _followable(run_id):
        _adopt_watch(entry)
    else:
        _close_unwatched(entry, _INTERRUPTED)


def _adopt_watch(entry: dict) -> None:
    """Take over the watch of a sent turn whose watcher is gone. The run is a
    detached process that outlives whoever started it, and `_poll(run_id)`
    reads the run's own files, so ANY process can follow it to its verdict."""
    entry_id = str(entry.get("id") or "")
    with _watched_lock:
        if entry_id in _watched:
            return
        _watched.add(entry_id)
    try:
        _update(entry_id, **_watcher_stamp())
        _beats[entry_id] = time.monotonic()
        threading.Thread(
            target=_watch_turn, args=(dict(entry), str(entry["run_id"])),
            daemon=True, name="fused-schedule-session-adopt").start()
    except Exception:  # noqa: BLE001
        logger.debug("could not adopt a turn's watch", exc_info=True)
        _watching(entry_id, False)


def _sync_wake() -> None:
    """Tell the OS-side wake stub which times still matter.

    **Called OUTSIDE `_lock`, always.** On macOS this shells out to `launchctl`
    twice, and holding the store lock across two subprocesses would make every
    tick able to stall a `GET /api/schedule` for as long as launchd takes to
    answer.

    **Reads the pending times itself**, under `_wake_lock`, rather than taking a
    snapshot from the caller. Snapshotting was the first shape and it lost writes:
    each caller sampled the times inside its own `_lock` block and synced after
    releasing, so two mutations racing could reach `launchctl` in the opposite
    order and the OLDER snapshot would overwrite the plist — dropping the newer
    message's time, with nothing to resync until the next store mutation happened
    to come along. A message scheduled in that window simply missed its wake. One
    lock serialises the launchctl pair, and re-reading inside it means whoever
    writes the plist last also read the store last.

    Lock order is `_wake_lock` then `_lock`, and nothing may take `_wake_lock`
    while holding `_lock` — the reverse pairing deadlocks, which is what the
    "outside `_lock`, always" rule above is really protecting.

    Best-effort by construction: the wake stub only makes the app more likely to
    be RUNNING at a due time, and everything about firing works without it. A
    platform that has no stub, or a dev checkout with no app bundle to relaunch,
    is a no-op — never an error that fails the write that got here."""
    try:
        from fused_render import schedule_wake

        with _wake_lock:
            with _lock:
                due = _pending_due(_read())
            schedule_wake.sync(due)
    except Exception:  # noqa: BLE001 — a wake stub must never break the schedule
        logger.debug("could not sync the schedule wake stub", exc_info=True)


def list_entries() -> list[dict]:
    """Every entry, live ones first, each group ordered by what the reader wants
    from it. What the UI lists; no side effects.

    The two groups run in OPPOSITE directions, because "most relevant first" means
    opposite things about the future and the past:

    * **live** (`pending`/`sending`) ascending — soonest first, so the next thing
      that will happen is at the top;
    * **handled** (everything terminal) DESCENDING — most recent first, so the
      latest news is at the top. Ascending here was a straight bug: it buried
      what just ran under every message ever scheduled, and grew worse the longer
      the feature was used.

    A handled entry sorts on when it ACTED (`fired`), falling back to its due time
    for one that never did — `missed` and `cancelled` have no fired stamp. That is
    also the stamp the row shows, so the order matches what the reader is reading.
    """
    live, handled = [], []
    for entry in _read():
        bucket = (live if entry.get("state") in (PENDING, SENDING, RECURRING)
                  else handled)
        bucket.append(entry)
    live.sort(key=lambda e: str(e.get("due") or ""))
    handled.sort(key=lambda e: str(e.get("fired") or e.get("due") or ""),
                 reverse=True)
    return live + handled


def _local_naive(when: datetime) -> datetime:
    """An aware instant as the naive local wall-clock time cron math wants."""
    return when.astimezone().replace(tzinfo=None)


def _from_local(when: datetime) -> datetime:
    """A naive local wall-clock time (cron output) back to an aware UTC instant."""
    return when.astimezone().astimezone(timezone.utc)


def _names_a_place(target: str) -> bool:
    """Does this target say WHERE it is, rather than leaving it to whoever
    resolves it?

    Absolute or `~`-rooted. A bare name does not: it is a
    name, and `abspath` would answer it with the server process's own cwd. The
    same shape the card's field calls path-shaped
    (`apps/explorer/listing/path-shaped-query`), spelled here because a template
    may not import the shell and the shell may not be trusted to have asked.

    `.`/`..`-rooted paths count: they name a place relative to the caller, which
    is a thing a CLI caller can legitimately mean, and `abspath` resolves them
    the way that caller expects.
    """
    raw = (target or "").strip()
    if not raw:
        return False
    if raw.startswith(("/", "~")):
        return True
    if raw.startswith(("./", "../")) or raw in (".", ".."):
        return True
    if _platform.IS_WINDOWS:
        # Backslash-relative forms and drive paths: on POSIX a backslash is a
        # filename character, so those stay bare names there.
        return (raw.startswith((".\\", "..\\"))
                or bool(re.match(r"^[A-Za-z]:[\\/]", raw)))
    return False


def create(target: str, message: str, due=None, session_id: str = "",
           permission_mode: str = "", repeats: str = "",
           rule: dict | None = None, title=None, description=None,
           new_task_each_run=None, session_learned=None,
           immediate=None, images=None, attachments=None,
           create_target: bool = False,
           model: str = "", effort: str = "", priority=None,
           follow_of: str = "", origin: str = "", bot: str = "",
           backend: str = "", strict_mcp: bool = False,
           retry_of: str | None = None, fresh_host: bool = False,
           resay_of: str = "", auto_retry: bool = False) -> dict:
    """Validate and store one scheduled message; return the stored entry.

    `retry_of` / `fresh_host` are Retry now's marks (`retry_after_limit`,
    D1707), stored WITH the entry rather than written after it: `_ring` below
    can wake a tick that sends it before a second write lands. `resay_of` is
    a typed message's re-ask key (`resay`, D1717), and `auto_retry` the
    background job's own mark (quiet while failing, `_emit`; a Cancel of it is
    the person declining, `auto_retry`), stored with it for the same reason.

    `backend` — "claude" | "copilot" | "" — is which agent runs the turn (D2),
    stored beside `model`/`effort` and handed to `spawn_helper` by `_send`.
    PINNED HERE, never left for send time: "" is resolved now and the entry
    stores the answer, so a task scheduled today runs tomorrow on the agent the
    user saw in the modal, not whatever the Preferences default is when it
    fires. A `session_id`'s owner (`session_owner`) comes first — an explicit
    `backend` naming another agent is refused when the record or transcript
    root says otherwise (invariant 8), and a blank takes the owner, Claude
    when nothing says. A `follow_of` leader's agent is held the same way.
    Otherwise "" is `registry.default_id()`. An unknown id is a `ValueError` (the router's
    400); every other refusal about the agent is a `BackendRefused` carrying
    the full body — switched OFF in Preferences (D17, request-level gate; the
    scheduler's own tick refuses the same entry again at send time, because
    the toggle can flip between the two), the wrong agent for the session,
    or `permission_mode="plan"` on an agent with no plan mode. An entry stored before the field existed has no
    `backend` key and reads as Claude (`_entry_backend`), never as the
    default of the day.

    `title` and `description` are the user's own words about the work, both
    optional and both stored as given. An empty `title` is not a missing value
    to be filled in here — it is the first branch of a precedence the tasks
    endpoint owns (the user's title, else Claude Code's `ai-title` off the
    transcript, else the message's first line), and guessing one at creation
    would pin the row to whatever the message happened to open with.

    The three of them are UNTYPED on purpose: the router hands this module the
    request body's values as they arrived, and the form omits a field rather
    than sending a blank one, so "absent", "null" and "" all have to mean the
    same thing. `_text` and `_flag` are where that happens.

    `new_task_each_run` only means anything on a repeating message, and it names
    the threading model: a task IS a Claude session, so by default every run of
    a repeating message appends to the same thread (the occurrence inherits the
    template's `session_id`). Ticked, each run starts a fresh session instead.
    See `_materialize`, which is where the one-line difference lives.

    A repeating message created WITHOUT a `session_id` — which is every one the
    Tasks page makes, and every one handed off from a chat, that form dropping
    the open conversation rather than letting a repeat compound it for ever —
    still chains: its first run opens a thread and `_chain_session` records
    which, so runs 2..N continue it.

    `session_learned` is the PROVENANCE of `session_id`, and this function
    never invents it. Two very different things put an id on an entry — a chat
    handoff (the conversation the user was in) and a thread the template LEARNED
    on its first run — and an edit, which is cancel + re-create, has to treat
    them oppositely: a repeat must refuse the former and keep the latter. Only
    `_chain_session` mints the marker; `create` accepts it so that an edit
    re-stating a learned id can say which kind it is, because the alternative
    was the form INFERRING it from whether the entry repeated, and that could
    not survive a task being demoted to a one-off and promoted back.

    `follow_of` is the same link one step down: the entry this message was
    typed BEHIND, for the one case where a chat has no session to name because
    its own first message is still queued. It must name an entry that exists
    (400 otherwise), and everything downstream — the Tasks row it is filed
    under, its place in the line, the session it resumes when it finally goes —
    reads the leader's answer through `leader_of`.

    `origin` is WHO ASKED FOR THIS MESSAGE, and it is "" for everything the
    calendar and the Tasks page create — which is what makes it readable the
    other way round: an entry with no origin is a message somebody SCHEDULED,
    and a chat with one of those aimed at it still shuts its composer until it
    goes, exactly as it did before the queue existed (Akshil, 2026-09-12).
    `"chat"` is written by the admission endpoint and by nothing else: a
    message the chat itself queued is that conversation's own next line, so the
    composer stays open and the waiting bubble says so under itself instead.

    Stored ONLY when non-empty, so an ordinary spawn's entry is main's field for
    field, and never invented downstream: `_materialize` mints an occurrence
    without one (a repeat is a schedule, whoever first typed it) and `restore`
    leaves alone what is there. `resend` is the exception that proves the rule —
    it copies the original's, because asking a chat's queued message again is
    still the chat's message.

    With `repeats` (a 5-field cron expression) the stored entry is a RECURRING
    template instead: `due` is ignored — the cron line already says every time
    it means — and the first occurrence is materialized immediately, so the
    wake stub knows about it before this returns.

    With `rule` (a structured repeat, see recur.py) the entry is also a
    RECURRING template, and the one difference from the cron case is that `due`
    is REQUIRED rather than ignored: a rule counts from an anchor, and the
    anchor is that first run. It is kept in its own field because `due` is
    rewritten on every materialization to mirror the next occurrence, and a
    series numbered from a moving anchor would renumber itself every tick.

    `create_target` opts the caller into ONE new folder: a target whose last
    segment does not exist yet is made here, provided its parent already does.
    The New task form offers this (it shows the path as a new folder while you
    type it), so the endpoint behind that form passes it; every other caller
    leaves it off and keeps the plain "no such file or directory" refusal. It is
    a flag rather than the default precisely because of the re-send path
    (`resend` below), where a target that has since been deleted is a fact the
    user needs told — silently re-making a deleted FILE's name as a directory
    would be the worst possible answer.

    Exactly one level, never `-p`: two missing segments means the user is not
    naming a new folder in a place they know, they are typing into a tree that
    is not there, and inventing both is how a typo becomes a real directory.

    The folder is CHECKED where the target is resolved and MADE at the very
    bottom, immediately before the entry is stored — so a request refused by a
    later validation (a cron line, a due date, a permission mode) leaves nothing
    on disk. Ordering rather than a rollback: an unlink after the fact could
    remove a directory something else had already raced into.

    Raises ValueError for everything a caller can get wrong (the router maps it
    to a 400). The router does any path-level gating before calling."""
    if not isinstance(message, str) or not message.strip():
        raise ValueError("message: cannot be empty")
    if not isinstance(target, str) or not target.strip():
        raise ValueError("target: required")
    # BOTH FIELDS, either one sufficient. `images` is the flat path list every
    # entry on disk carries; `attachments` is the same paths with the filename
    # and the kind the browser knew, which is what the fired run's `<pane-shot>`
    # block needs to draw a receipt row rather than a raw path. Each is derived
    # from the other when only one arrived — see `_attachments`.
    images = _images(images)
    attachments = _attachments(attachments, images)
    if not images:
        images = [a["path"] for a in attachments]
    # A FOLDER TO CREATE MUST SAY WHERE (Akshil, 2026-09-18). `abspath` resolves
    # anything that is not already absolute against THIS PROCESS'S cwd — which
    # is the server's, not the reader's — so a bare `123` typed into the New
    # task card's folder field became a folder inside the checkout the server
    # happens to be running from. He got
    # `…/fused-render-wt/agent-20260918-tasks-and-new-task/123`.
    #
    # THE SAFETY NET IS HERE, not in the card. The card has its own rule about
    # when to OFFER the create (`isPathShapedQuery`), and that is UX: it stops
    # the offer being made. This stops the folder being made, for every caller —
    # the calendar, the API, a page built against a future client — and it is
    # the one of the two that can be relied on.
    #
    # Only for a CREATE. An existing target that resolves relative to the server
    # is still resolved: it names something that is already there, the caller has
    # been getting that answer for as long as this function has existed, and
    # taking it away now would refuse folders that work today.
    if create_target and not _names_a_place(target):
        raise ValueError(
            "target: a new folder needs a full path — "
            f"{str(target).strip()!r} names no place to create it in. "
            "Start with / or ~/.")
    target = os.path.abspath(os.path.expanduser(target))
    # The new folder is only CHECKED here; it is made at the very bottom, right
    # before the entry is stored. Everything between this point and there can
    # still refuse the request (a cron line that will not parse, an unreadable
    # due date, an unknown permission mode), and a directory made up here would
    # outlive that refusal — the user gets a 400 and an empty folder they never
    # asked for. Deciding now and acting last keeps the create path all-or-
    # nothing without a rollback that could delete someone else's work.
    make_target = False
    if not os.path.exists(target):
        if not create_target:
            raise ValueError(f"target: no such file or directory: {target}")
        parent = os.path.dirname(target)
        # abspath has already collapsed "." and "..", so a basename of either is
        # only reachable at the filesystem root — where there is nothing to make.
        if not os.path.basename(target) or os.path.basename(target) in (".", ".."):
            raise ValueError(f"target: no such file or directory: {target}")
        if not os.path.isdir(parent):
            raise ValueError(
                f"target: only one new folder can be created, and {parent} "
                "does not exist either")
        make_target = True

    repeats = (repeats or "").strip()
    if rule is not None and repeats:
        raise ValueError("rule: cannot be combined with `repeats` — a message "
                         "repeats one way or the other, not both")
    spec = None
    if rule is not None:
        # Validated here as well as in the router, because the router is not the
        # only caller and a rule that reaches the store unreadable becomes a
        # template that stops firing with nobody to tell.
        spec = recur.validate_rule(rule)
        if due is None:
            raise ValueError("rule: needs `due` — the date and time of the "
                             "first run, which is what the repeat counts from")
        when = due if isinstance(due, datetime) else parse_due(due)
        if when.tzinfo is None:
            when = when.astimezone()
        when = when.astimezone(timezone.utc)
        # NO catch-up-bound refusal here, unlike a one-shot below. An anchor in
        # the past is a perfectly ordinary way to say "every other Monday, on
        # the phase that started last Monday" — the anchor sets the pattern, the
        # LATEST slot at or before now is materialized once as a catch-up (see
        # `_catch_up_base`), and the series then continues from now. A past
        # anchor sets the phase AND runs, exactly the way a past one-shot does.
    elif repeats:
        # Parse errors surface here, at creation, with the field named —
        # never later in the loop against a stored line nobody can see.
        line = cron.parse(repeats)
        when = _from_local(line.next_after(_local_naive(_now())))
    else:
        when = due if isinstance(due, datetime) else parse_due(due)
        if when.tzinfo is None:
            when = when.astimezone()
        when = when.astimezone(timezone.utc)
        # A DUE TIME IN THE PAST IS ACCEPTED, and stored as the time the user
        # picked. This used to be refused past the catch-up bound, and the
        # refusal was right for as long as the bound was: an entry that would be
        # swept to `missed` on the very next tick is better refused than accepted
        # and silently dropped.
        #
        # With catch-up unbounded there is nothing to refuse it FOR. Picking a
        # date days back on the calendar now means "run this, and file it under
        # then" — the due time is recorded as given so history reads truthfully,
        # and because the queue runs in due order (`_claim_due`) a past due time
        # sorts ahead of everything later, which puts it at the head of the queue
        # and sends it on the next tick.
        #
        # An operator who has set FUSED_RENDER_SCHEDULE_MAX_LATE is the one case
        # where this can still be stored only to expire. It is still accepted:
        # the bound is theirs, the sweep applies it, and `missed` says plainly
        # what happened — where a refusal here would report a policy the caller
        # did not set as if the date were malformed.

    from fused_render.agent_backends import registry as _registry
    backend = str(backend or "").strip()
    if backend and not _registry.is_known(backend):
        raise ValueError("backend: expected one of "
                         + ", ".join(repr(b) for b in _registry.ORDER))
    from fused_render.agent_backends import roots as _roots
    mode = _roots.canonical_permission_mode(permission_mode) or _SCHEDULED_PERMISSION_MODE
    if mode not in PERMISSION_MODES:
        raise ValueError(f"permission_mode: expected one of {PERMISSION_MODES}")

    # THE MESSAGE THIS ONE WAS TYPED BEHIND, and it has to name a real one. A
    # follower borrows its leader's task key and its leader's session, so an id
    # that names nothing would be a message filed under a row that does not
    # exist — refused here, with the field named, exactly like every other thing
    # a caller can get wrong. The check is a moment old by the time the entry is
    # stored (the leader can be cancelled in between) and that is fine: an
    # erased leader is a case every reader already handles by leaving the
    # follower to stand alone.
    follow_of = str(follow_of or "").strip()
    if follow_of:
        with _lock:
            leader = next((e for e in _read()
                           if str(e.get("id") or "") == follow_of), None)
        if leader is None:
            raise ValueError(
                f"follow_of: no scheduled message with id {follow_of!r}")
        # A follower is the next line of its leader's conversation, so it
        # goes to the leader's agent — and naming another one is refused the
        # way a session's mismatch is (below): one conversation, one agent.
        leads = _entry_backend(leader)
        if backend and backend != leads:
            raise _mismatch(leads, "this conversation")
        backend = leads

    # THE PIN (see the docstring): resolved once, here, and stored. A session
    # already belongs to an agent (invariant 8) and its owner comes FIRST: a
    # caller naming another agent is refused rather than stored, because the
    # entry would then say one agent while `agent._start` resumed on the other
    # and the send gate checked the wrong switch. Refused only on EVIDENCE
    # (`session_owner`: a record or a transcript root) — a session nothing has
    # recorded yet, a Copilot run seconds old, is not "Claude's" just because
    # Claude is what a blank reads as; that fallback only fills a blank.
    # Anything else takes the Preferences default, which is enabled by
    # construction.
    if session_id:
        owner = session_owner(session_id, target)
        if owner and backend and backend != owner:
            raise _mismatch(owner, "this session")
        backend = backend or owner or _registry.DEFAULT
    # BOTS RUN ON CLAUDE (owner Q7): a bot's task never takes the Preferences
    # default, and naming another agent for one is refused — `_bot_exempt`'s
    # pass through the Claude switch is only ever a Claude pass.
    if str(bot or "").strip():
        if backend and backend != _registry.CLAUDE.id:
            raise BackendRefused({"error": "bots run on Claude",
                                  "reason": "unsupported", "backend": backend})
        backend = _registry.CLAUDE.id
    backend = backend or _registry.default_id()
    if not _registry.is_enabled(backend) and not _bot_exempt(backend, bot):
        raise BackendRefused(_registry.disabled_error(backend))
    # Plan mode needs a plan card to approve, which only some agents have
    # (§7 caps.plan_mode) — refused here in the words `routers/claude_agent`
    # uses, rather than failing at send time with nobody watching.
    if mode == "plan" and not _registry.get(backend).caps.plan_mode:
        raise BackendRefused({
            "error": f"plan mode is not available for {_registry.get(backend).label}",
            "reason": "unsupported", "backend": backend})
    # A model another agent offers fails only when the turn spawns, with
    # nobody watching (a scheduled task) — refused here instead, the same
    # rule the pickers apply (`registry.foreign_model_error`).
    foreign = _registry.foreign_model_error(backend, model)
    if foreign is not None:
        raise BackendRefused(foreign)

    # No vocabulary check: the one word anything writes is "chat" (the chat
    # admission), and a store that refused an unknown one would be this layer
    # holding a list of its callers. Normalised like every other string here so
    # "absent", None and "  " are the one thing they mean.
    origin = str(origin or "").strip()
    # `bot` is WHICH BOT ASKED FOR THIS MESSAGE (bots/bot.py `build` through
    # `/api/tasks/create`): its id, "" for everything else. Stored like `origin`,
    # only when there is one. The tasks listing hands it back on the row (`bot`),
    # which is how a bot's panel lists the tasks it started.
    bot = str(bot or "").strip()

    entry = {
        # Due-time-ordered id: the store is a list a human may well read, and an
        # id that sorts the way the schedule does is worth more here than an
        # opaque uuid. Same shape agent.py uses for a run id — a timestamp plus
        # three random bytes, so two messages due the same second still differ.
        "id": when.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(3).hex(),
        "target": target,
        "message": message,
        "due": when.isoformat(),
        "session_id": session_id or "",
        # WHERE that id came from, and False unless the caller says otherwise —
        # a chat handoff is the ordinary case, and only `_chain_session` ever
        # mints this. `and` the id itself so the marker can never outlive it: a
        # provenance for nothing is a claim the form would have to second-guess.
        "session_learned": _flag(session_learned) and bool(session_id or ""),
        "permission_mode": mode,
        # WHICH Claude runs the turn, and how hard: handed to `spawn_helper` by
        # `_send` exactly as the direct spawn used to hand them. "" is "no flag"
        # — the session detects its own defaults — and stays the answer for
        # every creator with no opinion.
        #
        # TWO creators now supply them. The new-app composer's pickers
        # (routers/apps.py) always did; the Tasks form's More options row does
        # as of 2026-09-03, which also closes the hole the old note here
        # described: editing a task is cancel + re-create, so a form that could
        # not re-state these silently reset them to the defaults on every edit.
        # The form prefills both off the entry and sends them back, so an edit
        # now carries the choice across instead of quietly dropping it.
        "model": str(model or ""),
        "effort": str(effort or ""),
        # Which agent (D2) — see the docstring; resolved and validated above.
        "backend": backend,
        # The user's own words, both optional and both "" by default. Read
        # through `_text` because the router hands this module the request body
        # unvalidated, exactly as it does for every other field here.
        "title": _text(title),
        "description": _text(description),
        # Task-shot paths, already validated into shots_dir() residents by
        # `_images` above. Stored on the entry (and copied onto every
        # occurrence) so the send path and an edit both read them off the row.
        "images": images,
        # The same attachments, with the two facts a path does not carry: the
        # NAME the user recognises (a stored path is a minted timestamp) and the
        # KIND the browser settled (a `.tif` the upload endpoint transcoded is a
        # picture whose extension says otherwise). Read by
        # `_attachments_block` to write the claude page's own `<pane-shot>`
        # block, which is what makes the fired turn render receipt rows in the
        # chat instead of a list of paths (D619).
        "attachments": attachments,
        # Threading, not scheduling: whether each run of a REPEAT opens its own
        # session. Stored on one-shots too (as False) so every entry has the
        # same shape and the form reads it back the same way — a one-shot has
        # one run, so there is nothing for it to mean there.
        "new_task_each_run": _flag(new_task_each_run),
        # "RUN THIS NOW", not "run this at a time I chose". The New task form
        # sets it when the card was opened from the List or the Board and the
        # user never touched the when-row: the message is due now because now is
        # what the form defaults to, not because anybody planned it for now.
        #
        # It changes nothing about WHEN this runs — the scheduler still reads
        # `due` and only `due`. It exists so the CALENDAR can tell the two apart:
        # a grid of everything anyone ever typed into the Tasks page is not a
        # plan, and a task nobody scheduled has no business drawing a chip on it
        # (Akshil, 2026-08-23). See `_scheduled_message` in the tasks router,
        # which carries it onto the message the calendar reads.
        #
        # Only ever true on a one-off: touching the repeat tick IS choosing a
        # time, so the form never sends it alongside a rule.
        "immediate": _flag(immediate) and not (repeats or spec is not None),
        # SKIP THE QUEUE — the only field the project queue adds to an entry,
        # and the only part of that feature that cannot be derived from the
        # disk (project_queue.py's docstring says why everything else is).
        # False for every entry anybody creates: priority is a thing the user
        # asks for on work that is already waiting, never a property a new
        # message is born with. `set_priority` is what turns it on.
        #
        # Stored flag-agnostically, like every other field here, and read for
        # DISPLAY only: what actually runs next in a folder is the queue
        # manager's index, not this flag (PR 2, 2026-09-17).
        "priority": _flag(priority),
        # WHEN RUN NOW WAS PRESSED ON THIS MESSAGE — "" until it is, and never
        # set by anybody creating one.
        #
        # `due` is a fact about the ASK and never moves (`run_now`'s docstring
        # says why: a message that ran early is a message that ran early, and
        # the calendar draws the chip on the day the user picked). But Run now
        # on a message due TOMORROW, in a folder somebody else is holding, has
        # to leave something behind that says the user asked for it now —
        # otherwise the entry is skipped to the head of a line it is not even
        # in, every reader still sees `upcoming`, and the scheduler waits for
        # tomorrow (browser QA, 2026-09-12).
        #
        # So: a second stamp beside `due`, never instead of it. Everything that
        # asks "is this waiting to go RIGHT NOW" reads the earlier of the two
        # (`_queue_due`, `tasks._queue_at`);
        # everything that asks "when was this scheduled for" — the calendar,
        # `_next_run`, the row's own time — reads `due` and is untouched.
        #
        # Only ever WRITTEN under the flag (run-now's queued arm is the only
        # thing that produces one), stored flag-agnostically like `priority`
        # above, and NEVER inherited: a restore clears it and a materialized
        # occurrence is born without one.
        "run_now_at": "",
        # THE ENTRY THIS MESSAGE WAS TYPED BEHIND — "" for all but one shape.
        # A chat with no session yet whose first message was queued IS a task
        # (`pending:<entry-id>`), and the second message typed into it has
        # nothing else to name: no session exists to continue, and a fresh entry
        # of its own would fork a second row beside the very chat it was typed
        # into (browser QA, 2026-09-12). Naming the leader is what keeps the two
        # messages one task — the one-off twin of `template_id` +
        # `_chain_session`, which is how a repeat's runs 2..N find their thread.
        #
        # Stored flag-agnostically like `priority` above, and only ever WRITTEN
        # under the flag: the client passes it from the admission answer, and
        # admission is the only thing that produces a queued first message. So
        # with the flag off the field is absent from everything in the store and
        # every reader of it is a no-op.
        "follow_of": follow_of,
        "state": RECURRING if (repeats or spec is not None) else PENDING,
        # "" on a one-shot; the cron line on a template. An OCCURRENCE never
        # carries it — the link runs the other way, through `template_id`.
        "repeats": repeats,
        # None on a one-shot and on a cron template; the structured repeat on a
        # rule template. Carried beside `repeats` rather than instead of it so
        # an existing store keeps reading exactly as it did.
        "rule": spec,
        "created": _now().isoformat(),
        "fired": "",
        "run_id": "",
        "error": "",
        # `state` says whether the message was SENT; `turn` says how the session
        # it started then went — "" until the turn ends, else ok/failed/cancelled.
        # Two fields because they fail independently and the difference matters:
        # a message can send perfectly and its turn still die on the first tool
        # call, and reporting that as a send failure would send the user looking
        # in the wrong place.
        "turn": "",
        # WHEN the turn's verdict landed — stamped by the same write that fills
        # `turn` in, "" until then. The Tasks page compares it against the
        # transcript's tail: activity meaningfully after this moment is new
        # work, not the verdict's own closing echo.
        "turn_at": "",
        # The Claude Code session this message's turn actually ran in, filled in by
        # the watcher from the run's first reporting tick. Distinct from
        # `session_id` above (the input) precisely so a fresh send does not end up
        # looking like a continuation, and it is what the page links to the Inbox
        # with — that app addresses a session by this id and nothing else.
        "claude_session_id": "",
    }
    # WRITTEN ONLY WHEN THERE IS ONE, unlike every field above it. The absence
    # is the meaning — "nobody's chat queued this, somebody scheduled it" — and
    # a stored `"origin": ""` would be the same sentence said in a way that
    # changes the bytes of every entry main writes. Same rule as `host_sent`.
    if origin:
        entry["origin"] = origin
    if bot:
        entry["bot"] = bot
    if strict_mcp:
        # Run lean (`--strict-mcp-config`), whatever the Preferences default is
        # — App Doctor's tasks. Written only when true, like `bot`.
        entry["strict_mcp"] = True
    if retry_of is not None:
        entry["retry_of"] = str(retry_of)
    if fresh_host:
        entry["fresh_host"] = True
    if resay_of:
        entry["resay_of"] = str(resay_of)
    if auto_retry:
        entry["auto_retry"] = True
    if spec is not None:
        # The first run of the series, kept where materialization cannot move
        # it — see the docstring. Every occurrence is "the anchor plus k steps",
        # so this is the field the whole schedule hangs off.
        entry["anchor"] = when.isoformat()
        # How many occurrences this template has MATERIALIZED, which is what
        # `count` is measured against. Skipped ones count: "ends after 13
        # occurrences" is a promise about the runs the schedule puts on the
        # calendar, and deciding to skip one is a decision about a run that was
        # scheduled. Counting only the ones that fired would quietly extend the
        # series every time the app was closed at the wrong moment.
        entry["made"] = 0
    if make_target:
        # LAST, after every validation above has had its chance to refuse: from
        # here on the only thing left is writing the entry, so the folder and
        # the task appear together or neither does.
        try:
            # mkdir, not makedirs: the one-level rule is enforced by the call
            # itself, so a parent that vanished since the check above raises
            # rather than being invented.
            os.mkdir(target)
        except FileExistsError:
            # Someone else made it in the meantime, which is the outcome asked
            # for. Only a non-directory is a problem, and os.path.exists above
            # would not have missed one that was already there.
            if not os.path.isdir(target):
                raise ValueError(
                    f"target: {target} exists and is not a folder") from None
        except OSError as exc:
            raise ValueError(f"target: could not create {target}: {exc}") from exc
    with _store_lock():
        entries = _read()
        entries.append(entry)
        _write(entries)
    _sync_wake()
    if repeats or spec is not None:
        # First occurrence, immediately — so the schedule the user just wrote
        # is visible (and wake-synced) without waiting for the next tick.
        _materialize(_now())
    # AFTER materialization, so a repeat anchored in the past rings for the
    # catch-up occurrence that pass just created rather than for the template
    # (which never fires). Reads the store rather than testing `entry`, for the
    # same reason. A future-dated message rings nothing and waits for its time.
    _ring()
    return entry


def cancel(entry_id: str) -> dict | None:
    """Cancel a pending entry or a recurring template; return it, or None if
    there is nothing cancellable under that id. A `sending` entry is
    deliberately NOT cancellable — the helper is already away and the turn may
    have started, so "cancelled" would be a claim this module cannot make good
    on.

    Cancelling a TEMPLATE also cancels its pending occurrence: "stop this
    recurring job" means no further runs, and the materialized next run is a
    further run. Cancelling just the OCCURRENCE is also allowed and means the
    opposite — skip this one, keep the schedule (the next materialization pass
    picks up from the skipped time)."""
    cancelled = None
    with _store_lock():
        entries = _read()
        for entry in entries:
            if entry.get("id") != entry_id:
                continue
            if entry.get("state") == PENDING:
                entry["state"] = CANCELLED
            elif entry.get("state") == RECURRING:
                entry["state"] = CANCELLED
                for occurrence in entries:
                    if (str(occurrence.get("template_id") or "") == entry_id
                            and occurrence.get("state") == PENDING):
                        occurrence["state"] = CANCELLED
            else:
                return None
            _write(entries)
            cancelled = entry
            break
    if cancelled is None:
        return None
    _sync_wake()
    # OUT OF THE LINE AS WELL AS OUT OF THE STORE. The manager's index is a
    # pointer table, and a key that no longer names a pending entry is exactly
    # what `reconcile` would drop on its next sweep — telling it now is what
    # stops the folder in front of it being held for a message the user has
    # just cancelled (design.md, the `remove` event).
    _queue_forget(cancelled)
    return cancelled


def _queue_forget(entry: dict) -> None:
    """Tell the manager one entry's task has left its line. Best-effort: the
    write above has happened either way, and `reconcile` is the backstop.

    **BY ENTRY, NEVER BY TASK KEY** (C4, 2026-09-17). `remove(task_key)` drops
    everything filed under a key, and a key is a CONVERSATION, not a message: a
    second message queued for a chat that is running right now is filed under
    the very session that owns the folder. Cancelling it with `remove` released
    a live turn's working tree and pumped the next task straight into it —
    two Claude processes in one tree, from a Cancel press on something that had
    not even started. `forget_entry` names the one line item the user
    cancelled, so an owner mid-turn is untouched. Deleting the TASK is the
    other verb and still uses `remove`: there the turn really is over."""
    manager = _qm() if _pq().enabled() else None
    if manager is None:
        return
    entry_id = str(entry.get("id") or "")
    try:
        # `getattr` while T1's method lands; the keyed removal below is the old
        # behaviour AND the old hazard, kept only so a half-landed tree still
        # cancels something rather than raising.
        forget = getattr(manager, "forget_entry", None)
        if forget is not None and entry_id:
            forget(entry_id)
        else:
            manager.remove(_task_key(entry))
    except Exception:  # noqa: BLE001 — a stale line is a pump, not a loss
        logger.debug("could not drop %s from its queue line",
                     entry.get("id"), exc_info=True)


def restore(entry_id: str) -> dict | None:
    """Un-skip a skipped occurrence: `cancelled` -> `pending`, if its time has
    not passed. Returns the restored entry, or None when there is nothing
    restorable under that id.

    Only OCCURRENCES restore, and only under a template that is still
    recurring — restoring a one-shot the user cancelled outright would be an
    undo feature, which this deliberately is not; a skip is the one cancel
    that names an exception to a rule that is still standing, so it is the one
    worth walking back. The materializer may have already created the NEXT
    occurrence, so a restore can briefly leave two pending under one template;
    the firing loop handles each at its own time, which is exactly what
    "unskip" means."""
    restored = None
    with _store_lock():
        entries = _read()
        templates = {str(e.get("id")): e for e in entries
                     if e.get("state") == RECURRING}
        for entry in entries:
            if entry.get("id") != entry_id:
                continue
            if entry.get("state") != CANCELLED:
                return None
            if str(entry.get("template_id") or "") not in templates:
                return None
            try:
                when = parse_due(entry.get("due"))
            except ValueError:
                return None
            if when <= _now():
                return None
            entry["state"] = PENDING
            entry["error"] = ""
            # NEVER INHERITED, same rule as `priority` on a materialized
            # occurrence: "run it now" was said about the run that was then
            # skipped, and a restored occurrence that came back already at the
            # head of its folder's line is not what anybody asked for.
            entry["run_now_at"] = ""
            _write(entries)
            restored = entry
            break
    if restored is None:
        return None
    _sync_wake()
    # BACK IN THE LINE, but only if it is waiting on a folder rather than on the
    # clock: `restore` refuses an occurrence whose time has passed, so a
    # restored run is due in the FUTURE and is not standing in any line yet —
    # the tick that finds it due is what enqueues it. The call is here for the
    # one case the rule above leaves open (a `run_now_at` stamp surviving on a
    # hand-edited store) and because a manager that is told twice is told once:
    # `enqueue` is idempotent (design.md).
    _queue_readmit(restored)
    return restored


def _queue_readmit(entry: dict) -> None:
    """Put one entry's task back in its folder's line, if it is due. Best-effort
    — the tick is the backstop, and it re-enqueues every due entry it finds."""
    manager = _qm() if _pq().enabled() else None
    if manager is None:
        return
    pq = _pq()
    folder = pq.queue_key(str(entry.get("target") or ""))
    if not folder:
        return
    try:
        if _queue_due(entry, parse_due(entry.get("due"))) > _now():
            return
        manager.enqueue(folder, _task_key(entry), str(entry.get("id") or ""))
    except Exception:  # noqa: BLE001 — the next tick enqueues it anyway
        logger.debug("could not put %s back in its queue line",
                     entry.get("id"), exc_info=True)


# ---------------------------------------------------------------- the queue
#
# With catch-up unbounded, opening the app after a week away can find real work
# waiting — which is only safe if the user can SEE it and stop it. These two
# functions are that surface; the shell raises one popover from them on open
# (never one per message) with cancel-each and cancel-all.


def _queue_order(entries: list[dict], now: datetime) -> list[tuple[datetime, str, dict]]:
    """Past-due pending entries, in the order `_claim_due` will send them.

    Deliberately the same key — due time, id breaking ties — because a queue
    listed in one order and run in another is worse than no queue at all.

    NOT THE FOLDER'S LINE. With the project queue on, what runs next in a
    working tree is the queue manager's index and a pass simply hands it what
    came due (`_tick_queued`); this list is "everything past due", in the order
    the sweep offers it, and that order is the same with the flag on or off.

    Entries past an explicit bound are left out: they are not waiting to run,
    they are waiting to be swept to `missed`."""
    queued: list[tuple[datetime, str, dict]] = []
    for entry in entries:
        if entry.get("state") != PENDING:
            continue
        try:
            when = parse_due(entry.get("due"))
        except ValueError:
            continue
        when = _queue_due(entry, when)
        if when > now:
            continue
        bound = _entry_bound(entry)
        if bound is not None and when < now - timedelta(seconds=bound):
            continue
        queued.append((when, str(entry.get("id") or ""), entry))
    queued.sort(key=lambda item: (item[0], item[1]))
    return queued


def queue(now: datetime | None = None) -> dict:
    """What is waiting and what is in flight: `{"queued": [...], "running": [...]}`.

    * **queued** — past-due `pending` entries, in run order. Not "everything
      scheduled": a message due tomorrow is not queued, it is scheduled, and
      showing it here would make the cancel-all button mean something the user
      did not ask for.
    * **running** — entries in `sending`, i.e. claimed but not yet spawned.
      Narrow on purpose. A `sent` entry with a live turn is running too, but it
      has its own cancel (the job registry's ✕, which really does stop the run)
      and it is past the point this surface can withdraw it.

    A plain read, like `list_entries`: no materialize, no coalesce, no claim.
    The tick owns every state change, and a GET that mutated the store would
    make merely LOOKING at the queue change what runs."""
    now = now or _now()
    with _lock:
        entries = _read()
    running = [e for e in entries if e.get("state") == SENDING]
    running.sort(key=lambda e: str(e.get("fired") or e.get("due") or ""))
    return {"queued": [entry for _, _, entry in _queue_order(entries, now)],
            "running": running}


def cancel_queued(entry_ids=None, all_queued: bool = False,
                  now: datetime | None = None) -> dict:
    """Drop queued messages: `{"cancelled": [id...], "refused": [id...],
    "reasons": {id: why}}`.

    **The claim race is the whole design problem here**, and the answer is to
    refuse rather than to force. The tick claims an entry (`pending` ->
    `sending`) immediately before spawning its helper, so between the moment the
    user reads the queue and the moment they press Cancel, an entry can be away.
    Cancelling it then would be a claim this module cannot make good on — the
    process is launched, the turn may have started — and writing `cancelled`
    over `sending` would additionally destroy the record the stuck sweep needs
    to report an interrupted send.

    So the transition allowed is exactly `pending` -> `cancelled`, decided on a
    fresh read under `_lock` — the same lock and the same re-read `_claim` uses.
    One of the two wins and the other sees the loser's state: cancel first and
    the claim returns None (the tick skips it), claim first and cancel refuses
    it as already running. Neither can leave a half-cancelled entry.

    `all_queued` means the entries `queue()` would list right now, recomputed
    under the lock rather than trusted from the client — "cancel all" must mean
    the queue as it is, not the queue as the page last drew it, or a message
    that came due in between would be cancelled without ever being shown.

    Cancelling a recurring OCCURRENCE means what it means everywhere else in
    this module: skip this one, keep the schedule."""
    now = now or _now()
    cancelled: list[str] = []
    refused: list[str] = []
    reasons: dict[str, str] = {}
    with _store_lock():
        entries = _read()
        by_id = {str(e.get("id") or ""): e for e in entries}
        if all_queued:
            targets = [entry_id for _, entry_id, _ in _queue_order(entries, now)]
        else:
            targets = [str(i) for i in (entry_ids or []) if isinstance(i, str)]
        changed = False
        for entry_id in targets:
            entry = by_id.get(entry_id)
            if entry is None:
                refused.append(entry_id)
                reasons[entry_id] = "no scheduled message with that id"
                continue
            state = entry.get("state")
            if state == PENDING:
                entry["state"] = CANCELLED
                cancelled.append(entry_id)
                changed = True
            elif state == SENDING or (state == SENT and not entry.get("turn")):
                refused.append(entry_id)
                reasons[entry_id] = ("already running — it was claimed for "
                                     "sending before this cancel arrived")
            else:
                refused.append(entry_id)
                reasons[entry_id] = f"already {state}"
        if changed:
            _write(entries)
    if changed:
        _sync_wake()
    # OUT OF THE LINE TOO, one by one (M5, 2026-09-17). The single `cancel`
    # next door has always told the manager; this one — the Tasks page's
    # "cancel all", and every multi-select cancel — wrote `cancelled` into the
    # store and left the keys standing in their folders' lines, so the folder
    # in front of them stayed held for messages the user had just cancelled
    # until the next `reconcile` swept them.
    for entry_id in cancelled:
        entry = by_id.get(entry_id)
        if entry is not None:
            _queue_forget(entry)
    return {"cancelled": cancelled, "refused": refused, "reasons": reasons}


def set_priority(entry_ids: list[str], value: bool) -> dict:
    """Run next (or un-promote): `{"updated": [id...], "refused": [id...]}`.

    **IT IS A FLAG FOR THE PAGE, NOT THE ORDER** (PR 2, 2026-09-17). "Play
    next" is the queue manager's `skip` — it moves the task to index 0 of its
    folder's line, and newest press wins because the array says so. This writes
    the bool the Tasks page and the calendar draw a promoted row with, and
    nothing here decides what runs.

    **Only a PENDING entry can be skipped**, and every other state is refused
    rather than silently ignored. That is the same line `cancel_queued` draws
    and for the same reason: an entry the tick has already claimed is away, and
    moving it up the line it has left would be a promise about a message that
    is not in the line any more. A `sent`, `cancelled` or `missed` entry has no
    line to be at the head of at all.

    The write is flag-agnostic — the field is stored either way (see `create`)
    — and so is the ring, which is why this is safe to call with the project
    queue off: an entry marked priority that nothing reads is an entry in the
    order it was already in.

    **Rings both bells.** `wake()` because the head of a folder's line may have
    just changed and the loop is otherwise up to 30 seconds away from noticing;
    `tasks_watch.notify` because the Tasks page draws the position and a skip
    that takes a poll interval to appear reads as a button that did nothing.
    Both after the lock, never inside it.
    """
    wanted = [str(i) for i in (entry_ids or []) if isinstance(i, str) and i]
    value = value is True
    updated: list[str] = []
    refused: list[str] = []
    keys: set[str] = set()
    with _store_lock():
        entries = _read()
        by_id = {str(e.get("id") or ""): e for e in entries}
        changed = False
        for entry_id in wanted:
            entry = by_id.get(entry_id)
            if entry is None or entry.get("state") != PENDING:
                refused.append(entry_id)
                continue
            updated.append(entry_id)
            # `by_id` rather than a second read: a follower is filed under the
            # row its leader owns, and this is the map that answers that.
            keys.add(_task_key(entry, by_id))
            if value:
                # Written even where the flag is already set: the press has
                # happened, and `skip` — which is what actually moves the line
                # — is not idempotent in the same way.
                entry["priority"] = True
                changed = True
            elif _flag(entry.get("priority")) or entry.get("priority_at"):
                entry["priority"] = False
                # Swept as it is touched: nothing reads the stamp any more, and
                # an un-promote is the one write that is sure to see the entry.
                entry.pop("priority_at", None)
                changed = True
        if changed:
            _write(entries)
    if updated:
        wake()
        _notify(keys)
    return {"updated": updated, "refused": refused}


def _set_if_pending(entry_id: str, **fields) -> bool:
    """Write `fields` onto an entry only while it is still PENDING, in one step
    under the store lock `_claim` takes — so a press can never restate the
    settings of a send the scheduler has already claimed (it would read one
    model and have run on another, D1707). True when written."""
    with _store_lock():
        entries = _read()
        for entry in entries:
            if entry.get("id") == entry_id:
                if entry.get("state") != PENDING:
                    return False
                entry.update(fields)
                _write(entries)
                return True
    return False


def _update(entry_id: str, **fields) -> None:
    """Merge `fields` into one entry, re-reading under the lock so a concurrent
    cancel or create is not clobbered by a stale copy."""
    written = False
    with _store_lock():
        entries = _read()
        for entry in entries:
            if entry.get("id") == entry_id:
                entry.update(fields)
                _write(entries)
                written = True
                break
    if written:
        _sync_wake()


# --------------------------------------------------------------- the firing


def _queue_due(entry: dict, when: datetime) -> datetime:
    """When this entry joined the LINE — `when` (its due time), or the moment
    Run now was pressed on it if that came first.

    THE ONE PLACE the two stamps are reconciled, so "due for queue purposes"
    cannot drift from "due" by accident. `due` itself is never rewritten (see
    `run_now`), so a message the user asked for now while its folder was busy
    would otherwise be invisible to every reader of the line — `_claim_due`
    would not consider it, `_queue_order` would not list it, and the row would
    read `upcoming` while the answer to the gesture said `queued`.

    An unreadable stamp is no stamp: the entry keeps its own due time, which is
    the same direction every other defensive read here takes.

    FLAG OFF, THE STAMP IS NOT READ. Run now on a busy folder only ever writes
    it under the flag, and a reader that honoured it once the pref was turned
    off would send a message due next Tuesday on the first flag-off tick
    (flag-off audit, 2026-09-12). Off, an entry is due when `due` says."""
    if not _pq().enabled():
        return when
    stamp = str(entry.get("run_now_at") or "")
    if not stamp:
        return when
    try:
        asked = parse_due(stamp)
    except ValueError:
        return when
    return min(when, asked)


def _claim_due(now: datetime) -> list[str]:
    """`_sweep_due` plus the orphan resolution it leaves out, as one step for
    callers that only want the sweep (tests, mostly). `tick` composes the two
    itself."""
    due, orphans = _sweep_due(now)
    _resolve_orphans(orphans)
    return due


def _resolve_orphans(orphans: list[dict]) -> None:
    """Resolve each orphan on its own: a failure on one (`_close_unwatched`
    reports and rings, and any of that can raise OSError) is logged and must
    not stop the rest, nor the dispatch that follows."""
    for entry in orphans:
        try:
            _resolve_orphan(entry)
        except Exception:  # noqa: BLE001
            logger.warning("could not resolve orphaned turn %s", entry.get("id"),
                           exc_info=True)


def _sweep_due(now: datetime) -> tuple[list[str], list[dict]]:
    """Move every entry that should act now out of `pending`, and return the
    ones to actually send.

    ONE locked read-modify-write for the sweep, so a tick that spawns nothing
    still persists its `missed` verdicts.

    **The due entries are returned STILL PENDING, and each is claimed
    individually right before its own spawn** (`_claim`). Claiming the whole
    batch here was the first shape and it was wrong in a way that inverts the
    point of claiming at all: `tick` spawns sequentially, so a process that died
    inside the first helper left every SIBLING persisted as `sending` with no
    spawn behind it — and the stuck sweep then reported them interrupted, so
    messages that had never been attempted were never sent. Claiming protects
    the ONE message actually in flight; anything not yet attempted must stay
    `pending` so the next tick (or the next launch) still sends it.

    The events this pass decides on are collected and emitted AFTER the lock
    (`_emit` takes its own), so the two locks are never nested."""
    due: list[tuple[datetime, str, dict]] = []
    announce: list[tuple[str, dict, str]] = []
    orphans: list[dict] = []
    with _store_lock():
        entries = _read()
        changed = False
        for entry in entries:
            state = entry.get("state")
            if state == SENDING:
                # Left behind by a process that died between claim and spawn.
                # Reported, never retried — see the module docstring.
                fired = entry.get("fired") or ""
                try:
                    stuck_since = parse_due(fired)
                except ValueError:
                    stuck_since = None
                if stuck_since and (now - stuck_since).total_seconds() > _SENDING_STUCK_S:
                    entry["state"] = ERROR
                    entry["error"] = ("interrupted: the app stopped between "
                                      "claiming this message and sending it")
                    announce.append((EVENT_FAILED, dict(entry), entry["error"]))
                    changed = True
                continue
            if state == SENT and not entry.get("turn"):
                # Sent, with the turn still open. In a live process that is the
                # NORMAL shape of a running turn and `_watch_turn` owns it; with
                # nothing watching, the process that was watching died mid-turn and
                # nobody is ever coming back for it.
                #
                # `_close_unwatched` is the in-process floor under an ending watch
                # and cannot cover this — the whole thread went with the process —
                # so the sweep is the only place a restart can notice. Left alone
                # the entry costs the user three separate things: the page reads
                # `Running…` for ever, no toast ever says what happened, and its
                # session stays in `_busy_sessions`, so the NEXT scheduled message
                # to that conversation is held back tick after tick until the
                # catch-up bound gives up and calls it missed.
                #
                # `state` stays SENT because that is true — the message did go —
                # and `turn` becomes `unknown`, the same verdict and the same word
                # `_close_unwatched` uses for a watch that ended without one.
                if (_is_watched(str(entry.get("id") or ""))
                        or _watcher_alive(entry, now)):
                    continue
                # Decided AFTER the lock: following a run means polling it, and
                # nothing slow belongs under the store's flock.
                orphans.append(dict(entry))
                continue
            if state != PENDING:
                continue
            try:
                when = parse_due(entry.get("due"))
            except ValueError:
                entry["state"] = ERROR
                entry["error"] = f"unreadable due time: {entry.get('due')!r}"
                announce.append((EVENT_FAILED, dict(entry), entry["error"]))
                changed = True
                continue
            when = _queue_due(entry, when)
            if when > now:
                continue
            # The bound is per-entry and USUALLY None — nothing expires, missed
            # work queues (see the module docstring). A number gets here two
            # ways: an operator's FUSED_RENDER_SCHEDULE_MAX_LATE, or an
            # occurrence written by an older version whose `max_late` field
            # survives in the store. Both mean the same thing here and are read
            # the same way, defensively, in `_entry_bound`.
            bound = _entry_bound(entry)
            if bound is not None and when < now - timedelta(seconds=bound):
                changed = True
                entry["state"] = MISSED
                entry["error"] = (
                    "skipped: the app was not running at this time "
                    "(recurring runs are never sent late)"
                    if entry.get("template_id") else
                    "not sent: the app was not running between "
                    "this time and the catch-up bound")
                announce.append((EVENT_MISSED, dict(entry), entry["error"]))
                continue
            # Due and sendable. Left PENDING — `_claim` takes it, one at a time.
            # The entry travels with its sort keys because the project queue's
            # order reads a field off it; `entries` is this call's own copy and
            # nothing writes to it after the lock, so carrying it out is safe.
            due.append((when, str(entry["id"]), entry))
        if changed:
            _write(entries)
    for kind, entry, detail in announce:
        try:
            _emit(kind, entry, detail)
        except Exception:  # noqa: BLE001 - a verdict's announcement never blocks a send
            logger.warning("could not announce %s for %s", kind, entry.get("id"),
                           exc_info=True)
    if changed:
        try:
            _sync_wake()
        except Exception:  # noqa: BLE001
            logger.warning("wake sync failed after the sweep", exc_info=True)
    # BY DUE TIME, not by store order. The store is in creation order, and the two
    # disagree the moment a catch-up pass finds several messages overdue at once:
    # something scheduled this morning for tonight would go before something
    # scheduled at lunch for 2pm. It matters most for same-session sends, where the
    # hold in `tick` turns "which goes first" into "which conversation turn happens
    # first", but a batch firing in the order the user asked for is the right
    # behaviour for all of them. Ties break on the id, itself due-time-derived.
    #
    # WHAT RUNS NEXT IN A FOLDER IS NOT DECIDED HERE, flag on or off: the sweep
    # offers the due entries in due order and the queue manager's index is what
    # puts a skipped one at the head of its folder's line (`_tick_queued`).
    due.sort(key=lambda item: (item[0], item[1]))
    # ORPHANS ARE NOT RESOLVED HERE, under no lock and not between the claim
    # and the return: following a run polls it (`_followable`) and closing one
    # reports and rings, all of which can be slow or raise. The caller does it.
    return [entry_id for _, entry_id, _ in due], orphans


def _claim(entry_id: str, now: datetime, session_id: str = "") -> dict | None:
    """Take ONE entry for sending: `pending` -> `sending`, written before the
    caller spawns anything. Returns the claimed copy, or None if it is no longer
    pending (cancelled between the sweep and here, or already taken).

    The re-read under the lock is what makes that None real rather than
    theoretical: the sweep's verdict is a moment old by the time we get here, and
    a cancel landing in that window must win.

    `session_id` is the conversation a FOLLOWER resolved from its leader at
    dispatch (`_follow_session`), written onto the entry in the same breath as
    the claim and only where the entry has none of its own. The same move
    `_chain_session` makes for a template's next run, and written rather than
    passed straight to the spawn for the same reason: `session_id` is the INPUT
    ("resume this one"), and a row that resumed a conversation without recording
    which one would read afterwards as a fresh send. `session_learned` goes with
    it, because the system worked this id out from a run — nobody chose it."""
    stale = None
    with _store_lock():
        entries = _read()
        for entry in entries:
            if entry.get("id") != entry_id:
                continue
            if entry.get("state") != PENDING:
                return None
            if comeback_retired(entry):
                # THE CONVERSATION WENT ON WITHOUT IT — a reply landed after
                # the limit (another account, the terminal, a Retry now) — or
                # it was booked for a reset days away (`comeback_too_far`).
                # "Continue where it stopped" fired into a chat that is not
                # stopped redoes work, so it is called off instead.
                entry["state"] = CANCELLED
                _write(entries)
                stale = dict(entry)
                break
            entry["state"] = SENDING
            entry["fired"] = now.isoformat()
            if session_id and not str(entry.get("session_id") or ""):
                entry["session_id"] = session_id
                entry["session_learned"] = True
            _write(entries)
            claimed = dict(entry)
            break
        else:
            return None
    _sync_wake()
    if stale is not None:
        _queue_forget(stale)
        _notify(_entry_keys(stale))
        return None
    return claimed


def _fail(entry: dict, reason: str, fix: str | None = None) -> None:
    """One send that did not happen: on the entry, on its job row, in the log.

    `fix` (fused_render/fixes.py): the screen that fixes the cause — an agent
    CLI that is not installed — read off the spawn's answer, never off the
    sentence. Written every time (None included), so an entry that failed
    for a fixable reason and then for another carries no stale button."""
    _update(entry["id"], state=ERROR, error=reason, fix=fix)
    _report(entry["id"], title=_job_title(entry), kind="task", detail=entry["target"],
            state="error", message=reason)
    _emit(EVENT_FAILED, entry, reason)
    # `in_progress` -> `blocked` is a status change like a verdict is.
    _notify(_entry_keys(entry))


def _outgoing(entry: dict) -> str:
    """The entry's message with the file it was scheduled against named in
    front of it, or the message unchanged.

    The Claude page prepends a `<live-app-state>` block to every send a human
    makes, and that block is the ONLY durable record of which FILE a chat is
    about: a transcript's own `cwd` is always the folder, because Claude Code
    keys its session store by cwd and a file has no cwd. Both readers of that
    record — `tasks_store.pane_file`, for which file "open this task" lands on,
    and the template's `_cli_sessions`, for which chats a file is offered —
    find nothing on a scheduled run, because the block is built in browser JS
    at send time and a scheduled run has no browser. The session came from a
    file and then read as if it had come from the folder.

    So the one fact the scheduler actually holds is written in the same shape:
    `entry["target"]`, when it is a file. Nothing else. There is no screen to
    snapshot, no pane shot to take and no annotation to carry, and inventing
    any of them would put a description of a screen nobody was looking at into
    the transcript — the block says plainly that this is a scheduled run.

    A folder target is left alone: the folder is already what the transcript's
    cwd says, so a block naming it would add nothing and claim a pane that
    never existed."""
    message = entry.get("message") or ""
    # A message with no words is left exactly as it is. The block is a PREFIX
    # to something a human said, and prepending it to nothing would send a
    # send that is pure machinery — which every reader here strips back to ""
    # anyway, leaving a turn whose only content the model is asked to answer
    # is a description of a file.
    if not message.strip():
        return message
    state = _outgoing_state(entry)
    return (state + "\n\n" + message) if state else message


def _outgoing_state(entry: dict) -> str:
    """The `<live-app-state>` block alone, or "" for a target that has none.

    Split out of `_outgoing` for `_composed`, which has to put the attachments
    block BETWEEN this one and the user's words — the claude page's own block
    order (`composeOutgoing`), and the order every leading-block strip in the
    system expects."""
    target = entry.get("target") or ""
    if not target or os.path.isdir(target) or not os.path.isfile(target):
        return ""
    state = json.dumps({"entry": target, "scheduled": True})
    return ("<live-app-state>\n"
            "The file this task was scheduled against. No one is at the "
            "screen — this is a scheduled run, so there is no pane snapshot, "
            "no screenshot and no annotation, only the target itself.\n"
            f"{state}\n"
            "</live-app-state>")


def _attachments_block(entry: dict) -> str:
    """The task's attachments as the claude page's own `<pane-shot>` block, or "".

    THE CHAT'S WIRE, NOT A SENTENCE OF OUR OWN (D619). This used to append a
    plain-text tail — "Attached files (read them with the Read tool):" and the
    paths, one per line — and it worked for the model and failed for the human:
    opening the fired task's chat showed the user's turn ending in a list of
    `/Users/…/task-shots/…pdf` temp paths, where the SAME chat renders its own
    attachments as receipt rows (a thumbnail, or 📄 and the file's name, both
    opening the viewer). Same files, two presentations, and the one the user
    could not read was the one they never chose.

    The block the chat writes is the block that renders. The React chat reads
    it back on restore (`paneShotIn` → `shotRestoreReceipt`) and every reader of
    a transcript already strips it from a row title (`tasks_store`,
    `agent.py::_strip_machinery`, `sessionTitle`), because `pane-shot` has been
    in `_MACHINERY_STRIP` all along. Nothing new had to learn anything; the
    scheduler just had to stop inventing a shape.

    Paths, not pixels, exactly as before: the spawned run pre-allows Read of
    ``shots_dir()`` (`_send` passes it as an extra read dir), so the model opens
    the files itself and a repeat re-reads them on every run without the store
    carrying megabytes of base64.

    THE TAG AND THE PAYLOAD SHAPE ARE DUPLICATED, not imported: a template may
    not import fused_render and fused_render may not import a template (SPEC
    PY-15 / D166), so `_PANE_SHOT_TAG` is a second copy of the page's
    `PANE_SHOT_TAG` and the entries are hand-written to the shape `paneShotIn`
    parses. A parity test reads the page's constant out of
    frontend/src/apps/claude/protocol/wire.ts and compares (D146: the
    duplicated rule gets a test, not a comment).

    What the payload leaves out, and why that is safe: `viewNote` is "" (there
    is nothing this picture fails to show — nobody cropped it), and there is no
    `size` (the browser drew every picture it kept, or the upload endpoint
    transcoded it). `paneShotIn` reads whatever parses and every consumer treats
    a missing field as absent, so an entry is exactly `{kind, view, name,
    viewNote}` rather than a row of nulls."""
    shots = [a for a in _stored_attachments(entry) if a.get("path")]
    if not shots:
        return ""
    # WHAT they are, in one word, before the per-kind paragraph — the same
    # three-way choice `paneShotBlock` makes, and for its reason: a list that is
    # nothing but files must not be announced as pictures, and a mixed one has
    # no honest singular noun at all.
    files = sum(1 for a in shots if a["kind"] == "file")
    if files == len(shots):
        noun = "a file" if len(shots) == 1 else "files"
    elif files:
        noun = "attachments"
    else:
        noun = "a picture" if len(shots) == 1 else "pictures"
    what = noun if len(shots) == 1 and noun.startswith("a ") \
        else f"{len(shots)} {noun}"
    payload = json.dumps([{"kind": a["kind"], "view": canonical_fs_path(a["path"]),
                           "name": a["name"], "viewNote": ""} for a in shots])
    # The chat's own two kind sentences, minus the two kinds a scheduled run
    # cannot have: "pane" and "overview" are pictures of a screen taken at send
    # time, and there was no screen (`_outgoing` says so in the block above
    # this one). Saying WHEN they were attached instead: the user chose these
    # files when they wrote the task, which may have been days ago, and a model
    # told "to this message, deliberately" would be reading a claim about a
    # conversation that never happened.
    return (f"<{_PANE_SHOT_TAG}>\n"
            f"The user attached {what} to this task when they scheduled it — "
            "not to a conversation, and nobody is at the screen for this run. "
            "Each entry's `view` is a path to read and `name` is what they "
            "called it. `kind` says what you are looking at: \"image\" is a "
            "picture the user brought in from somewhere else, so it is NOT a "
            "picture of this app; \"file\" is a file that is not a picture at "
            "all — read it as text, and say so plainly rather than guessing if "
            "it is a binary format (xlsx, zip, a PDF) that will not parse.\n"
            f"{payload}\n"
            f"</{_PANE_SHOT_TAG}>")


def _composed(entry: dict) -> str:
    """Everything the scheduler prepends to the user's words, in the claude
    page's own reading order — state block, attachments block, message.

    The inverse of `composeOutgoing` in the React chat (protocol/wire.ts), and the order is that
    function's: the machinery first, the words last. It matters for more than
    tidiness — `tasks_store`'s and `agent.py`'s strips only peel a LEADING
    block, so a block wedged after the message would be read as something the
    user typed and would title the row with itself.

    Kept out of `_outgoing`, which stays exactly what it was: one block, about
    the target, testable on its own."""
    parts = [p for p in (_outgoing_state(entry), _attachments_block(entry)) if p]
    message = entry.get("message") or ""
    if not message.strip():
        # A send that is pure machinery — see `_outgoing`. The blocks are a
        # PREFIX to something a human said, and there is nothing to prefix.
        return message
    return "\n\n".join(parts + [message])


def _host_send(entry: dict) -> dict | None:
    """Hand this entry's message to the session host the conversation ALREADY
    has, and answer `{"run_id": …}`; None means there is no such host and the
    caller should spawn as it always did.

    **NEVER A SECOND PROCESS ON ONE CONVERSATION** (Akshil, 2026-09-12). A chat
    whose host is up and idle between turns is exactly the thing a scheduled
    message for that session used to start a `claude --resume` beside: two hosts
    on one session id, two writers on one transcript, in one working tree. The
    chat's own composer has never done that — a follow-up goes into the live
    host's inbox (`agent._send`) and is absorbed into the session — and this is
    that same path, taken by the scheduler.

    `_live_host` is the question "is there a session I can hand a follow-up to",
    which is true for the whole life of a chat, turn or no turn; `_live_run`
    (turn open) is the wrong one here, because a host idling between turns is
    precisely the case this exists for.

    **A LIVE HOST ALWAYS WINS, AND THE GUEST ADAPTS TO IT** (bugbot HIGH,
    2026-09-12). The round before this one asked the host first whether it could
    serve the message unchanged — an attachment directory it was not granted, an
    effort or a model the entry named and it was not on — and took the spawn
    where it could not. But the spawn is a `claude --resume` on that same session
    **while the idle host is still alive**: two writers on one transcript, which
    is the exact failure this whole path exists to prevent. A mismatch is not a
    reason to start a second process next to a live one; it is a reason for the
    GUEST to give something up. So where there is a host, the message goes into
    it with **nothing of the entry's own settings attached**:

    * **No read-dir grant.** `--allowed-tools` is fixed at spawn, so a directory
      the host was not started with cannot be added by sending; asking for one
      makes `agent._send` TREE-KILL the chat's session to force a respawn. Sent
      with `read_dirs=""`, an image the host cannot read raises an ordinary
      permission card in a chat that is open, which the user is sitting in front
      of and can answer — strictly better than either ending their session or
      running a second `claude` beside it.
    * **The host's own model and effort**, and (as before) its own permission
      mode. `effort` is fixed at spawn; `set_model`/`set_permission_mode` are
      applied MID-SESSION and stay applied, so an entry naming either would
      quietly rewrite the settings of a chat somebody is using, for every turn
      after this one. An inbox message runs under the settings its session
      already has, exactly as a message typed into that composer would.

    With all four empty, `agent._send` can never reach its respawn arm: the host
    is never killed, and no second process is ever spawned beside it. Only when
    there is NO live host does `_send` spawn.

    An `{"error": …}` back — the host died between `_live_host` and the write —
    is None, and the caller spawns: the host is gone, so there is nothing to
    race, and the message is owed either way. The one error that is NOT is a
    `backend_disabled` refusal: the host is alive, so it is returned as is and
    `_send` fails the entry with it rather than spawning beside it.

    **The entry is marked `host_sent`**, because what this returns is not a run
    of ours: the run id is the CHAT'S session host, shared with the page, and a
    cancel aimed at this entry must never tear it down (see `_send` and
    `_turn_tick`).

    Flag-gated and best-effort: with the project queue off this is not reached
    at all and the pass is the one that shipped, and any failure here is simply
    a spawn, which is what the scheduler did before this existed.
    """
    if not _pq().enabled():
        return None
    session = str(entry.get("session_id") or "")
    target = str(entry.get("target") or "")
    if not (session and target):
        # No session is a fresh conversation, which by definition has no host.
        return None
    # The queue's own accessor rather than `claude_spawn.load_agent`: it
    # memoizes the exec of a 6000-line template for the life of the process (and
    # caches the failure), and this is asked on every scheduled send that names
    # a session. No agent module is no host, which is the spawn this always was.
    agent = _pq().agent_module()
    if agent is None:
        return None
    try:
        run_id = str((agent._live_host(target, session) or {}).get("run_id") or "")
        if not run_id:
            return None
        return _deliver(agent, session, run_id, entry)
    except Exception:  # noqa: BLE001 — a host we cannot reach is a spawn
        logger.debug("could not send %s into a live host; spawning instead",
                     entry.get("id"), exc_info=True)
        return None


def _deliver(agent, session: str, run_id: str, entry: dict,
             model: str = "") -> dict | None:
    """`_host_send`'s write into the live host `run_id`, and how it went:
    `{"run_id"}` sent, the refusal dict for a disabled agent / Remote Control
    hold, None for a host that died between the lookup and the write.

    `model` is "" for every scheduled message (see `_host_send`), and the
    entry's own model ONLY for a Retry now into a busy host (D1707): that
    press is the chat's own, and its model — "Switch to <Model>" — must be the
    one the retry runs on. A changed model is a `set_model` the CLI applies
    before the message (`agent._send`); effort never rides, since a changed
    effort respawns the host and kills the work that made it busy."""
    logger.debug(
        "%s: delivered into the live host %s with its own model/effort; "
        "%d attachment dirs not pre-granted", entry.get("id"), run_id,
        _ungranted_dirs(agent, run_id, entry))
    # Four empty strings, and every one of them is load-bearing — see
    # `_host_send`. read_dirs and effort keep `agent._send` off its respawn
    # arm (which tree-kills the chat's session); model and permission_mode
    # keep it from queueing a `set_model`/`set_permission_mode` the CLI
    # would apply for the rest of somebody's live session.
    res = claude_remote.admit([session], agent._send, run_id,
                              _composed(entry), "", model, "", "")
    if isinstance(res, dict) and res.get("sent"):
        return {"run_id": run_id}
    if isinstance(res, dict) and (res.get("reason") == "backend_disabled"
                                  or res.get("error") == claude_remote.HELD):
        # THE HOST IS ALIVE AND ITS AGENT IS SWITCHED OFF (D17): the refusal
        # is the answer, handed back for `_send` to fail the entry with. None
        # here would mean "no host" and the caller would spawn — a second CLI
        # on a session whose host is still up, the one thing this path exists
        # to prevent.
        return res
    return None


# How long `_fresh_host` waits for an idle host it ended to be gone before the
# fresh process is spawned on the same session.
_FRESH_HOST_WAIT_S = 3.0
# `_fresh_host`'s "neither sent nor safe to spawn": `_send` puts the claimed
# entry back to pending for the next tick.
_LEAVE_PENDING = {"leave_pending": True}


def _fresh_host(entry: dict) -> dict | None:
    """`_host_send`'s stand-in for a Retry now after the usage limit
    (`fresh_host`, set by `retry_after_limit`): None means "spawn a NEW
    process", which is the point (D1707).

    A `claude` that is already up keeps the login it started with: swapping the
    account in the keychain reached a freshly spawned CLI at once, while a
    stream-json process that was already running answered on the OLD account
    for as long as it lived (measured 2026-12-16 — the length of its idle
    reap). So a retry delivered into the chat's idle host after "switch
    accounts" hit the old account's limit again. The idle host is ended here
    (the CLI's tree, `agent._kill_tree` — the same kill the idle reap's
    timeout and `_send`'s respawn reach; not `agent._cancel`, whose
    `cancelled` marker would read as the reader having stopped the turn the
    limit ended) and the caller spawns `claude --resume` with the entry's own
    model and effort.

    A BUSY host is never ended — the same rule Remote Control's hand-over
    keeps (`claude_remote._busy`): a turn open, a message already in its inbox
    (a follow-up the page was told was sent, not yet echoed), or background
    tasks still running (a `run_in_background` server would die with the
    tree). The message goes into it (`_deliver`, the queue flag or not), and
    never a spawn beside it: a write that did not land, or a killed host still
    exiting, is `_LEAVE_PENDING` and the next tick tries again. The check, the
    kill and `_send`'s spawn hold the session's stripe lock
    (`claude_remote._locked`), the one a page's send holds through
    `admit_call`, so no send can land in the inbox in between. An unreadable
    registry is "no host", which is the spawn this always was."""
    session = str(entry.get("session_id") or "")
    target = str(entry.get("target") or "")
    if not (session and target):
        return None
    agent = _pq().agent_module()
    if agent is None:
        return None
    busy = seen = ""
    try:
        # The caller (`_send`) already holds this stripe across the spawn
        # too; re-entrant, so taking it here is free and keeps this safe alone.
        with claude_remote._locked([session]):
            busy = str((agent._live_run(target, session) or {})
                       .get("run_id") or "")
            if not busy:
                run_id = str((agent._live_host(target, session) or {})
                             .get("run_id") or "")
                if not run_id:
                    return None
                seen = run_id
                run_dir = os.path.join(agent.RUNS, run_id)
                if (claude_remote._busy(agent, run_dir)
                        or _echo_outstanding(agent, run_dir)):
                    busy = run_id
                else:
                    agent._kill_tree(run_dir)
                    stop = time.monotonic() + _FRESH_HOST_WAIT_S
                    while agent._host_alive(run_dir) and time.monotonic() < stop:
                        time.sleep(0.05)
                    if agent._host_alive(run_dir):
                        # Still exiting: a spawn now would be a second CLI on
                        # the session. The next tick tries again.
                        logger.debug("%s: the idle host %s is still exiting",
                                     entry.get("id"), run_id)
                        return _LEAVE_PENDING
                    logger.debug("%s: ended the idle host %s for a fresh "
                                 "process", entry.get("id"), run_id)
                    return None
            # BUSY: into that host, whatever the queue flag says — never a
            # spawn beside it. A write that did not land waits for the next
            # tick rather than spawning.
            return (_deliver(agent, session, busy, entry,
                             model=str(entry.get("model") or ""))
                    or _LEAVE_PENDING)
    except Exception:  # noqa: BLE001 — no registry we can read is a spawn
        logger.debug("could not end the idle host of %s", session,
                     exc_info=True)
    # …but once a host WAS found, a failure past that point may have left it
    # alive: a spawn would be a second CLI beside it. The next tick retries.
    return _LEAVE_PENDING if (busy or seen) else None


def _echo_outstanding(agent, run_dir: str) -> bool:
    """Has this host taken a follow-up from its inbox that the CLI has not
    echoed yet (`pending_echo`, written by `agent._send`), not every one of
    them taken back (`_ECHO_CANCELLED`)? Then it is busy: ending it would lose
    a message the page was told was sent (D1707). A marker the next poll has
    not cleared yet reads busy too — the retry then goes into the host, which
    is the safe side."""
    try:
        with open(os.path.join(run_dir, "pending_echo"), encoding="utf-8") as fh:
            tokens = fh.read().split()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    cancel = str(getattr(agent, "_ECHO_CANCELLED", "x"))
    return len([t for t in tokens if t != cancel]) > tokens.count(cancel)


def _ungranted_dirs(agent, run_id: str, entry: dict) -> int:
    """How many of this entry's attachment directories the live host was NOT
    spawned with — i.e. what the guest gives up by asking for no new grant.

    Debug only, and it is the whole of what is left of the old `_host_serves`:
    the answer no longer changes what happens (a live host takes the message
    either way), it only says in the log why an attachment may card. Reads
    `host.json` at all only when there is an attachment to give up."""
    if not _stored_attachments(entry):
        return 0
    granted: set[str] = set()
    try:
        with open(os.path.join(agent.RUNS, run_id, "host.json"),
                  encoding="utf-8") as fh:
            host = json.load(fh)
        if isinstance(host, dict):
            granted = {str(d) for d in (host.get("read_dirs") or [])}
    except (OSError, ValueError):
        pass
    return len([d for d in (shots_dir(),) if d not in granted])


def _entry_backend(entry: dict) -> str:
    """The agent an entry runs on: its stored `backend`, and Claude for an
    entry written before the field existed — every one of those is a Claude
    entry, so it is NOT re-resolved to the Preferences default of the day."""
    from fused_render.agent_backends import roots
    value = str(entry.get("backend") or "").strip()
    return value if value in roots.BACKENDS else roots.DEFAULT_BACKEND


def _bot_exempt(backend: str, bot) -> bool:
    """A BOT's Claude task passes the Claude switch (D17, owner Q7: Bots are
    not gated by it — they keep using Claude, and the toggle copy says so).
    Claude only: a bot's build is pinned to Claude (`/api/tasks/create`), so
    a bot entry naming another agent gets no pass and meets the gate as
    anything else would. Used by both gates, `create` and `_send`."""
    return backend == "claude" and bool(str(bot or "").strip())


def _mismatch(owner: str, what: str) -> "BackendRefused":
    """The refusal for naming an agent other than the one `what` belongs to."""
    from fused_render.agent_backends import registry
    return BackendRefused({
        "error": f"{what} belongs to {registry.get(owner).label}",
        "reason": "backend_mismatch", "backend": owner})


def session_owner(session_id: str, target: str = "") -> str:
    """The agent the EVIDENCE says owns `session_id`: the session-settings
    record, else the root its transcript sits under — and "" when there is
    neither, which is a session nothing has started yet. An id that is not a
    plain name is never globbed for. `create` and `/api/tasks/settings` refuse
    a mismatch only against a non-empty answer; `create` fills a blank
    `backend` from it, with Claude standing in for "no evidence" (every
    session that predates the field is a Claude one).

    `target` (the entry's file or folder) names the BUCKET to try first —
    `find_transcript`'s exact `<root>/<munge(workdir)>/<sid>.jsonl` stat under
    each root — so the hot paths that reach `create` (queue admit, a task's
    send, `/api/schedule`, the limit comeback, the New task card) answer a
    pre-record session with a stat or two instead of a glob over every
    bucket. The glob stays as the fallback, for a session filed elsewhere."""
    from fused_render.agent_backends import roots
    sid = str(session_id or "").strip()
    hint = tasks_store.session_backend(tasks_store.settings_state(), sid)
    if hint or sid in ("", ".", "..") or not all(
            c.isalnum() or c in "-_." for c in sid):
        return hint
    workdir = ""
    if target:
        path = os.path.abspath(os.path.expanduser(str(target)))
        workdir = path if os.path.isdir(path) else os.path.dirname(path)
    found = roots.find_transcript(sid, workdir or None)
    return found[0] if found else ""


def _send(entry: dict) -> None:
    """Spawn one claimed entry's session and record the outcome.

    **…or hand it to the session host that conversation already has**, with the
    project queue on (`_host_send`). Everything after the send is identical
    either way: the entry records the run it went into and one watcher follows
    that run's turn to its verdict.

    Every failure lands on the ENTRY (state `error`, with the reason) rather
    than propagating: one bad target must not stop the rest of the tick, and a
    scheduled message that failed is exactly the thing the user needs to be able
    to read afterwards."""
    host_sent = False
    # THE SCHEDULER'S OWN GATE (D17, invariant 10): an entry whose agent has
    # been switched off since it was stored is an error on the entry, reason
    # "<Label> disabled", and NOTHING is spawned — not a host send either, since
    # a disabled agent's sessions are read-only. One funnel, so `tick`,
    # `dispatch_entry`, `run_now` and a re-send all meet it. Inside the `try`:
    # every send reads prefs.json here now, and an unreadable one is this
    # entry's failure, not the tick's.
    from fused_render.agent_backends import registry as _registry
    backend = _entry_backend(entry)
    # A Retry now's host check, kill AND spawn are one step under the
    # session's send lock (D1707): a page's send between them would land in a
    # host about to die, or spawn a second CLI beside ours. Re-entrant stripes,
    # so `_fresh_host` and `admit` nest inside it.
    held = contextlib.ExitStack()
    try:
        if entry.get("fresh_host"):
            held.enter_context(
                claude_remote._locked([str(entry.get("session_id") or "")]))
        if (not _registry.is_enabled(backend)
                and not _bot_exempt(backend, entry.get("bot"))):
            _fail(entry, f"{_registry.get(backend).label} disabled")
            return
        # A Retry now after the usage limit never goes into a live host
        # (D1707): `_fresh_host` ends an idle one so the spawn below is a new
        # process, on the account that is signed in NOW.
        res = _fresh_host(entry) if entry.get("fresh_host") else _host_send(entry)
        if res is _LEAVE_PENDING:
            # Neither sent nor safe to spawn (a busy host the write missed, a
            # killed host still exiting): back in line for the next tick.
            _update(entry["id"], state=PENDING)
            _sync_wake()
            return
        host_sent = res is not None
        if res is None:
            # The extra Read pre-allowance is passed only when this run actually
            # HAS attachments — not as `None` on every other send. Two reasons, and
            # the second is the load-bearing one: a directory rule on a run with
            # nothing to read there is standing permission for no reason, and every
            # send without images keeps the exact call shape it has always had.
            attachments = ({"extra_read_dirs": [shots_dir()]}
                           if _stored_attachments(entry) else {})
            if entry.get("template_id") or entry.get("strict_mcp"):
                # A recurring occurrence (nobody is watching it) or an entry
                # that asked for it runs lean; passed only when true so the
                # plain call shape is unchanged.
                attachments["isolate_mcp"] = True
            # `backend` ALWAYS rides, never "": `_start` reads "" on a fresh
            # chat as Claude, not as the Preferences default, so the entry's
            # pinned agent has to be said out loud every time.
            res = claude_spawn.spawn_helper(
                entry["target"], _composed(entry),
                entry.get("permission_mode")
                or _SCHEDULED_PERMISSION_MODE, entry.get("session_id") or "",
                model=str(entry.get("model") or ""),
                effort=str(entry.get("effort") or ""),
                backend=backend,
                # A bot's Claude task passes the Claude switch in `_start`
                # too, as it did at the gate above (`_bot_exempt`).
                bot=str(entry.get("bot") or ""),
                **attachments)
    except Exception as exc:  # noqa: BLE001 — the reason belongs on the entry
        _fail(entry, f"failed to start session: {exc}", getattr(exc, "fix", None))
        return
    finally:
        held.close()
    run_id = res.get("run_id")
    if res.get("error") or not run_id:
        _fail(entry, str(res.get("error") or "failed to start session"), res.get("fix"))
        return
    # NO `tasks_watch.mark_running` HERE, and the reason is worth writing down
    # because the absence looks like an omission.
    #
    # The mark exists for a send this server cannot otherwise SEE for two to
    # four seconds — a chat typed into the app, whose turn begins in another
    # process with no entry in any store. A scheduled send is not that. The
    # claim above already wrote `sending`/`sent` into the store, which the
    # listing reads as a message in flight (`tasks._message_running`), and the
    # claim already rang `_entry_keys` — so this row is In Progress in the page
    # within one long-poll, off a fact on disk, with no fuse to burn.
    #
    # Marking anyway would make it WORSE, not redundant: until the first
    # reporting tick stamps `claude_session_id`, the listing files this entry
    # under `pending:<id>` — so a mark on the session `res` names would build a
    # SECOND, placeholder row beside it (`tasks._collect`) for the same message,
    # and the reader would watch two rows collapse into one.
    #
    # (`_start` cannot mark on its own behalf either, whoever calls it: agent.py
    # never imports `fused_render` — `session_host.py` loads it by path in a
    # child that cannot import the package. The mark is always made by the
    # server-side caller that knows it wants one, which for a page send is the
    # page, through `POST /api/tasks/running`.)
    # Registered BEFORE the store says `sent`, and that order is the point: the
    # sweep treats a `sent` entry with nothing watching it as abandoned, so a
    # window where this one is already `sent` but not yet registered is a window in
    # which a concurrent sweep would close a turn that is about to be watched
    # perfectly well.
    _watching(entry["id"], True)
    # `host_sent` is written ONLY when it is true, so an ordinary spawn's stored
    # entry is the one main writes, field for field. It is the fact everything
    # downstream needs and cannot re-derive: the run id on this entry is a
    # session host the CHAT owns, not a process this send started.
    _update(entry["id"], state=SENT, run_id=str(run_id), error="",
            **_watcher_stamp(),
            **({"host_sent": True} if host_sent else {}))
    _beats[entry["id"]] = time.monotonic()
    if host_sent:
        entry["host_sent"] = True
    # §5's "scheduled run started" moment — emitted right after the spawn is
    # confirmed to have actually taken, same place `_fail` below emits for the
    # spawn that didn't. The narrating window suppresses this by presence on
    # `entry["target"]` (the chat/project this run belongs to) on its own; this
    # log does not know or care who is looking. A host_sent guest delivery is
    # still a confirmed start (the message reached a live session and began
    # running there), so it emits the same as an ordinary spawn.
    _emit(EVENT_STARTED, entry)
    # The row opens `running` and stays that way for the whole TURN, not just the
    # spawn — the spawn takes a moment and the turn can take minutes, and the
    # minutes are the part worth being able to see. `cancellable` is honest here
    # in a way it is not for most reporters: this process can actually stop the
    # run (agent._cancel), so the manager's ✕ is an action.
    #
    # …EXCEPT FOR A MESSAGE THAT WENT INTO A LIVE CHAT'S INBOX (bugbot,
    # 2026-09-12). There the run is the chat's own session host: `agent._cancel`
    # would kill the process the user is typing into, ending their live session
    # to withdraw one scheduled follow-up. Nothing in agent.py can take a
    # message back out of the inbox without also throwing away whatever else is
    # queued there, so the honest answer is that this row has no stop button —
    # the chat's own Stop does, and it is the one that knows what it is
    # stopping. See `_turn_tick`, which refuses the same call from the other
    # side for a flag the registry should never carry anyway.
    _report(entry["id"], title=_job_title(entry), kind="task",
            detail=entry["target"], state="running", cancellable=not host_sent)
    # Nothing else will poll the run, so without this thread the finished
    # turn is never committed — and, since
    # this feature added an observer, nobody would ever learn how the turn went.
    try:
        threading.Thread(
            target=_watch_turn, args=(dict(entry), str(run_id)),
            daemon=True, name="fused-schedule-session-record").start()
    except Exception:  # noqa: BLE001
        logger.debug("could not start the turn-recording thread", exc_info=True)
        # Nothing is watching and nothing will, so say so now rather than leave the
        # sweep to notice a turn it cannot distinguish from one abandoned by a dead
        # process — this one is abandoned in a live process, and immediately.
        _watching(entry["id"], False)
        _close_unwatched(entry, "could not start the watcher for this turn")


def _turn_ended(entry: dict) -> None:
    """A turn just finished: ring the loop and the Tasks watchers.

    The 30-second poll is the right interval for "did anything come due", and
    the wrong one for "the thing that was in the way has stopped". Whatever was
    waiting on this conversation should go in about a second, not on the next
    timer.

    The ring costs one early pass that finds the same nothing it would have
    found later, and the notify is simply true: this row changed, and the page
    drawing it has been long-polling for exactly that news."""
    wake()
    _notify(_entry_keys(entry))


def _entry_keys(entry: dict) -> set[str]:
    """Every Tasks key this entry could be listed under, so the ring reaches
    the row whichever one the listing chose.

    The listing (`tasks.py`'s `_entry_session`) files an entry under the run's
    ANSWER (`claude_session_id`) when it has one, else the INPUT (`session_id`),
    else `pending:<id>`. A turn that ends before the watcher captured its session
    is still a `pending:` row; a resume that forked lives under the answer while
    its input names the old thread. Ringing one guessed key misses those, and the
    page waits out the poll floor for news it was told about. Ringing all three
    costs a watcher one listing it would have redrawn anyway."""
    from fused_render import tasks_store

    keys = {str(entry.get("claude_session_id") or ""),
            str(entry.get("session_id") or "")}
    entry_id = str(entry.get("id") or "")
    if entry_id:
        keys.add(tasks_store.pending_key(entry_id))
    return {k for k in keys if k}


def _record_verdict(entry: dict, turn: str, reason: str = "") -> None:
    """Stamp a turn's REAL outcome — `ok`, `failed` (with `reason`) or
    `cancelled` — and run the follow-ups every verdict owes: ring the loop and
    the Tasks watchers, settle the job row, toast.

    One copy for the two places that learn an outcome: the live watch
    (`_turn_tick`, off `_poll`) and a lost watch that read it from the session's
    transcript instead (`_transcript_verdict`). A cancel emits no event — a
    stop needs no toast to tell the person who pressed it."""
    entry_id = entry["id"]
    # `turn_at` is WHEN the verdict landed, stamped wherever `turn` is written.
    # The Tasks page needs the moment, not just the word: a transcript still
    # being written to meaningfully after this stamp is new work, and only the
    # verdict's own closing echo may be set aside
    # (`tasks._verdict_outvotes_live`).
    if turn == "failed":
        _update(entry_id, turn="failed", error=reason,
                turn_at=_now().isoformat())
    else:
        _update(entry_id, turn=turn, turn_at=_now().isoformat())
    _turn_ended(entry)
    if turn == "cancelled":
        _report(entry_id, state="cancelled")
    elif turn == "failed":
        _report(entry_id, state="error", message=reason)
        _emit(EVENT_FAILED, entry, reason)
    else:
        _report(entry_id, state="done", detail="finished")
        _emit(EVENT_DONE, entry)


def _turn_tick(entry: dict, run_id: str, agent, data: dict) -> bool:
    """One observation of a live turn. False stops the watch.

    Does three things, in the order they matter: honour a cancel the user asked
    for, record the outcome once the turn ends, and otherwise say what the run is
    DOING. The last one is why `permissions` is checked first — a turn parked on
    a card nobody has answered looks identical to a slow one from the outside,
    and for an unattended session that is the single most likely way to be
    stuck."""
    entry_id = entry["id"]
    _heartbeat(entry_id)
    # CAPTURE THE SESSION THE TURN RAN IN, on whichever tick first reports it.
    # `session_id` on the entry is an INPUT — "resume this one", empty meaning
    # "start a fresh one" — so it cannot double as the answer without retroactively
    # relabelling every fresh send as a continuation. This is the answer, and it is
    # what makes the row linkable: the Inbox addresses a session by exactly this id
    # (`?peek=<id>`), and for a fresh send nothing else in the app knows it.
    ran = str(data.get("session_id") or "")
    if ran and ran != entry.get("claude_session_id"):
        entry["claude_session_id"] = ran
        _update(entry_id, claude_session_id=ran)
        # The row just moved keys: it was `pending:<id>` (or the INPUT session)
        # and is now filed under the answer. Ring both, so the page swaps the
        # rows in one long-poll answer (`api_tasks_changes` names the pending
        # key `gone`) instead of showing two until the full listing.
        _notify(_entry_keys(entry))
        # …and if this was a chaining template's run, the answer becomes the
        # INPUT of the next one. Without this the default never happens: a
        # template created from the Tasks page has no session id, every
        # occurrence inherits "", and every run opens a new thread — which is
        # exactly what "new task each run" is supposed to be the opt-IN to.
        # `_chain_session` owns every condition on that; here we only know that
        # this is the first tick that had an id to offer.
        _chain_session(str(entry.get("template_id") or ""), ran)
    if data.get("done"):
        reason = str(data.get("error") or "")
        if data.get("cancelled"):
            # THE OTHER STOP BUTTON. The queue card's ✕ arrives as a
            # `cancel_requested` flag on the job row and is handled below, so
            # this module knows that stop was asked for. The CHAT's own Stop
            # calls `agent._cancel` directly and tells this module nothing — so
            # all the watcher used to see was the kill's error, which it filed
            # as a FAILED turn: the chat said "Stopped." and the board flew a
            # red Failed mark for the same act on the same run, which is the
            # disagreement this whole branch exists to end.
            #
            # The run's own cancel marker is the shared fact (agent.py
            # `_cancel` writes it, `_poll` reports it), so both stops are
            # recorded identically — and the kill's error is deliberately NOT
            # kept: it describes a truncated reply, which is what a stop IS,
            # and storing it would put a reason on the row for something that
            # went exactly as asked. No event either, for the same reason the ✕
            # below emits none: a stop needs no toast to tell the person who
            # pressed it.
            _record_verdict(entry, "cancelled")
            return False
        _record_verdict(entry, "failed" if reason else "ok", reason)
        return False

    # UNANSWERED ONLY. `_poll` hands back every request the run has raised,
    # answered ones included, so that a re-attaching frame can rebuild the cards
    # it never saw (agent.py `_permissions`) — reading the whole list as "parked"
    # would call a run that was carded once and allowed twenty minutes ago
    # blocked for the rest of its life.
    parked = [p for p in (data.get("permissions") or []) if not p.get("decision")]
    detail = "waiting for permission" if parked else str(data.get("phase") or "working")
    tokens = data.get("tokens") or 0
    if tokens and not parked:
        detail = f"{detail} · {int(tokens)} tokens"
    # One call: reporting the tick is also how the cancel flag is read back.
    record = _report(entry_id, detail=detail)
    if record and record.get("cancel_requested"):
        # NEVER KILL A HOST THIS ENTRY MERELY WROTE TO (bugbot, 2026-09-12).
        # With the project queue on, a scheduled message for a conversation that
        # already has a live session host is delivered into that host's inbox
        # rather than spawned (`_host_send`), and the run id recorded here is
        # THE CHAT'S — the process the user has a page open on. `agent._cancel`
        # ends that process: a stop asked of this row would have closed the
        # reader's live session, kill the turn they were watching and any
        # message they had queued behind it. The row is reported not-cancellable
        # for exactly this reason, so a flag here is either a stale registry
        # record or a client that ignored it; either way the entry stops being
        # watched and says so, and the session is left alone. There is no
        # middle road to take: `interrupt` aborts the user's turn just the same,
        # and `_discard_inbox` throws away every undrained message in the
        # session, the user's own included.
        if not entry.get("host_sent"):
            try:
                agent._cancel(run_id)
            except Exception:  # noqa: BLE001 — a cancel that fails is still a stop attempt
                logger.debug("could not cancel scheduled run %s", run_id,
                             exc_info=True)
        _record_verdict(entry, "cancelled")
        return False
    return True


def _chain_session(template_id: str, ran: str) -> None:
    """Teach a chaining template which conversation its runs live in — once.

    THIS IS WHAT MAKES CHAINING THE DEFAULT rather than merely the documented
    intention. `_materialize` gives an occurrence the template's `session_id`,
    so a template that has one repeats into one thread; but a template created
    from the Tasks page has none, and nothing else ever gave it one — the
    watcher writes the session a run landed in onto the OCCURRENCE
    (`claude_session_id`), and an occurrence is thrown away. So the template
    stayed empty for ever and every run started fresh, making the "new task
    each run" opt-out indistinguishable from leaving it unticked. The first run
    of a chaining template answers the question the template could not, and
    this is where that answer is carried back to it.

    The distinction the module rests on is NOT weakened by that. `session_id`
    is still the input ("resume this one", "" meaning start fresh) and
    `claude_session_id` still the answer ("what it ran in"); no entry's own
    session_id is rewritten to match its own answer, which is the move that
    would retroactively relabel a fresh send as a continuation. Run 1 keeps
    saying it started fresh. What travels is run 1's answer into run 2's input,
    across two different entries, which is the ordinary direction of the link.

    Four conditions, each load-bearing:

    * **Only a live template.** An occurrence's `template_id` is the only way
      up; a one-off has none and never reaches here.
    * **Only when the template is CHAINING.** With `new_task_each_run` ticked
      the template must keep minting fresh sessions for ever, so it must never
      learn one.
    * **Only into an EMPTY `session_id`.** A template that already has one was
      told which conversation to continue (a task handed off from a chat), and
      that is the user's decision, not this function's. It is also what makes
      the writeback idempotent and the thread stable: the first run wins, later
      ticks of the same turn re-report the same id and find the field taken, so
      the store is not rewritten.
    * **The pending successor is fixed up too.** `_materialize` runs on every
      tick and only waits for an occurrence to leave `pending`/`sending` — so
      run 2 can already exist, minted with "", before run 1's session is
      reported. Filling in that one entry here is what stops the race from
      costing a whole occurrence its thread. Only `pending` ones: a finished
      occurrence's input is a historical fact.

    Same locked read-modify-write as every other mutation here, and for the
    same reason — this runs on a watcher thread, mutating a DIFFERENT entry
    than the one being watched, while other watchers may be reporting. No
    `_sync_wake`: not one due time moves, and the stub costs two subprocesses.
    """
    if not template_id or not ran:
        return
    with _store_lock():
        entries = _read()
        template = next((e for e in entries
                         if str(e.get("id") or "") == template_id), None)
        if (template is None
                or template.get("state") != RECURRING
                or _flag(template.get("new_task_each_run"))
                or str(template.get("session_id") or "")):
            return
        template["session_id"] = ran
        # …and WHO decided it, written in the same breath, because this is the
        # only moment anything knows. An edit is cancel + re-create, and the
        # form has to keep a learned id while refusing a chat's; it used to tell
        # them apart by asking whether the entry repeated, which a repeat →
        # one-off → repeat round trip breaks. Recorded provenance does not care
        # what the entry became.
        template["session_learned"] = True
        for entry in entries:
            if (str(entry.get("template_id") or "") == template_id
                    and entry.get("state") == PENDING
                    and not _flag(entry.get("new_task_each_run"))
                    and not str(entry.get("session_id") or "")):
                entry["session_id"] = ran
                entry["session_learned"] = True
        _write(entries)


def _watch_turn(entry: dict, run_id: str) -> None:
    """Thread body: follow one sent message's turn to its end.

    Wraps `record_session_when_ready` rather than replacing it — that function
    owns the run bookkeeping and the commit, which must happen whether or not
    anything is watching. This only adds the observer.

    **The watch can end without a verdict**, and every one of those paths used to
    leave the entry `turn: ""` — which the page reads as "Running…" and the toast
    logic as "nothing to say", so a row sat live forever and the user was never
    told. `_close_unwatched` is the floor under all of them: a `load_agent` that
    raises, a `_poll` that raises, and the tick cap (~1h) that a genuinely long
    turn can outrun.

    What it is NOT a floor under is the process dying, because this thread dies
    with it. That case belongs to the sweep, which is why the `finally` here has to
    run on every path: while this id is registered the sweep leaves the entry
    alone, so failing to deregister would make a finished turn look permanently
    live to the next sweep — the same stuck row, arrived at from the other side."""
    try:
        try:
            agent = claude_spawn.load_agent()
        except Exception:  # noqa: BLE001
            logger.debug("could not load the agent backend to watch a run",
                         exc_info=True)
            _close_unwatched(entry, "could not read the run's progress")
            return
        claude_spawn.record_session_when_ready(
            agent, run_id,
            on_tick=lambda data: _turn_tick(entry, run_id, agent, data))
        # Back here means the poll loop is finished. If `_turn_tick` saw `done` it
        # already recorded the outcome and this is a no-op; anything else and the
        # watch ended without one.
        _close_unwatched(entry, "stopped reporting before the turn finished")
    finally:
        _watching(entry["id"], False)


def _close_unwatched(entry: dict, reason: str) -> None:
    """Resolve an entry whose watch ended without a verdict — once.

    Re-reads the store rather than trusting the copy this thread has held since
    the send: `_turn_tick` may have resolved it seconds ago, and re-closing would
    overwrite a real outcome with a shrug.

    The session's transcript is asked first (`_transcript_verdict`): a turn
    that ended there gets its real verdict, one still being written by a live
    session is left unstamped for the next sweep to re-adopt or re-check. Only when the transcript
    cannot say does `turn` become `unknown` — this app stopped being able to
    say, and a row that claims to be running when nothing is watching it is
    the lie the job registry's `stalled` state exists to avoid telling."""
    entry_id = entry["id"]
    with _lock:
        stored = next((e for e in _read() if e.get("id") == entry_id), None)
        if stored is None or stored.get("state") != SENT or stored.get("turn"):
            return  # already resolved, or never got far enough to need this
    # ASK THE SESSION BEFORE SHRUGGING. The transcript records how the turn
    # ended whoever was (or was not) watching it, so a lost watch is not
    # necessarily a lost verdict.
    found = _transcript_verdict(stored)
    if found == _STILL_RUNNING:
        return  # left unresolved for the next sweep to re-adopt
    if found is not None:
        _record_verdict(stored, found[0], found[1])
        return
    _update(entry_id, turn="unknown", error=reason,
            turn_at=_now().isoformat())
    _report(entry_id, state="error", message=reason)
    _emit(EVENT_FAILED, entry, reason)
    # A turn nobody could follow to the end still ENDED — whatever was waiting
    # on this conversation has been waiting on a watch, not on work. Keyed off
    # the stored copy, which knows the session the run reported; the copy this
    # thread has held since the send may predate it.
    _turn_ended(stored)


_STILL_RUNNING = "running"


def _transcript_verdict(stored: dict):
    """What the session's own transcript says about a turn this app lost track
    of: `(turn, reason)` for a turn that ENDED there, `_STILL_RUNNING` for one
    a live session may still be writing, None when it cannot say.

    | the send's own turn in the transcript           | answer              |
    |-------------------------------------------------|---------------------|
    | a finished reply the transcript proves closed   | ("ok", "")          |
    | a finished reply, fresh, session still running  | _STILL_RUNNING      |
    | a finished reply, stale or nothing running it   | ("ok", "")          |
    | the CLI's interrupt marker                      | ("cancelled", "")   |
    | an API-error row / a non-clean stop_reason      | ("failed", why)     |
    | turn open, not cut off by a later turn, live    | _STILL_RUNNING      |
    | turn open otherwise                             | None (→ unknown)    |
    | no prompt at/after the send, unreadable, …      | None (→ unknown)    |

    THE SEND'S OWN TURN, not the last one (`session_last_turn(since=fired)`):
    the first turn opened at or after the claim stamped `fired`, up to the
    next turn's prompt. A resumed session already holds every earlier turn,
    and a later one — the user's next message, a background job's wake —
    must not answer for this one. No `fired`, no evidence.

    A FINISHED REPLY IS CONFIRMED before it is believed when the transcript
    alone cannot prove the turn over (no later turn, no `turn_duration`): a
    text row can be an intermediate block written just before its `tool_use`.
    It stands unless it is fresh (inside STALE_TAIL_SEC) AND the live
    registry says a process is running a turn on the session — which, once the
    host's `turn_ended` has landed (`tasks_watch.is_turn_ended`), it does not,
    background job or no.

    _STILL_RUNNING never re-adopts or re-checks on the spot. The caller leaves
    `turn` empty and lets go, and the entry stays an orphan for the next sweep:
    a followable run is adopted again (`_resolve_orphan`), an unfollowable one
    comes straight back here through `_close_unwatched` — so either way the
    question is asked at most once per sweep, and the row resolves the first
    sweep after the transcript closes or the session stops being live.

    The session asked is the ANSWER (`claude_session_id`) when the watch
    captured one, else the INPUT (`session_id`) a resume named — the fork case
    lands under a new id, which the send-time guard then refuses."""
    session = str(stored.get("claude_session_id")
                  or stored.get("session_id") or "")
    if not session:
        return None
    try:
        sent_at = parse_due(str(stored.get("fired") or "")).timestamp()
    except ValueError:
        return None
    try:
        from fused_render import session_liveness

        last = session_liveness.session_last_turn(session, since=sent_at)
    except Exception:  # noqa: BLE001 — no evidence, not a failed close
        logger.debug("could not read the transcript for %s", session,
                     exc_info=True)
        return None
    if not last or float(last.get("at") or 0.0) <= sent_at:
        return None
    state = last.get("state")
    if state == "ok" and not last.get("closed"):
        fresh = (_now().timestamp() - float(last.get("at") or 0.0)
                 < session_liveness.STALE_TAIL_SEC)
        if fresh and _registry_running(session):
            return _STILL_RUNNING
    if state in ("ok", "cancelled", "failed"):
        return state, str(last.get("error") or "")
    if state != "open" or last.get("closed"):
        return None
    return _STILL_RUNNING if _session_still_live(session) else None


def _registry_running(session_id: str) -> bool:
    """Does the live registry say a process is running a TURN on this session
    right now? False with no opinion. `live_from_registry` already sets a
    `busy` row aside once the host's `turn_ended` landed, so a CLI kept alive
    by a background job after its turn ended answers False."""
    try:
        from fused_render import tasks_watch

        opinion = tasks_watch.live_from_registry(session_id)
    except Exception:  # noqa: BLE001
        logger.debug("could not read the registry for %s", session_id,
                     exc_info=True)
        return False
    return bool(opinion and opinion[0])


def _session_still_live(session_id: str) -> bool:
    """Is a process still writing this session? The live registry
    (`~/.claude/sessions`, through `tasks_watch`) when it has an opinion,
    else the transcript's own activity window.

    Asked only of a turn still OPEN in the transcript. The registry's "not
    running" once the host's `turn_ended` landed is right here too: the main
    turn did end (sidechain rows never read as it — `session_last_turn`), so
    a transcript that still reads open cannot say how, and None is honest."""
    try:
        from fused_render import tasks_watch

        opinion = tasks_watch.live_from_registry(session_id)
        if opinion is not None:
            return bool(opinion[0])
    except Exception:  # noqa: BLE001
        logger.debug("could not read the registry for %s", session_id,
                     exc_info=True)
    return _session_live(session_id, _now())


def _busy_sessions(entries: list[dict]) -> set[str]:
    """Session ids with a scheduled send already in flight — claimed but not yet
    spawned (`sending`), or spawned with a turn still running (`sent`, no `turn`
    verdict). Fresh-session entries (`session_id` "") are never busy: they collide
    with nothing.

    BOTH ids count, and the answer is why. An entry that asked for a fresh
    session occupies the session it GOT just as completely as a resume occupies
    the one it named — the difference is only that nobody knew which one that
    would be until the turn said so. The first run of a chaining template is
    exactly that case: it sends with "" and `_chain_session` then puts the id it
    reported on the template, so run 2 arrives resuming a conversation whose
    only record of being busy is run 1's `claude_session_id`. Reading just the
    input here would let run 2 resume a thread mid-turn."""
    busy = set()
    for entry in entries:
        state = entry.get("state")
        if state != SENDING and not (state == SENT and not entry.get("turn")):
            continue
        for key in ("session_id", "claude_session_id"):
            session = str(entry.get(key) or "")
            if session:
                busy.add(session)
    return busy


def busy_sessions(entries: list[dict]) -> set[str]:
    """`_busy_sessions` for readers outside the loop.

    The Tasks router asks the scheduler's own question — "is there a send in
    this conversation I have not heard back from?" — when it decides whether an
    `in_progress` pin is still describing something. It has to be the SAME
    answer, for the reason `session_liveness`'s docstring gives about the
    liveness rule: a second, nearly-identical notion of "still running" that
    disagreed by one state would put a card in a lane the scheduler does not
    believe in. So this is a re-export and deliberately not a reimplementation.
    """
    return _busy_sessions(entries)


def _session_live(session_id: str, now: datetime, seen: dict | None = None) -> bool:
    """Is a HUMAN (or anything else) mid-turn in this session right now?

    The other half of "busy", and the gap `tick`'s docstring used to name as
    known and unfixable. `_busy_sessions` reads the schedule store, so it knows
    about the sends THIS module has in flight and nothing whatever about the
    user typing into the same conversation in the explorer's chat. Resuming a
    session mid-turn is not a race to lose politely: `claude --resume S` and the
    chat's own process both append to one transcript, and the transcript IS the
    session.

    The answer comes from the transcript itself (`session_liveness`), which is
    the only place that records the turn regardless of who started it — and is
    the same rule, one copy of it, that paints the `running` badge on the Inbox
    and the Board. Imported from `fused_render`, never from a router: this
    module is below `fused_render.server` and must stay there.

    Unreadable, missing, or no transcript at all answers **False**, and that
    direction is deliberate. A liveness read this module cannot make must not be
    able to hold a message back for ever; not-live restores exactly the
    behaviour that shipped before this check existed.

    `seen` memoizes within one tick — a batch of messages into one conversation
    would otherwise stat and tail-read the same file once each.
    """
    if not session_id:
        return False
    if seen is not None and session_id in seen:
        return seen[session_id]
    try:
        from fused_render import session_liveness

        live = session_liveness.session_running(session_id, now.timestamp())
    except Exception:  # noqa: BLE001 — never stop a send over a failed read
        logger.debug("could not read session liveness for %s", session_id,
                     exc_info=True)
        live = False
    if seen is not None:
        seen[session_id] = live
    return live


# THE VERDICTS THAT MEAN THE WATCHER SAW THE TURN END — the only two a
# live-looking transcript may be measured against (`_verdict_echo`).
#
# `turn` is truthy for four words and the other two are not evidence that
# anything is over. `unknown` is the dangerous one: `_claim_due`'s sweep stamps
# it on every SENT entry whose turn was still open when the app stopped, so on
# the first tick after a restart it lands on runs whose detached `claude` is
# still writing — reading that as a verdict would call a live transcript's own
# pulse an echo and put a second `claude --resume` on it, which is the one
# outcome this whole gate exists to prevent. `cancelled` is quieter and just as
# wrong: `_turn_tick`'s ✕ arm calls `agent._cancel` and stamps the word in the
# next line, and `_cancel`'s gentler road is an `interrupt` control request —
# the CLI has been TOLD to abort and writes the interrupted turn's own closing
# rows afterwards, so the process is alive at the moment the verdict is
# recorded. Only `ok` and `failed` are written off a `_poll` that reported
# `done` (round-3 review, 2026-09-12).
_WATCHED_VERDICTS = frozenset({"ok", "failed"})


def _verdict_at(session_id: str, entries: list[dict]) -> float:
    """The newest turn verdict THIS MODULE WATCHED LAND for `session_id`, as a
    unix timestamp — 0.0 when it has none.

    Both id fields, exactly as `_busy_sessions` reads them and for the same
    reason: a fresh send occupies the session it GOT, and that id lives on
    `claude_session_id` while the input stays "". An entry whose `turn` a
    pre-stamp store wrote has no `turn_at` and is skipped rather than guessed
    at — with no moment to measure the tail against, the old rule is the honest
    one; and a `turn` that is not one of `_WATCHED_VERDICTS` is skipped because
    nothing watched that turn finish."""
    newest = 0.0
    for entry in entries:
        if str(entry.get("turn") or "") not in _WATCHED_VERDICTS:
            continue
        if session_id not in (str(entry.get("session_id") or ""),
                              str(entry.get("claude_session_id") or "")):
            continue
        try:
            when = parse_due(entry.get("turn_at")).timestamp()
        except ValueError:
            continue
        newest = max(newest, when)
    return newest


def _verdict_echo(session_id: str, entries: list[dict], now: datetime,
                  seen: dict | None = None) -> bool:
    """Is this session's transcript liveness only the ECHO of a turn this module
    has already filed a verdict for?

    THE 45-SECOND WINDOW LIES IN EXACTLY ONE DIRECTION, and the scheduler was
    the surface paying for it (browser QA, 2026-09-12). A leader finished its
    turn at T — `turn_at` stamped, `_turn_ended` rang the loop — and the message
    typed behind it did not go until T+60, three whole ticks later. Nothing was
    busy and the folder was free: `_session_live` was reading the finished
    turn's OWN closing rows as a live turn, because a non-interactive run writes
    no `turn_duration` record for `tail_activity` to find and the window has
    nothing else to go on. The hold was holding a message against the very turn
    it was waiting for.

    So the same reasoning the Tasks router already applies to the same lie
    (`tasks._verdict_outvotes_live`): when the newest verdict we WATCHED land
    for this conversation is stamped, and the tail after it is that turn's own
    closing rows, the tail is an obituary and not a pulse.

    **THE TAIL'S SHAPE DECIDES, AND THE CLOCK IS ONLY A CEILING** (round-3
    review, 2026-09-12). Measuring by the stamp alone silenced a HUMAN turn
    that genuinely began inside the window — the user typing three seconds
    after the leader finished is activity "younger than verdict + 15s" and was
    read as the leader's echo, which is two processes on one transcript
    arriving through the very rule that was meant to stop them. A transcript
    says which it is: `session_liveness.session_turn_open` walks back to the
    last MESSAGE, and a `user` row (or an assistant row mid-tool-call) is a
    turn somebody has open right now — never an echo, whatever the clock says.
    Only once the file's last word is a finished assistant reply does
    `VERDICT_ECHO_SEC` get asked, and there it does the job it was widened for:
    activity still appending 15 seconds past the verdict is sustained work
    keeping its vote, not a handful of closing rows.

    **Re-read only where it can change the answer.** The verdict is looked up
    first (in memory, off entries this pass already holds), so the transcript is
    re-read only for a session that both reads live AND has a watched, stamped
    verdict; the shape read settles most of those on its own and the freshness
    read happens only behind it. `seen` memoizes the whole answer within one
    pass, like `_session_live`'s own.

    **Not flag-gated** (Akshil, 2026-09-16; it was, on a blast-radius
    argument). It is a correctness fix for the pre-existing per-session hold:
    with the queue off a follow-up still waited out the whole 45-second window
    on the finished turn's own closing rows, and only the 30-second poll ended
    it. The project-queue flag guards the one-task-per-folder RULE, not the
    sync improvements that came with it.

    Never raises: a read that fails answers False, which leaves the hold exactly
    as strict as it was."""
    if not session_id:
        return False
    if seen is not None and session_id in seen:
        return seen[session_id]
    echo = False
    verdict = _verdict_at(session_id, entries)
    if verdict > 0.0:
        try:
            from fused_render import session_liveness

            stamp = now.timestamp()
            if not session_liveness.session_turn_open(session_id, stamp):
                active = session_liveness.session_activity(session_id, stamp)
                echo = active <= verdict + session_liveness.VERDICT_ECHO_SEC
        except Exception:  # noqa: BLE001 — a failed read holds nothing back
            logger.debug("could not read the tail for %s", session_id,
                         exc_info=True)
            echo = False
    if seen is not None:
        seen[session_id] = echo
    return echo


def _made(entry: dict) -> int:
    """How many occurrences a rule template has materialized. Read defensively:
    the store is a JSON file a human can edit, and a `made` that came back as a
    string must not stop the schedule."""
    value = entry.get("made")
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _next_template_due(entry: dict, base: datetime) -> datetime | None:
    """The next occurrence for one live template, or None when it is spent.

    THE one place the two kinds of template differ. Everything else — claiming,
    firing, skipping, restoring, reporting — is written once for both, which is
    the whole reason the structured rule reuses the RECURRING state rather than
    bringing its own lifecycle.

    None means the series is over: `count` reached, or `until` passed, or off
    the end of the calendar. A cron line never returns it — a standing rule has
    no end — so this is the seam that "ends after 13 occurrences" arrives
    through, and the caller's answer to it is to do nothing, which leaves the
    template `recurring` with nothing ahead of it.

    Raises ValueError when the stored schedule no longer reads (a hand-edited
    store); the caller turns that into a loud `error`, because silently never
    firing again is the one outcome this feature must not have."""
    spec = entry.get("rule")
    if isinstance(spec, dict):
        spec = recur.validate_rule(spec)
        count = spec.get("count")
        if isinstance(count, int) and _made(entry) >= count:
            return None
        # `anchor` falls back to `due` only for a store written before the field
        # existed; on a live template the two differ from the first tick.
        anchor = parse_due(entry.get("anchor") or entry.get("due"))
        when = recur.next_occurrence(spec, _local_naive(anchor), _local_naive(base))
        return _from_local(when) if when is not None else None
    line = cron.parse(str(entry.get("repeats") or ""))
    return _from_local(line.next_after(_local_naive(base)))


def _skipped(entry: dict) -> int:
    """How many runs this entry has already absorbed. Read defensively, like
    `_made`: a hand-edited count must not stop the schedule."""
    value = entry.get("skipped")
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _walk_latest(template: dict, when: datetime, now: datetime,
                 spend: bool) -> tuple[datetime, int]:
    """Step a template's recurrence forward from `when` to the LATEST occurrence
    still at or before `now`; returns (that time, how many steps it took).

    The one walk, shared by the two callers that both mean "collapse a run of
    past slots into the last of them, and never replay the rest":

    * `_coalesce`, for a repeat the app slept through — those slots were on the
      calendar, so `spend=True` bills each to `made` and the caller counts them
      onto the survivor as `skipped`;
    * `_catch_up_base`, for a rule created with an anchor already in the past —
      those slots were never on any calendar, because the rule did not exist
      when they went by, so `spend=False`: they cost the `count` budget nothing
      and there is nothing to report as skipped. (That is also the rule
      `_upcoming_rule` already projects by; Bugbot, PR #541.)

    Three ways to stop, all of them load-bearing:

    * **`ValueError`** — a hand-edited schedule that no longer parses. Left for
      `_materialize`, which is where that verdict is announced; the caller keeps
      the time it has already reached.
    * **`None` or past `now`** — the ordinary end: the series is spent, or the
      next slot is in the future and is therefore not a catch-up at all.
    * **a step that does not MOVE.** Recurrence math is done on local
      wall-clock time (a repeat is a wall-clock promise), so the autumn
      fall-back — where one local hour happens twice — can hand back a later
      local time that converts to an earlier or equal UTC instant. Stepping on
      it would walk the same hour for as long as the cap allows. The repo
      already accepts a cosmetic DST ghost as out of scope; this only refuses to
      spin on one.

    `_COALESCE_MAX_STEPS` bounds the WORK, never the lateness — see there.
    """
    steps = 0
    while steps < _COALESCE_MAX_STEPS:
        try:
            following = _next_template_due(template, when)
        except ValueError:
            break
        if following is None or following > now:
            break
        if following <= when:
            break
        when = following
        steps += 1
        if spend and isinstance(template.get("rule"), dict):
            template["made"] = _made(template) + 1
    return when, steps


def _coalesce(now: datetime) -> None:
    """Collapse a recurring template's backlog into ONE run — the latest.

    The half of the old 120-second occurrence bound that survives. That bound
    discarded every late recurring run; this keeps the last one and drops the
    rest, because "daily at 9am" replayed seven times into one thread on Monday
    morning is not what the words meant, while running it once — late — is.

    **Two shapes of backlog reach here, and both have to work.** Which one the
    store holds depends only on how the app was closed:

    * **One stale pending occurrence** is the ordinary case. `_materialize`
      keeps exactly one run ahead of a template and refuses to make another
      while it is still pending, so an app closed for a week reopens with a
      single occurrence dated a week ago — and the six runs in between exist
      only in the recurrence, never in the store. Those are found by WALKING
      (`_next_template_due`), not by counting ticks: the walk asks the rule
      which occurrences lie between that due time and now.
    * **Several past-due pending occurrences** happen when something else put
      them there — `restore` un-skipping a run beside its successor, or a
      hand-edited store. All but the newest are marked `missed`; the newest is
      the survivor, and the walk continues from it.

    The dropped runs are COUNTED, never replayed: `skipped` accumulates on the
    survivor and `skipped_note` is the sentence the UI shows ("5 earlier runs
    skipped"). One `missed` event is emitted for the whole collapse rather than
    one per dropped run — a toast per skipped run is precisely the storm this
    exists to prevent.

    `made` moves with the walk for a rule template, because it must: it counts
    what the template put on the calendar, and the docstring on `create` is
    explicit that skipped runs count. That also ends a `count` series honestly —
    `_next_template_due` answers None once the budget is spent, which stops the
    walk exactly where materialization would have stopped.

    Occurrences it touches lose any legacy `max_late`, so the survivor is sent
    rather than swept to `missed` by the bound coalescing replaced.

    Only PENDING entries are read and only PENDING entries are written, which is
    what keeps this from resurrecting anything: an entry the old bound already
    called `missed` is terminal and invisible here."""
    announce: list[tuple[str, dict, str]] = []
    with _store_lock():
        entries = _read()
        templates = {str(e.get("id")): e for e in entries
                     if e.get("state") == RECURRING}
        backlog: dict[str, list[tuple[datetime, dict]]] = {}
        for entry in entries:
            tid = str(entry.get("template_id") or "")
            if not tid or entry.get("state") != PENDING:
                continue
            # A past-anchored rule's catch-up occurrence (`catch_up`) is NOT
            # special-cased here, and that is worth stating because an earlier
            # cut of this did. It is created already sitting on the latest slot
            # at or before the moment it was made — by this very walk — so a
            # coalesce in the same tick finds nothing to move. If it is still
            # pending days later (held back by a busy conversation, say) then it
            # genuinely IS a backlog by then, and collapsing it forward is the
            # right answer rather than an exception to be carved out.
            try:
                when = parse_due(entry.get("due"))
            except ValueError:
                continue  # `_claim_due` owns the unreadable-due verdict
            if when <= now:
                backlog.setdefault(tid, []).append((when, entry))
        changed = False
        for tid, occurrences in backlog.items():
            # Newest last. The id breaks ties and is itself due-time-derived, so
            # two occurrences on the same second still order deterministically.
            occurrences.sort(key=lambda pair: (pair[0], str(pair[1].get("id"))))
            when, survivor = occurrences[-1]
            dropped = 0
            for _, earlier in occurrences[:-1]:
                earlier["state"] = MISSED
                earlier["error"] = ("skipped: only the latest missed run of a "
                                    "repeating message is sent")
                dropped += 1
                changed = True
            template = templates.get(tid)
            steps = 0
            if template is not None:
                when, steps = _walk_latest(template, when, now, spend=True)
                dropped += steps
            if steps:
                # The survivor MOVES to the latest missed occurrence rather than
                # a new entry being created for it: one run was missed many
                # times over, and one row is the honest way to say that.
                survivor["due"] = when.isoformat()
                if template is not None:
                    # The template's `due` mirrors its latest occurrence, which
                    # is what the listing sorts and shows for the recurring row.
                    template["due"] = when.isoformat()
                changed = True
            if survivor.get("max_late") is not None:
                # The bound this pass replaced. Left in place it would sweep the
                # very run we just decided to send.
                survivor.pop("max_late", None)
                changed = True
            if dropped:
                total = _skipped(survivor) + dropped
                survivor["skipped"] = total
                survivor["skipped_note"] = (
                    f"{total} earlier run{'' if total == 1 else 's'} skipped")
                announce.append((EVENT_MISSED, dict(survivor),
                                 survivor["skipped_note"]))
                changed = True
        if changed:
            _write(entries)
    for kind, entry, detail in announce:
        _emit(kind, entry, detail)
    if changed:
        _sync_wake()


def _catch_up_base(entry: dict, existing: list[dict],
                   now: datetime) -> datetime | None:
    """For a template anchored in the PAST that has never run: the instant to
    materialize its ONE catch-up occurrence from. None for every other template,
    which then materializes from `now` exactly as before.

    **The inconsistency this fixes.** A one-off scheduled for last Tuesday runs
    the moment the app opens — the queue sorts it to the head and sends it, and
    the docstring on `create` is explicit that this is what picking a past date
    means. A REPEAT anchored last Tuesday did nothing at all until the next slot
    came round, because materialization computed from `now` and a past anchor
    therefore only ever set the PHASE. Two ways of saying "starting last
    Tuesday", two different answers, and nothing on the form to tell you which
    one you were about to get.

    **Which past slot runs is the LATEST one, not the anchor.** The anchor sets
    the pattern; the run that goes is the most recent slot at or before now:

        anchor Aug 15 09:00 · daily · now = Aug 17 10:00
          Aug 15 09:00   no run        <- the anchor only sets the pattern
          Aug 16 09:00   no run
          Aug 17 09:00   RUNS NOW      <- one catch-up, due stays Aug 17 09:00
          Aug 18 09:00   upcoming

    That is the same rule `_coalesce` applies to a repeat the app slept through,
    and it is the same walk (`_walk_latest`) — "daily at 9am" started last
    Tuesday does not mean three mornings replayed, it means this morning's, run
    late. The intervening slots are never materialized: they did not happen and
    never will. And the `due` that survives is that slot's own real time, not
    `now`, so the chip stays in the column it belongs to (see the `at` /
    `ran_at` split on the Tasks side).

    `spend=False` on the walk, because those slots cost the `count` budget
    nothing — the rule did not exist when they went by, so nothing put them on a
    calendar. Only the occurrence `_materialize` actually creates is billed, and
    it bills it in the ordinary place. This is the same accounting
    `_upcoming_rule` already projects by (Bugbot, PR #541).

    Two conditions guard it, each preventing a double helping:

    * **a rule template only.** A cron template has no anchor; `create` computes
      its first occurrence from `now` by construction, so there is no past slot
      to catch up to and nothing to decide.
    * **no occurrences, ever.** `existing` empty AND `made` zero. A template
      that has been running has its backlog handled by `_coalesce` already;
      reaching back here as well would collapse the same run twice, and a
      template whose only occurrence was CANCELLED must not have that cancel
      undone by a fresh catch-up.

    The returned base is a hair BEFORE the chosen slot, because
    `recur.next_occurrence` is strictly-after and `_materialize` asks it for
    "the next one after base" — this is how the slot itself comes back. Every
    occurrence after it is computed from `now` in the ordinary way, so the
    series continues rather than replaying.
    """
    if not isinstance(entry.get("rule"), dict):
        return None
    if existing or _made(entry):
        return None
    try:
        anchor = parse_due(entry.get("anchor") or entry.get("due"))
    except ValueError:
        return None
    if anchor >= now:
        return None
    try:
        # The first slot of the series at or after the anchor. Not the anchor
        # itself: a weekly rule anchored on a Tuesday with only Thursday chosen
        # starts on the Thursday, and `recur` is the only thing that knows.
        first = _next_template_due(entry, anchor - timedelta(microseconds=1))
    except ValueError:
        return None
    if first is None or first > now:
        return None
    latest, _steps = _walk_latest(entry, first, now, spend=False)
    return latest - timedelta(microseconds=1)


def _materialize(now: datetime) -> None:
    """Ensure every live recurring template has exactly ONE pending occurrence.

    Idempotent by construction, which is the whole trick: it does not remember
    what it did, it looks at what exists. A template whose occurrence is still
    `pending` or `sending` is left alone; one whose occurrence has finished
    (sent, missed, error, cancelled — any of them) gets the next one. The next
    time is computed from the LATEST occurrence ever materialized, not from
    `now`, so a run finishing early can never pull the next one earlier, and a
    cancelled occurrence stays skipped instead of being re-offered.

    ONE exception, and it only ever fires once per template: a rule template
    anchored in the past with nothing materialized yet computes from the LATEST
    slot at or before now instead, so its first occurrence is already overdue
    and runs immediately — the same thing a past-dated one-off does, and the
    same collapse `_coalesce` performs on a backlog. `_catch_up_base` is the
    whole of that decision and says why it is bounded to exactly one run.

    Both kinds of template come through here identically; `_next_template_due`
    is the only line that knows whether it is reading a cron expression or a
    structured rule, and it is also where a rule's `count` and `until` end the
    series (by answering None, which materializes nothing).

    A template whose schedule no longer parses (a hand-edited store) is moved
    to `error` and announced — silently never firing again is the one outcome
    this feature must not have."""
    announce: list[tuple[str, dict, str]] = []
    with _store_lock():
        entries = _read()
        occurrences: dict[str, list[dict]] = {}
        for entry in entries:
            tid = str(entry.get("template_id") or "")
            if tid:
                occurrences.setdefault(tid, []).append(entry)
        changed = False
        fresh: list[dict] = []
        for entry in entries:
            if entry.get("state") != RECURRING:
                continue
            existing = occurrences.get(str(entry["id"]), [])
            if any(o.get("state") in (PENDING, SENDING) for o in existing):
                continue
            base = now
            for occurrence in existing:
                try:
                    when = parse_due(occurrence.get("due"))
                except ValueError:
                    continue
                base = max(base, when)
            catch_up = _catch_up_base(entry, existing, now)
            if catch_up is not None:
                base = catch_up
            try:
                next_due = _next_template_due(entry, base)
            except ValueError as exc:
                entry["state"] = ERROR
                entry["error"] = f"recurring schedule stopped: {exc}"
                announce.append((EVENT_FAILED, dict(entry), entry["error"]))
                changed = True
                continue
            if next_due is None:
                # The series is over (its `count` is used up, or its `until` has
                # passed). The template stays RECURRING with nothing ahead of it
                # rather than acquiring a new state: it is still a schedule, it
                # has simply run out of dates, and `upcoming` says so by being
                # empty. A terminal state here would also make the row jump from
                # the live half of the listing to the handled half at a moment
                # nothing actually happened.
                continue
            occurrence = {
                "id": next_due.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(3).hex(),
                "target": entry.get("target", ""),
                "message": entry.get("message", ""),
                "due": next_due.isoformat(),
                # THE THREADING DECISION, and the one line where
                # `new_task_each_run` does its whole job.
                #
                # A task is a Claude session, so a repeating message appending
                # into one thread is what inheriting the template's session id
                # gets — chaining is the default by construction, with no
                # separate flag for it. Ticking "new task each run" is the
                # opposite ask, and "" is exactly how the rest of this module
                # already spells it: `_send` passes the empty string to
                # `spawn_helper`, which starts a fresh session rather than
                # resuming, and `_busy_sessions` treats "" as colliding with
                # nothing, so independent runs are not serialised against each
                # other the way one thread's turns must be.
                #
                # A template created from the Tasks page has NO session id to
                # inherit, and its first occurrence therefore starts one. That
                # is not a hole in the default, it is how the default begins:
                # `_chain_session` writes the session that run reported back
                # onto the template, so this line has a thread to hand run 2.
                "session_id": "" if _flag(entry.get("new_task_each_run"))
                              else str(entry.get("session_id") or ""),
                # The id's provenance travels with the id, on the same
                # condition — an occurrence that inherited nothing has nothing
                # to be the provenance OF. Copied for the same reason
                # `new_task_each_run` below is: an occurrence reads the same
                # shape as any other entry.
                "session_learned": False if _flag(entry.get("new_task_each_run"))
                                   else _flag(entry.get("session_learned")),
                "permission_mode": entry.get("permission_mode")
                                   or _SCHEDULED_PERMISSION_MODE,
                # The model and effort the user picked travel with every run
                # too: `_send` reads them off the occurrence it fires, so a
                # template that kept them to itself would run every repeat on
                # the default (bugbot, PR #968).
                "model": str(entry.get("model") or ""),
                "effort": str(entry.get("effort") or ""),
                # …and the agent with them (D2): a template's runs are that
                # template's runs, on the agent it was set up with.
                "backend": _entry_backend(entry),
                # The user's words travel with every run, like the message and
                # the target: an occurrence is that template's run, so a list
                # showing occurrences must be able to name it without going back
                # to the template for the label.
                "title": _text(entry.get("title")),
                "description": _text(entry.get("description")),
                # The attachments travel with every run for the same reason the
                # words above do: an occurrence IS that template's run.
                "images": list(entry.get("images") or []),
                # …and their names/kinds with them, so the occurrence's own
                # `<pane-shot>` block reads like the template's would. Derived
                # for a template stored before this field existed, which is the
                # same fallback `_attachments` takes on the wire.
                "attachments": _stored_attachments(entry),
                # Carried so an occurrence reads the same shape as any other
                # entry. It is the TEMPLATE's answer that decided the session id
                # above; copying it keeps the record of which way that went.
                "new_task_each_run": _flag(entry.get("new_task_each_run")),
                # NEVER INHERITED, and spelled out rather than left to default.
                # A skip is a decision about ONE waiting run — "this one, next"
                # — and a template that had one of its occurrences skipped
                # would otherwise mint every future run at the head of its
                # folder's line for ever, which nobody asked for and nobody
                # could see they had asked for.
                "priority": False,
                # …and neither is the moment somebody pressed Run now on an
                # earlier occurrence, for exactly the same reason.
                "run_now_at": "",
                "state": PENDING,
                "repeats": "",
                "template_id": str(entry["id"]),
                # The one run a rule created with an anchor already in the past
                # catches up on (see `_catch_up_base`): the latest slot at or
                # before now, overdue the instant it exists, so it goes on the
                # next tick the way a past-dated one-off does. Recorded rather
                # than inferred because nothing later can tell — an occurrence
                # this old is otherwise indistinguishable from one the app slept
                # through, and the two are different news to a reader.
                "catch_up": catch_up is not None,
                # NO `max_late`. An occurrence used to carry 120s — the
                # skip-not-catch-up bound — and `_coalesce` is what replaced it:
                # a missed recurring run is no longer discarded, it is collapsed
                # into the latest one and sent. An occurrence an older version
                # wrote still carries the field, and `_entry_bound` still honours
                # it until coalescing clears it.
                "created": now.isoformat(),
                "fired": "",
                "run_id": "",
                "error": "",
                "turn": "",
                "turn_at": "",
                "claude_session_id": "",
            }
            # The bot that asked travels with every run, like the title: a
            # listing filtered to that bot (`?bot=`) must see the occurrences,
            # and `_collect` never lists the template (CodeRabbit, PR #1646).
            # Written only when there is one, as `create` writes it.
            if entry.get("bot"):
                occurrence["bot"] = str(entry["bot"])
            fresh.append(occurrence)
            # The template's own `due` mirrors its next occurrence — it is what
            # the listing sorts and shows for the recurring row.
            entry["due"] = next_due.isoformat()
            if isinstance(entry.get("rule"), dict):
                # Incremented HERE, with the occurrence, and never anywhere
                # else: `made` is "how many did this template put on the
                # calendar", so the write that creates one is the only write
                # that may move it.
                entry["made"] = _made(entry) + 1
            changed = True
        if changed:
            entries.extend(fresh)
            _write(entries)
    for kind, entry, detail in announce:
        _emit(kind, entry, detail)
    if changed:
        _sync_wake()


def _upcoming_rule(entry: dict, spec: dict, horizon_days: int,
                   limit: int) -> list[str]:
    """`upcoming` for a structured rule. Same contract, different arithmetic —
    and one real difference, which is how an END is honoured.

    `until` needs nothing special: the walk stops at it. `count` must agree
    with MATERIALIZATION, which spends the budget only on occurrences it
    actually creates — theoretical runs between a past anchor and now were
    never made and cost nothing (a past anchor is a legitimate phase, per
    create()). So the projection is built the way the store will act: the
    latest materialized occurrence (mirrored on the template's own `due`)
    when it is still ahead, then exactly the `count - made` occurrences the
    sweep will still create after it. Numbering the theoretical series from
    the anchor looked equivalent and was not (Bugbot, PR #541): with a past
    anchor it billed the budget for runs that never existed and the calendar
    under-drew the series' tail."""
    try:
        anchor = _local_naive(parse_due(entry.get("anchor") or entry.get("due")))
    except ValueError:
        return []
    now = _local_naive(_now())
    end = now + timedelta(days=horizon_days)
    count = spec.get("count")
    times: list[str] = []
    if isinstance(count, int):
        made = _made(entry)
        remaining = max(0, count - made)
        # The template's `due` mirrors its latest occurrence (written at
        # materialize). Ahead of now it IS the next run and leads the
        # projection; the ghost dedupe on the client drops it again if that
        # occurrence was skipped, so including it cannot double-draw.
        latest = None
        if made:
            try:
                latest = _local_naive(parse_due(entry.get("due")))
            except ValueError:
                latest = None
        if latest is not None and now < latest <= end:
            times.append(_from_local(latest).isoformat())
        if remaining == 0:
            # occurrences() clamps limit AFTER appending, so a 0 must not
            # reach it — and a spent series has nothing to walk for anyway.
            return times
        after = latest if (latest is not None and latest > now) else now
        for when in recur.occurrences(spec, anchor, after, remaining):
            if when <= after:
                continue
            if when > end or len(times) >= limit:
                break
            times.append(_from_local(when).isoformat())
        return times
    for when in recur.occurrences(spec, anchor, now, limit):
        if when <= now:
            continue  # a run already behind us; the store has its own record
        if when > end:
            break
        times.append(_from_local(when).isoformat())
        if len(times) >= limit:
            break
    return times


def upcoming(entry: dict, horizon_days: int = 14, limit: int = 500) -> list[str]:
    """Projected occurrence times (UTC ISO) for a recurring template, `now`
    forward — what lets the calendar draw future runs without the client
    growing a cron parser (or, now, a recurrence engine). Projection only:
    nothing here is stored, and an unreadable schedule projects as nothing
    rather than raising into a listing.

    The cap must clear the horizon for the schedules the FORM offers, or the
    calendar lies: hourly over 14 days is 336 instants, and the first cut's
    cap of 50 blanked the week view two days out. 500 covers every preset
    with room; a deliberately denser custom line (every minute) hits the cap
    early, which is the honest trade against a megabyte of ISO strings on a
    listing poll."""
    spec = entry.get("rule")
    if isinstance(spec, dict):
        try:
            spec = recur.validate_rule(spec)
        except ValueError:
            return []
        return _upcoming_rule(entry, spec, horizon_days, limit)
    try:
        rule = cron.parse(str(entry.get("repeats") or ""))
    except ValueError:
        return []
    cursor = _local_naive(_now())
    end = cursor + timedelta(days=horizon_days)
    times: list[str] = []
    while len(times) < limit:
        try:
            cursor = rule.next_after(cursor)
        except ValueError:
            break
        if cursor > end:
            break
        times.append(_from_local(cursor).isoformat())
    return times


# ------------------------------------------------------------- the follow chain
#
# The per-SESSION hold in `dispatch_entry` (`_busy_sessions`, `_session_live`)
# stops two processes appending to one transcript. It says nothing about two
# DIFFERENT conversations editing one working tree at the same second — that is
# the queue manager's rule, and with the flag on it is the only place a folder
# is owned (`fused_render/queue_manager.py`, PR 2). What is left here is the one
# question dispatch has to answer that neither of them covers: which
# conversation a message typed behind another message belongs to.


def _follow_session(entry: dict, by_id: dict) -> tuple[str, bool]:
    """`(the conversation this entry should resume, may it go yet)` — the
    dispatch half of `follow_of`.

    A message typed into a chat whose FIRST message is still queued names that
    first message instead of a session, because there is no session yet. Three
    answers, and each is the leader's state read plainly:

    * **the leader has RUN** (`claude_session_id`) — go, resuming it. That id is
      written onto this entry as it is claimed (`_claim`), which is the one-off
      twin of `_chain_session` feeding a template's next run: the answer of one
      run becomes the input of the next, across two entries.
    * **the leader has not run yet** — pending, claimed for sending, or sent
      with its turn still open — HOLD. Left `pending` and untouched like every
      other hold here. The folder rule mostly does this already (the leader is
      usually the holder), but it is stated here because the two messages are
      ONE task: a folder freed by something else must not let the second message
      of a conversation open the conversation.
    * **the leader ended without a session** — cancelled, missed, or a send that
      broke before Claude Code minted one — run FRESH. The message is still
      owed, and there is no thread to continue; an orphan that waited for ever
      would be this feature losing the user's words.

    The IMMEDIATE leader, not the head of the chain: a follower of a follower is
    held by its own leader, which is in turn held by its own, so the order falls
    out one link at a time. An erased leader means the entry stands alone —
    exactly what it did before the field existed, and so does a chain too long
    to file (`leader_of` answers None past `FOLLOW_HOPS`) — dispatch must agree
    with the filing, or a message would wait on a leader whose row it is not
    even on."""
    leader_id = str(entry.get("follow_of") or "")
    if not leader_id:
        return "", True
    leader = by_id.get(leader_id)
    if leader is None or leader_of(entry, by_id) is None:
        return "", True
    ran = str(leader.get("claude_session_id") or "")
    if ran:
        return ran, True
    state = str(leader.get("state") or "")
    if state in (PENDING, SENDING) or (state == SENT and not leader.get("turn")):
        return "", False
    return "", True


def _forced(manager, task_key: str, entry_id: str) -> bool:
    """Has this message's task left the queue for good
    (`queue_manager.mark_forced`)? Asked under BOTH names the row answers to,
    because a forced chat is rekeyed from `pending:<entry>` to its session by
    the very dispatch that forced it. A manager that cannot answer (an older
    index, a test double) answers no, which is the queue as it shipped."""
    ask = getattr(manager, "is_forced", None)
    if ask is None:
        return False
    try:
        from fused_render import tasks_store

        names = (task_key, tasks_store.pending_key(str(entry_id or "")))
        # THE TICK TEACHES THE MARK WHICHEVER NAME IT HOLDS: a message filed
        # for next week has no `pending:` mark of its own, and a brand-new
        # chat's session may not have been learned yet (review, 2026-09-21).
        learn = getattr(manager, "learn_forced", None)
        if learn is not None:
            learn(*names)
        return bool(ask(*names))
    except Exception:  # noqa: BLE001 — an unreadable index is the ordinary road
        logger.debug("could not read the forced set", exc_info=True)
        return False


def _tick_queued(manager, due: list[str], now: datetime) -> list[dict]:
    """`tick`'s whole body with the queue manager on: hand every due entry to
    the manager and let it decide what runs.

    Four lines of work where the old pass had a hundred, and the reason is the
    one sentence design.md leads with — the manager is the only record of who
    owns a folder, so a pass that re-derived it would be a second answer to the
    same question. `enqueue` is idempotent (a message that came due three
    passes ago is already in its line and appending it again is a no-op) and it
    pumps, so a folder that is free starts the head of its line inside this
    call.

    **A message with NO folder is dispatched straight.** `queue_key` answers ""
    for a target this app will not gate — no path, `$HOME`, the filesystem root
    — and "" is "no folder" everywhere: never held, always free. Handing those
    to the manager would put every ungated message on the machine in ONE line
    behind one another, which is the exact thing `queue_key` refuses `$HOME`
    for. They go through the same door (`dispatch_entry`, session gates and
    all), just with nobody in front of them.

    **`SpawnBusy` is a wait.** Straight dispatch raises it for a conversation
    that is mid-turn; the entry is left `pending` and untouched, exactly as the
    old loop's `continue` left it, and the next tick sends it. Inside the
    manager the same exception leaves the item at the head of its line.

    Returns what was actually claimed and attempted — the seam the tests drive
    — collected from `dispatch_entry` itself through the sink `tick` opened,
    since with the manager on the claim happens well below this frame."""
    pq = _pq()
    # SETTLE THE INDEX FIRST. `reconcile` is the manager's only sweep — it
    # rebuilds a line from the store, drops keys that name nothing any more and
    # frees a folder whose owner is neither running nor blocked — and it is
    # called from here and nowhere else. Building the manager does NOT do it
    # (`QueueManager.__init__`): reconciling pumps, pumping spawns, and a spawn
    # must never be the side effect of a read, a cancel or a gate check. A pass
    # is the one place in the app where starting work is the point.
    try:
        manager.reconcile()
    except Exception:  # noqa: BLE001 — a sweep that failed costs this pass
        logger.debug("could not reconcile the queue index", exc_info=True)
    with _lock:
        entries = _read()
    by_id = {str(e.get("id") or ""): e for e in entries}
    for entry_id in due:
        entry = by_id.get(entry_id)
        if entry is None:
            continue
        folder = pq.queue_key(str(entry.get("target") or ""))
        task_key = _task_key(entry, by_id)
        if not folder or _forced(manager, task_key, entry_id):
            # …AND SO IS EVERY MESSAGE OF A FORCE-STARTED TASK (Akshil,
            # 2026-09-21). `POST /api/tasks/queue/force` takes a conversation
            # OUT of the queue for good (`queue_manager.mark_forced`), so its
            # remaining messages go down this very branch — the flag-off road,
            # in `due` order, with the scheduler's own leader gate keeping a
            # follower behind the message it was typed after. Handing them to
            # the manager instead would put the chat straight back in the line
            # the user just took it out of.
            try:
                dispatch_entry(entry_id, now)
            except SpawnBusy as exc:
                logger.debug("holding %s: %s", entry_id, exc)
            continue
        manager.enqueue(folder, task_key, entry_id)
    # Everything `dispatch_entry` claimed since `tick` opened the sink — which
    # includes anything the manager's first build dispatched on its way here.
    sent = list(_dispatch_sink.entries or ())
    # `_rearm` owns one timer for the whole module and this is the last word for
    # this pass. The clock-bound holds the old loop collected are gone with the
    # holder map — a folder is now freed by an EVENT (`turn_ended`, `exited`,
    # an answered card) and the manager pumps on it — so what is left is the one
    # reason that was never about a folder: a pending entry whose time has not
    # come yet.
    _rearm(_soon_pending(entries, now))
    if sent:
        # The runs tree has just gained a process this pass authorised, and the
        # walk behind the listing's parked-run scan is memoized for a second.
        pq.invalidate_holders()
    return sent


def tick(now: datetime | None = None) -> list[dict]:
    """One pass: sweep, then claim-and-send each due message ONE AT A TIME.

    The claim happens inside this loop rather than in the sweep so that a
    process dying inside one helper leaves its siblings `pending` — still
    sendable on the next tick — instead of stranded mid-claim (see `_claim_due`).

    **One send at a time per session, whoever is holding it.** A spawn returns as
    soon as the detached process is away, not when the turn ends, so without this
    two messages that resume the SAME session — two "in 5 minutes" landing in one
    tick, or a follow-up coming due while an earlier one is still working — would
    run concurrent `claude --resume` processes over one transcript.

    Two things make a session busy and both are checked here, because the
    scheduler is not the only thing that can be talking to it:

    * **a scheduled send in flight** (`_busy_sessions`), read from this module's
      own store;
    * **a live turn**, read from the transcript (`_session_live`). That covers
      the user typing in the explorer's chat, which the store cannot see and
      which used to be a stated known gap here. The transcript records the turn
      without recording who started it, which is exactly the property needed —
      and the one thing it cannot tell apart on its own is a turn that just
      ENDED from one still going, which is what `_verdict_echo` settles with
      this module's own record of the verdict.

    **One send at a time per FOLDER is NOT decided here** (PR 2, 2026-09-17).
    With the project queue on this function is not the dispatcher: it hands
    what came due to the queue manager and returns (`_tick_queued`), and the
    manager's index is the only record of who owns a working tree. What is
    below runs with the flag off — and in a build with no manager — and it is
    byte-for-byte the pass that shipped before the feature existed.

    **Deferred, never dropped.** An entry targeting a busy session (or a busy
    folder) is left `pending` and untouched — no state is written for it at all
    — so a later tick sends it once the turn ends. Catch-up is unbounded by default, so waiting
    costs it nothing; only an install that set `FUSED_RENDER_SCHEDULE_MAX_LATE`
    can eventually see one swept to `missed`, which is that operator's bound
    doing what they asked and is the same answer the hold has always given.

    **A hold that ends on a clock asks to be woken.** Most holds end on an event
    that already rings the loop (`_turn_ended`, the watcher seeing a run's
    process go). One does not — a transcript that reads live until its window
    lapses — so a pass that held for it arms one timer for the moment that clock
    actually runs out (`_rearm`) rather than leaving the work to the 30-second
    poll.

    Returns the entries actually claimed and attempted, which is the seam the
    tests drive directly instead of waiting on the loop."""
    now = now or _now()
    sent: list[dict] = []
    # Coalesce first, materialize second, sweep third — and that order is the
    # one thing about this sequence worth stating.
    #
    # `_coalesce` collapses a recurring backlog into the one run that should go,
    # possibly MOVING that occurrence's due time forward, so it has to finish
    # before anything reads a due time. `_materialize` then keeps exactly one run
    # ahead of every template (it sees the coalesced state and correctly leaves
    # a template alone while its survivor is still pending). Only then does the
    # sweep look, so an occurrence coming due THIS tick exists by the time it
    # does, and a finished occurrence's successor is created above and correctly
    # ignored below until its own time comes.
    _coalesce(now)
    _materialize(now)
    due, orphans = _sweep_due(now)
    # Orphans are settled HERE, before the busy-session map is read below: an
    # abandoned turn closed this pass frees its session for a follower due in
    # the same pass. Each is isolated (`_resolve_orphans`), so one that raises
    # can no longer abort the dispatch of `due`.
    _resolve_orphans(orphans)
    # THE MANAGER'S PASS, and it is a different shape rather than a smaller one.
    # With the flag on and a manager built, this loop is not the dispatcher any
    # more: there are no folder gates here, no holder map to move forward by
    # hand, no held answers to deliver and no last look, because all four were
    # one derivation of who owns a folder, re-run per pass, and the manager is
    # now the single record of that. A pass HANDS IT WHAT CAME DUE and the
    # manager starts what it can, through `dispatch_entry` — which still carries
    # the session gates, so nothing about two processes on one transcript
    # changes. See design.md, "Scheduler with the flag on".
    #
    # THE SINK IS OPENED BEFORE THE MANAGER IS ASKED FOR, and that order is not
    # cosmetic: asking may BUILD it, and the first build reconciles — which
    # pumps, which dispatches, from inside this very call. A sink opened
    # afterwards would miss those sends and this pass would report an empty
    # hand for messages it had just put on the wire.
    if _pq().enabled():
        _dispatch_sink.entries = []
        try:
            manager = _qm()
            if manager is not None:
                return _tick_queued(manager, due, now)
        finally:
            _dispatch_sink.entries = None
    with _lock:
        entries = _read()
    if not due:
        # Nothing to send, but a message due in a moment still needs its
        # timer — this pass is the last word on the one timer `_rearm` owns.
        _rearm(_soon_pending(entries, now))
        return sent
    busy = _busy_sessions(entries)
    live_seen: dict[str, bool] = {}
    # Memo for `_verdict_echo`, like `live_seen` for `_session_live`: one
    # verdict lookup and at most one tail read per session per pass.
    echo_seen: dict[str, bool] = {}
    # Holds that end on a CLOCK rather than an event — a transcript that reads
    # live until its window lapses — each say how long they have left, and the
    # pass arms one timer for the earliest of them (`_rearm`) instead of leaving
    # the work to the 30-second poll.
    held_soon: list[float] = []
    sessions = {str(e["id"]): str(e.get("session_id") or "") for e in entries}
    for entry_id in due:
        session = sessions.get(entry_id, "")
        # `_claim` takes this and writes it onto a follower; "" for everything
        # else, and with the manager on it is `dispatch_entry` that resolves it.
        resolved = ""
        if session and session in busy:
            logger.debug("holding %s: session %s already has a send in flight",
                         entry_id, session)
            continue
        # …unless what the transcript is showing is the closing rows of a turn
        # we have ALREADY filed a verdict for, which is the one case where the
        # 45-second window holds a message against the very turn it is waiting
        # for (`_verdict_echo`).
        # …and unless it is a person's Retry (`fresh_host`) put back for a
        # moment (`_LEAVE_PENDING`) while the turn it retries is plainly over
        # (`_over_echo`, D1716): "goes in a moment" took the whole window.
        pressed = next((e for e in entries if str(e["id"]) == entry_id), None)
        if (session and _session_live(session, now, live_seen)
                and not _verdict_echo(session, entries, now, echo_seen)
                and not (pressed is not None and pressed.get("fresh_host")
                         and _over_echo(session,
                                        str(pressed.get("target") or ""),
                                        entries))):
            # A turn is open in that conversation and it is not one of ours —
            # the user is typing. Left PENDING, so this is a wait and not a
            # verdict; the next tick after the turn ends sends it.
            #
            # …unless what the transcript is showing is the closing rows of a
            # turn we have ALREADY filed a verdict for, which is the one case
            # where the 45-second window holds a message against the very turn
            # it is waiting for (`_verdict_echo`).
            logger.debug("holding %s: session %s has a live turn", entry_id,
                         session)
            left = _live_expires_in(session, now)
            if left:
                held_soon.append(left)
            continue
        by_entry = next((e for e in entries if str(e["id"]) == entry_id), None)
        if by_entry is not None and session_cap.held(by_entry, session):
            # At the cap: left PENDING, like a busy session, and the next
            # `exited` event (or the 30-second poll) tries again.
            logger.debug("holding %s: at the session cap", entry_id)
            continue
        entry = _claim(entry_id, now, resolved)
        if entry is None:
            continue  # cancelled in the window between the sweep and the claim
        if session:
            # This tick's own sends count too, or two entries due in the same pass
            # would both pass the check above.
            busy.add(session)
        sent.append(entry)
        # The row is IN PROGRESS from this line (`sending`, then `sent` with no
        # verdict — `_message_running`), and the page drawing it has been
        # long-polling for exactly that news. Rung here, before the spawn: the
        # CLI's own registry row lands two to four seconds after the process
        # starts, and that file was the only thing telling the page until now —
        # under the session's key, while the row still sat at `pending:<id>`
        # (Akshil, 2026-09-16: "a new task takes 3-4 seconds to show up as in
        # progress"). Same bell `_turn_ended` rings when the turn closes.
        _notify(_entry_keys(entry))
        _send(entry)
    # `_rearm` owns one timer for the whole module, and this call is the last
    # word for this pass — so it must know about every reason to wake again,
    # not just clock-based holds. A pending entry that was not yet due when
    # `_claim_due` looked (the exact case `_ring` arms a timer for) is folded
    # in here too, or this call would silently cancel that timer without
    # replacing it (Bugbot, 2026-09-16).
    held_soon.extend(_soon_pending(entries, now))
    _rearm(held_soon)
    return sent


def _run_now_refusal(entry: dict) -> str:
    """Why this entry cannot be run now, in the words the user needs.

    One sentence per terminal state rather than one "not pending" for all of
    them: the Board's drag is a physical gesture the user believes in, and
    "already sent" and "you cancelled this" are different pieces of news."""
    state = str(entry.get("state") or "")
    if state == SENDING:
        return ("already sending — it was claimed for sending a moment before "
                "this arrived")
    if state == SENT:
        return "already sent"
    if state == CANCELLED:
        return "cancelled — restore it before it can run"
    if state == MISSED:
        return "already missed — it was past its catch-up bound"
    if state == ERROR:
        return f"already tried and failed: {entry.get('error') or 'unknown error'}"
    if state == RECURRING:
        return ("that is a repeating schedule, not a single message — run one "
                "of its occurrences instead")
    return f"not pending (it is {state or 'in an unknown state'})"


def _asked_now(entry: dict, now: datetime) -> dict:
    """Stamp `run_now_at` on one entry and hand back the stored copy.

    The whole of what a deferred Run now leaves behind. Both arms that defer
    write it — a busy FOLDER (a skip, `_run_now_managed`) and a busy SESSION (a
    refusal that promises the ordinary tick will send it) — because both make
    the same promise about a message whose `due` may be days away, and only one
    of them used to be able to keep it.

    Written under the flag only, like every other queue field the client can
    produce: with the queue off the busy-session arm's promise is the one it has
    always made, and the 30-second poll that keeps it is unchanged.

    Idempotent in the way that matters: pressing Run now twice re-stamps a
    moment that is already in the past, and the line's order reads the earlier
    of `due` and this, so nothing moves."""
    if not _pq().enabled():
        return entry
    entry_id = str(entry.get("id") or "")
    stamp = now.isoformat()
    _update(entry_id, run_now_at=stamp)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == entry_id), None)
    return stored or dict(entry, run_now_at=stamp)


def _goes_when_quiet(entry: dict, now: datetime) -> bool:
    """Will the ordinary tick send this pending entry once its session goes
    quiet — is it due by the line's reckoning (`_queue_due`: its `due`, or a
    Run now stamped under the flag)? A held run-now promises exactly that."""
    try:
        return _queue_due(entry, parse_due(entry.get("due"))) <= now
    except ValueError:
        return False


def _run_now_managed(manager, entry: dict, now: datetime) -> tuple[dict | None,
                                                                    bool, str]:
    """`(answer, took, token)`: run-now's answer when another task owns this
    entry's folder, or None when the folder is this entry's to run in — whether
    this call is what TOOK the folder, and the claim token of the send it
    COUNTED on the owner ("" when nothing is known to be counted — see
    `_claim_folder`): took it, or was absorbed into an owner already filed
    under this entry's own key (`claim_for_send` bumps `turns` for that).

    A `token` without `took` is the race this exists for (2026-11-08): the
    tick claims the folder for a freshly created task a beat before run-now
    does, run-now's claim lands on that same owner and bumps `turns` to 2, and
    then loses the ENTRY claim to the tick and sends nothing. Nothing ever
    gave that count back. In a live app the run's session refile hides it; if
    the app restarts first, one `turn_ended` leaves `turns` at 1 and the
    folder stays owned until the CLI exits — for ever while it holds a
    background job.

    `took` is what every early return below reads before handing the tree back
    (`_release_folder`). A run-now on a message that follows a chat which
    already owns the tree claims `own`, not `took`, and releasing there ended
    the live turn and pumped the next task into the same tree (Bugbot, #1194).

    ONE DERIVATION, NOT TWO (PR 2, 2026-09-17): who owns the folder is
    `manager.owner` and where this message lands is `manager.place` after the
    skip, rather than a holder scan and a count over the store.

    **Skip is the whole gesture.** Run now on a queued task means "this one,
    next" (design.md: `skip` moves the task to index 0 of its folder's line),
    and it never interrupts the run in flight — there is no gesture in this app
    that takes a folder off a live process. `enqueue` first, because a message
    due next Tuesday is in no line at all until `_asked_now` stamps it into one,
    and `enqueue` is idempotent for the ordinary case where it is already there.

    `set_priority` is still written, and only for the Tasks page: the store's
    flag is what the calendar's existing queued display reads. The LINE does not
    read it any more — the manager's index is the order."""
    pq = _pq()
    folder = pq.queue_key(str(entry.get("target") or ""))
    entry_id = str(entry.get("id") or "")
    key = _task_key(entry, _by_id())
    # THE GATE OWNS WHAT IT LETS THROUGH (H3): this is a claim, not a look. A
    # None answer below means the folder is OURS from this instant — every path
    # after it either sends or gives it back (`_release_folder`).
    ok, took, token = _claim_folder(manager, folder, key)
    if not folder or ok:
        return None, bool(took), (token if folder else "")
    set_priority([entry_id], True)
    stored = _asked_now(dict(entry, priority=True), now)
    manager.enqueue(folder, key, entry_id)
    place = manager.skip(key) or {}
    manager.pump(folder)
    owner = manager.owner(folder) or {}
    return {"ok": False, "found": True, "entry": stored, "reason": "queued",
            "queued": True, "position": int(place.get("position") or 1),
            "ahead_task_key": str(owner.get("task") or ""),
            "ahead_session": str(owner.get("session_id") or ""),
            "ahead_run": str(owner.get("run_id") or "")}, False, ""


def run_now(entry_id: str, now: datetime | None = None, *,
            after_limit: bool = False) -> dict:
    """Send one PENDING message immediately: `{"ok", "entry", "reason", "found"}`.

    What the Board's Upcoming -> In Progress drag means. Everything about it is
    the ordinary send brought forward; nothing about it is a second way to send.

    **`due` is not touched, and that is the point.** The obvious implementation
    rewrites the due time to now so the row "looks" consistent, and it destroys
    the only record of what was asked for: the schedule time is a fact about the
    ask, and a message that ran early is a message that ran early. The row reads
    `due` in the future and `fired` now, which is exactly what happened — and it
    is the same split `_entry_at` / `_entry_ran_at` draws on the Tasks side, so
    the calendar still draws the chip on the day the user picked.

    **What a DEFERRED run-now leaves behind is `run_now_at`, not a moved `due`.**
    The rule above held right up until this could answer "queued" instead of
    "sent": a message due tomorrow, skipped to the head of a busy folder's line,
    was in a line nothing could see it in — every reader asks "due ≤ now" and
    tomorrow is not, so the row read `upcoming` again the moment the optimistic
    paint cleared and the scheduler would have waited until tomorrow (browser
    QA, 2026-09-12). A second stamp is the answer: `due` stays the ask, and
    everything that asks "is this waiting to go right now" reads the earlier of
    the two (`_queue_due`, `tasks._queue_at`). Both deferring arms write it —
    see `_asked_now`.

    **The claim is reused, not reimplemented.** `_claim` is the single
    `pending -> sending` transition in this module and it re-reads under the
    lock, so run-now and the tick race each other exactly the way two ticks
    would: one wins, the other is told the entry is no longer pending. Nothing
    can be sent twice, and there is no second spawn path to keep in step with
    claim-before-spawn.

    **A recurring occurrence runs alone.** An occurrence is an ordinary one-shot
    with a `template_id`; running it early leaves the template's `due`, its
    `made`, and its rule untouched, and `_materialize` computes the successor
    from that occurrence's own (unmoved) due time exactly as it would have if
    the occurrence had fired at its proper minute. One run happened sooner; the
    series did not move.

    **A busy session is refused, not forced.** If a turn is already open in the
    conversation this message resumes — one of ours, or the user's own typing —
    sending would put two processes on one transcript, which is the hazard
    `_session_live` exists for and is not one a drag gesture can consent to. The
    entry stays pending, stamped `run_now_at` so "the ordinary tick sends it
    when the conversation goes quiet" is true whatever its `due` says, and the
    reason says so. A turn this module has already filed a verdict for is not
    open, however fresh the transcript looks — `_verdict_echo`.

    **A busy FOLDER is a skip, not a refusal** (project queue on). Another task
    is editing this working tree, so this one cannot go now — but the gesture
    still means something exact, and it is not "nothing happened": Run now on a
    queued task is the Skip verb. The entry is marked `priority`, which puts it
    at the head of its folder's line, and stamped `run_now_at`, which is what
    puts it in that line at all when its `due` is still ahead; it comes back
    `ok: false` with
    `reason: "queued"`, `queued: true` and the position it now holds, so the
    row can read `#1 in line · behind TASK-041` instead of an error. It really
    does run next, within a second or two of that folder freeing (`wake`).

    `found` distinguishes "no such id" (a 404) from "cannot run this one"
    (a 409); the router is what turns them into status codes.

    `after_limit` (Retry now, `retry_after_limit`): a transcript whose last
    word is the limit's own API-error row is a turn that is OVER, however
    fresh and whatever send is still on the books for it — the `_limit_echo`
    exception to the holds below."""
    now = now or _now()
    with _lock:
        entries = _read()
        entry = next((e for e in entries
                      if str(e.get("id") or "") == entry_id), None)
        if entry is None:
            return {"ok": False, "found": False, "entry": None,
                    "reason": f"no scheduled message with id {entry_id!r}"}
        if entry.get("state") != PENDING:
            return {"ok": False, "found": True, "entry": dict(entry),
                    "reason": _run_now_refusal(entry)}
        session = str(entry.get("session_id") or "")
        busy = _busy_sessions(entries)
    # "ANOTHER TASK OWNS THIS WORKING TREE, SO THIS IS A SKIP" — the manager's
    # index and nothing else. With the flag off (or in a build with no manager)
    # there is no folder rule at all and run-now is the one that shipped.
    manager = _qm() if _pq().enabled() else None
    queued, took, token = (_run_now_managed(manager, entry, now)
                           if manager is not None else (None, False, ""))
    if queued is not None:
        return queued
    # Past that line the folder is ours (H3) — but only the call that TOOK it
    # may hand it back. `own` means the chat this message continues is holding
    # the tree with a turn in flight, and `turn_ended` on that owner would kill
    # the live turn and start the next task in the same tree; the message is
    # absorbed by that turn (or goes on the next pass) instead.
    task_key = _task_key(entry)
    held = bool(took)
    # A send COUNTED on an owner this call did not take (absorbed into the
    # owner filed under this entry's own key) is ours to take back when
    # nothing is sent — with `uncount` and the claim's own token, which never
    # ends a turn still holding the folder (`_release_folder` would, and that
    # turn is not ours to end).
    absorbed = bool(token) and not held
    # The echo rule joins run-now's refusal only under the flag: main's run-now
    # refused on a warm transcript alone, and flag off stays that.
    # …AND NEVER OVER A RUN THE AGENT KNOWS IS GOING (`_run_live`): a composer
    # turn spawned a second ago has not written its user row yet, so the
    # transcript still ends on the limit — honouring the echo then would start
    # a second `claude --resume` beside it.
    # …AND THE SAME FOR ANY TURN THE API REFUSED (`_error_echo`, D1716): its
    # error row is the last word, so the liveness is that turn's echo.
    limit_echo = bool(session) and after_limit and _limit_echo(session, entries)
    # …and for a run of ours that died mid-turn (`_dead_run_echo`).
    error_echo = (bool(session) and not limit_echo
                  and (_error_echo(session, entries)
                       or _dead_run_echo(session,
                                         str(entry.get("target") or ""))))
    echo = ((limit_echo or error_echo)
            and not _run_live(session, str(entry.get("target") or ""))
            ) if session else False
    if session and ((session in busy and not echo)
                    or (_session_live(session, now)
                        and not (_pq().enabled()
                                 and _verdict_echo(session, entries, now))
                        and not echo)):
        # "It will go on its own as soon as that turn ends" is a promise, and
        # for a message due next Tuesday it was not true: nothing would look at
        # it again until Tuesday. `_asked_now` is what makes it true — the
        # entry joins the line NOW while its `due` stays what was asked for.
        if held:
            _release_folder(manager, task_key)
        elif absorbed:
            _uncount_folder(manager, entry, task_key, token)
        stored = _asked_now(entry, now)
        if not _goes_when_quiet(stored, now):
            # Flag off, a message due later: nothing stamps it into the line
            # (`_asked_now`), so "it will go when that turn ends" would be a
            # promise nobody keeps — refused, as before D1716 (CodeRabbit
            # #3062).
            return {"ok": False, "found": True, "entry": stored,
                    "reason": ("the conversation this message continues has a "
                               "turn running right now — try again when that "
                               "turn ends")}
        # `held`: not a refusal — the entry goes when the turn ends (D1716).
        return {"ok": False, "found": True, "entry": stored,
                "held": True,
                "reason": ("the conversation this message continues has a turn "
                           "running right now — it will go on its own as soon "
                           "as that turn ends")}
    if echo and error_echo and not entry.get("fresh_host"):
        # Past the hold on the error's echo: like Retry now (D1707), the send
        # takes a FRESH process — the chat's idle host is ended first
        # (`_fresh_host`), never a second CLI spawned beside it, and a new
        # process is the one that sees a login or plan fixed since.
        _set_if_pending(entry_id, fresh_host=True)
    claimed = _claim(entry_id, now)
    if claimed is None:
        # Lost the race with a tick (or another run-now) between the read above
        # and the claim. Refused rather than forced — the same answer
        # `cancel_queued` gives to the same race, and for the same reason.
        if held:
            _release_folder(manager, task_key)
        elif absorbed:
            _uncount_folder(manager, entry, task_key, token)
        return {"ok": False, "found": True, "entry": None,
                "reason": ("already claimed for sending — the scheduler got to "
                           "it first")}
    _notify(_entry_keys(claimed))  # in progress from the claim, as in `tick`
    _send(claimed)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == entry_id), None)
    stored = stored or claimed
    if stored.get("state") == PENDING:
        # `_send` put it back (a Retry now whose chat's old process is still
        # closing, `_LEAVE_PENDING`, D1707): nothing went, so the folder claim
        # this call took is let go, and the answer says it is waiting.
        if held:
            _release_folder(manager, task_key)
        elif absorbed:
            _uncount_folder(manager, entry, task_key, token)
        return {"ok": False, "found": True, "entry": stored, "queued": True,
                "reason": RETRY_WAITING}
    if manager is not None:
        # THE FOLDER IS ALREADY OURS (the claim above); this RE-FILES the owner
        # under the names the send just produced — the run it created and the
        # session it resumed — so `is_free` answers to all three and the next
        # message in this conversation is not told it is behind itself.
        folder = _pq().queue_key(str(stored.get("target") or ""))
        if folder:
            try:
                manager.started(folder, _task_key(stored),
                                str(stored.get("run_id") or ""),
                                str(stored.get("session_id") or ""))
            except Exception:  # noqa: BLE001 — the send happened either way
                logger.debug("could not record the run-now owner of %s",
                             folder, exc_info=True)
    return {"ok": True, "found": True, "entry": stored, "reason": ""}


# ------------------------------------------------------------------ re-sending
#
# A message that RAN and broke has no pending entry — `run_now` claims a pending
# one, and the run that failed spent itself. So the Re-run affordance the user
# asked for could not be offered in the exact case they asked for it, and no
# amount of button wiring fixes that: the store had no verb for it.
#
# **The verb is not "run that row again", it is "ask again".** A task is a
# thread and asking for the work a second time is another MESSAGE in that
# thread, not a rewriting of the message that failed. Everything below falls out
# of that one sentence:
#
#   * the original entry is untouched — its `state`, `due`, `fired` and `error`
#     stay, so history keeps saying that run happened and broke. Same principle
#     as run-now not touching `due`: what was asked for, and what happened, are
#     facts and not fields to tidy;
#   * the new entry is an ordinary one-off `pending` at `due = now`, created by
#     `create` like any other message and sent by `run_now` like any other
#     early send. No second construction path and no second spawn path;
#   * it resumes the session the original actually RAN in
#     (`claude_session_id`), so the re-ask continues the conversation rather
#     than opening a second one beside it.

# The states a message may be re-sent FROM: a run that went and ended.
#
# `sent` covers every way a turn resolved — ok, failed, cancelled, unknown —
# because all of them are "it went", and a turn that ended badly is the ordinary
# reason to ask again. `error` is a send that never got off the ground, which is
# the same news one step earlier.
#
# A `sent` entry whose turn is still OPEN is deliberately included rather than
# refused: the new message simply queues behind it. `_busy_sessions` holds it
# until the turn ends, which is the serialisation two messages into one thread
# have always had, and is a better answer than a refusal the user would have to
# re-issue by hand a minute later.
RESENDABLE = (SENT, ERROR)


def _resend_refusal(entry: dict) -> str:
    """Why this entry cannot be re-sent, in the words the user needs — the
    counterpart of `_run_now_refusal`, and deliberately as specific.

    The two live states point AT run-now rather than away: "nothing happened"
    is not a reason to do nothing, it is a reason to use the other button.

    **`missed` and `cancelled` are refused, and for the same reason:** neither
    ever went, so there is no message to send *again*. `missed` is the sharper
    of the two — its commonest source is `_coalesce` dropping a repeat's stale
    runs, and a re-send button that replayed them one at a time would undo,
    click by click, the one rule that stops a week of "daily at 9am" landing in
    a thread on Monday morning. `cancelled` is a decision the user made; undoing
    it is `restore`'s job on the one cancel worth walking back (a skipped
    occurrence), not this one's. Both are told to schedule it again, which is
    the honest way to ask for work that never ran."""
    state = str(entry.get("state") or "")
    if state == PENDING:
        return ("not sent yet — this message is still scheduled, so there is "
                "nothing to send again; run it now, or let it go at its time")
    if state == SENDING:
        return ("already sending — it was claimed for sending a moment before "
                "this arrived; wait for that run before asking again")
    if state == CANCELLED:
        return ("cancelled — it never went, so there is nothing to send again; "
                "schedule it again instead")
    if state == MISSED:
        return ("never ran — a missed run was skipped rather than sent (only "
                "the latest missed run of a repeat goes), so re-sending it "
                "would replay work the schedule decided against; schedule it "
                "again if you want it now")
    if state == RECURRING:
        return ("that is a repeating schedule, not a message that ran — "
                "re-send one of its runs instead")
    return f"cannot be re-sent (it is {state or 'in an unknown state'})"


def resend(entry_id: str, now: datetime | None = None, *,
           auto: bool = False, permission_mode: str = "") -> dict:
    """Ask again: store the original's message as a NEW one-off due now and send
    it. `{"ok", "entry", "reason", "found"}`, where `entry` is the NEW entry.

    **The original is not modified in any way.** It is read, and that is all.
    A row that says "this ran at 09:00 and broke" goes on saying it.

    **The new entry continues the same thread.** `session_id` is copied from the
    original's `claude_session_id` — the session its turn actually ran in, which
    is the only field that knows — so the re-ask resumes that conversation. It
    is stamped `session_learned`, because that id was learned by the system from
    a run rather than chosen by a user, which is exactly the provenance
    `_chain_session` records when it teaches a template the same fact. An
    original that never reached a session (a send that failed before Claude
    Code minted one) copies "", and the new message opens a fresh thread — the
    only honest answer when there is no thread to continue.

    **`template_id` is NOT carried, and that is the load-bearing decision.** A
    re-send is a manual re-ask, not a scheduled run of the rule, and counting it
    as an occurrence would corrupt the series three ways at once: `_materialize`
    refuses to make a template's next run while any occurrence of it is pending,
    so a re-send would BLOCK the schedule for as long as it sat in the queue;
    `_coalesce` would read it as backlog and could move its due time or mark it
    missed; and cancelling the template would cascade onto it. The `count` /
    `until` budgets are the fourth: `made` measures what the template put on the
    calendar, and a button press never did. So the new entry is a plain one-off
    — the template's `made`, its `due` and its future occurrences are as
    untouched as the original entry is.

    **The claim path is reused, not reimplemented.** The new entry is created by
    `create` and sent by `run_now`, which claims through `_claim` like
    everything else. Claim-before-spawn is unchanged, and there is no second way
    to spawn to keep in step.

    `ok` is true once the new message EXISTS, not only when it went out
    immediately. If the conversation it resumes has a turn running, `run_now`
    refuses the early send and says so; the entry stays pending at the head of
    the queue and the ordinary tick sends it when the turn ends. Reporting that
    as a failure would be a lie about a message that is really scheduled — so it
    comes back in `reason` as a note beside `ok: true`.

    `found` distinguishes "no such id" (a 404) from "cannot re-send this one"
    (a 409), exactly as `run_now` does; the router maps them.

    Raises ValueError for a target that has since been deleted (`create`'s own
    validation), which the router turns into a 400."""
    now = now or _now()
    with _lock:
        original = next((e for e in _read()
                         if str(e.get("id") or "") == entry_id), None)
    if original is None:
        return {"ok": False, "found": False, "entry": None,
                "reason": f"no scheduled message with id {entry_id!r}"}
    if original.get("state") not in RESENDABLE:
        return {"ok": False, "found": True, "entry": dict(original),
                "reason": _resend_refusal(original)}

    # One re-ask per original at a time: a second press joins the first. On
    # its SESSION's retry lock when it has one — the lock Retry now and
    # `resay` hold — so no two retry roads check-and-send into one
    # conversation at once (D1717).
    session = str(original.get("claude_session_id") or "")
    with _retry_lock(session or "resend:" + entry_id):
        return _resend(original, entry_id, now, auto, permission_mode)


def _resend_attachments(original: dict) -> list[dict]:
    """The original's attachments that still pass the request check (D1716):
    a file pruned since is dropped rather than refusing the whole re-ask."""
    kept = []
    for item in _stored_attachments(original):
        try:
            path = _shot_path(item.get("path"), "attachments")
        except (ValueError, OSError):
            continue
        kept.append({**item, "path": path})
    return kept


def _resend(original: dict, entry_id: str, now: datetime,
            auto: bool = False, permission_mode: str = "") -> dict:
    """`resend` under its original's lock. `auto` / `permission_mode`: the
    background job's re-ask (D1717) — marked, and never on a mode above the
    one it names (the chat's own)."""
    # A RE-ASK OF THIS MESSAGE STILL WAITING (held behind a live turn) is the
    # answer to a second press: it is run again, never joined by another
    # copy — two presses were two messages (D1716).
    # …AND SO IS ONE GOING OUT OR JUST SENT with no verdict yet
    # (`_still_going`, D1717): the background job and a person's press, or two
    # windows, a second apart, made two messages. One already answered is
    # over: a press after it is a new message.
    with _lock:
        reasks = [e for e in _read() if e.get("resent_from") == entry_id]
    newest = reasks[-1] if reasks else None
    waiting = next((e for e in reasks if e.get("state") == PENDING), None)
    if waiting is None and newest is not None and _still_going(
            newest, _reask_session(newest), now):
        return {"ok": True, "found": True, "entry": dict(newest), "reason": ""}
    session = str(original.get("claude_session_id") or "")
    if waiting is None:
        # …AND ANY OTHER RETRY OF THIS CONVERSATION in flight (`resay`, Retry
        # now), checked under the session's lock all three roads hold: a
        # press on one road and the job on another never make two messages
        # (D1717).
        going = _retry_going(session, now)
        if going is not None:
            return {"ok": True, "found": True, "entry": going, "reason": ""}
    if waiting is not None:
        waiting_id = str(waiting.get("id") or "")
        outcome = run_now(waiting_id, now)
        with _lock:
            stored = next((e for e in _read()
                           if str(e.get("id") or "") == waiting_id), waiting)
        note = (str(outcome.get("reason") or "")
                if stored.get("state") == PENDING else "")
        return {"ok": True, "found": True, "entry": stored, "reason": note}

    own_mode = str(original.get("permission_mode") or "")
    fresh = create(
        str(original.get("target") or ""), str(original.get("message") or ""),
        now,
        session_id=session,
        # Copied rather than defaulted: the mode is a choice made per message
        # (see `_SCHEDULED_PERMISSION_MODE`), and asking the same thing again
        # under a different one would be a different ask.
        # The job's re-ask: never above the chat's own mode (D1717).
        permission_mode=(least_permissive(own_mode or _SCHEDULED_PERMISSION_MODE,
                                          permission_mode)
                         if permission_mode else own_mode),
        title=original.get("title"), description=original.get("description"),
        # The system learned this id from a run; nobody chose it. Same marker
        # `_chain_session` writes, for the same fact.
        session_learned=bool(session),
        # KEPT, where there is one: a re-ask of a message a chat queued is
        # still that chat's message, and the composer it belongs to should no
        # more be shut by the second ask than it was by the first. An original
        # with no origin copies "" and the new entry has none either.
        origin=str(original.get("origin") or ""),
        # Same rule for the bot that asked (Bugbot, PR #1646): a re-ask of a
        # bot's build is still that bot's task, and the fresh id matches
        # nothing else the bot recorded.
        bot=str(original.get("bot") or ""),
        # And the agent (D2): a re-ask goes to the agent that was asked —
        # Claude for an original that predates the field, never the default.
        backend=_entry_backend(original),
        # …on the model, effort, files and MCP posture it was asked with
        # (D1716): a re-ask naming none ran on the CLI default model.
        model=str(original.get("model") or ""),
        effort=str(original.get("effort") or ""),
        attachments=_resend_attachments(original) or None,
        strict_mcp=bool(original.get("strict_mcp")),
        # Into a conversation that exists, a re-ask never spawns beside its
        # idle host (`_fresh_host`, D1717).
        fresh_host=bool(session), auto_retry=auto)
    # Provenance, and the ONLY link between the two rows — the original is not
    # written to, so without this nothing records that the second message is a
    # re-ask of the first. Written after creation rather than threaded through
    # `create`: a re-send is the only caller that has anything to say here, and
    # a merge on a pending entry is safe whatever a tick does in between.
    _update(fresh["id"], resent_from=entry_id)
    outcome = run_now(fresh["id"], now)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == fresh["id"]), None)
    entry = stored or dict(fresh, resent_from=entry_id)
    # A note only while it is still waiting. Once it has gone (or a tick got to
    # it first) `run_now`'s refusal describes a race that is over, and repeating
    # it to the user would report a problem they do not have.
    note = str(outcome.get("reason") or "") if entry.get("state") == PENDING else ""
    return {"ok": True, "found": True, "entry": entry, "reason": note}


# ------------------------------------------------- the usage-limit comeback
#
# When a chat turn dies on the plan's usage limit the chat books ONE scheduled
# message on that session, due when the window reopens (`protocol/quota.ts`
# CONTINUE_TITLE / CONTINUE_PROMPT, `run-controller.scheduleComeback`). These
# are the same two constants, restated: they are a wire fact between the chat
# that books the entry and this module, which keeps it single, retires it once
# the conversation has moved on, and runs it early on "Retry now".
COMEBACK_TITLE = "Continue after usage limit"
COMEBACK_PROMPT = ("Your usage limit has reset. Continue the task you were "
                   "working on where it stopped. Do not repeat steps that "
                   "were already completed.")
# What a Retry of a typed message whose run broke sends when Claude had already
# worked in that turn (D1717, the D1707 rule): resume, never restart. No word
# of the usage limit — this turn broke on something else.
RETRY_CONTINUE_PROMPT = ("Continue the task you were working on where it "
                         "stopped. Do not repeat steps that were already "
                         "completed.")


# Seconds past the reset the chat books the comeback (`quota.ts`
# CONTINUE_GRACE_S), and THE FURTHEST AHEAD a reset may be for one to be booked
# at all (`quota.ts` COMEBACK_MAX_AHEAD_S, Akshil 2026-12-07). The comeback is
# for the five-hour window: a weekly or monthly (usage-credit) limit reset days
# away would park a "continue" prompt on the calendar for days — one booked for
# Dec 31 put a Done session under "in 24d". The chat says when such a limit
# resets and offers Retry now; nothing is scheduled.
COMEBACK_GRACE_S = 60
COMEBACK_MAX_AHEAD_S = 5 * 3600


def _said(text) -> str:
    return " ".join(str(text or "").split())


def is_comeback(entry: dict | None) -> bool:
    """Is this entry the chat's usage-limit comeback? BOTH of its marks: the
    title and the fixed continue prompt (`quota.ts` CONTINUE_TITLE /
    CONTINUE_PROMPT, the same pair the chat's `schedIsComeback` asks for). A
    person's own message that happens to carry the title says something else,
    and is never cancelled, superseded or gated as a comeback."""
    return (bool(entry)
            and str(entry.get("title") or "").strip() == COMEBACK_TITLE
            and _said(entry.get("message")) == _said(COMEBACK_PROMPT))


def comeback_too_far(entry: dict | None, now: datetime | None = None) -> bool:
    """Is this comeback for a reset five hours or more after it was booked (or
    `now`, for one not stored yet) — a window that is not the five-hour one?
    Such a comeback is never booked (`quota.comebackWanted`), and one an older
    build booked is called off (`comeback_retired`). False when the times
    cannot be read."""
    if not is_comeback(entry):
        return False
    try:
        due = parse_due(str(entry.get("due") or "")).timestamp()
        created = str(entry.get("created") or "")
        booked = (parse_due(created).timestamp() if created
                  else (now or _now()).timestamp())
    except ValueError:
        return False
    return due - COMEBACK_GRACE_S - booked >= COMEBACK_MAX_AHEAD_S


def _comeback_session(entry: dict) -> str:
    return str(entry.get("session_id") or entry.get("claude_session_id") or "")


def pending_comebacks(session_id: str,
                      entries: list[dict] | None = None) -> list[dict]:
    """Every PENDING comeback booked on this session, soonest first."""
    if not session_id:
        return []
    if entries is None:
        with _lock:
            entries = _read()
    found = [dict(e) for e in entries
             if e.get("state") == PENDING and is_comeback(e)
             and _comeback_session(e) == session_id]
    found.sort(key=lambda e: str(e.get("due") or ""))
    return found


def supersede_comebacks(entry: dict) -> list[str]:
    """ONE COMEBACK PER CONVERSATION: cancel every other pending comeback on the
    session `entry` (a comeback just booked) belongs to, and return their ids.

    A retry that hits the limit again books a fresh one, a second window open on
    the same chat books its own, a reload books again — and each of them is the
    same promise ("continue when the window reopens"). Kept side by side they
    would each fire the continue prompt into one conversation. The newest wins:
    it carries the newest reset time the CLI reported."""
    if not is_comeback(entry):
        return []
    session = _comeback_session(entry)
    keep = str(entry.get("id") or "")
    gone = []
    for other in pending_comebacks(session):
        # A Retry now or an "Ask again" copy is a person's press, not a second
        # booking of the same promise: never superseded (CodeRabbit #2749),
        # as `comeback_retired` never calls it off.
        if _asked_again(other):
            continue
        other_id = str(other.get("id") or "")
        if other_id and other_id != keep and cancel(other_id) is not None:
            gone.append(other_id)
    if gone:
        _notify(_entry_keys(entry))
    return gone


_LIMIT_WORDS = ("usage limit", "session limit", "your 5-hour limit", "weekly limit")
# …and the CLI's PER-MODEL sentence, which names the model instead of a window:
# "You've hit your Fable limit · resets Dec 17 at 8:30pm (Asia/Calcutta).
# Switch to another model to continue." (D1707). Any "hit your <x> limit" but a
# rate limit, which is a 429 and a break. The same pattern as tasks.py
# `_HIT_LIMIT_RE` and agent.py's; a test pins the three equal.
_HIT_LIMIT_RE = re.compile(r"\bhit your ([\w .\-]{1,40}?)(?<!\brate) limit\b")


def _limit_row(obj: dict) -> bool:
    """Is this transcript record the plan's usage-limit row — Claude Code's
    API-error row, by its words or by the rejected window riding on it (the
    same test tasks.py `_limit_facts` applies)?"""
    if obj.get("type") != "assistant" or obj.get("isApiErrorMessage") is not True:
        return False
    limits = obj.get("quotaLimits")
    if isinstance(limits, dict) and limits.get("status") == "rejected":
        return True
    message = obj.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    text = " ".join(str(b.get("text") or "") for b in content or []
                    if isinstance(b, dict)).lower()
    return (any(word in text for word in _LIMIT_WORDS)
            or bool(_HIT_LIMIT_RE.search(text)))


def _api_error_row(obj: dict) -> bool:
    """Is this transcript record ANY final API-error row — Claude Code's own
    report that the API refused the turn (login, plan, overload, the limit)?
    Nothing is written after one: the turn is over (D1716)."""
    return obj.get("type") == "assistant" and obj.get("isApiErrorMessage") is True


def _limit_tail(session_id: str,
                row=None) -> tuple[bool, bool, float, bool] | None:
    """`(seen, resumed, at, last)` off the transcript's tail: is there a
    usage-limit row in it (or a row `row` accepts, `_error_echo`), has the conversation said anything since the LAST
    one — any main-thread assistant row after it that is not itself an API
    error (a reply, a bare tool call: the API served a request) — that row's
    own timestamp (0.0 unreadable), and is it still the last message (no user
    or assistant row after it: nobody has opened a turn since). None when the
    transcript cannot be read."""
    try:
        from fused_render import session_liveness

        path = session_liveness.transcript_path(session_id)
        lines = session_liveness._tail_lines(path) if path else None
    except Exception:  # noqa: BLE001 — no evidence
        logger.debug("could not read the transcript for %s", session_id,
                     exc_info=True)
        return None
    if lines is None:
        return None
    seen = resumed = last = False
    at = 0.0
    for line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            # A row still being written (session_liveness reads a half line
            # as a write in flight): something came after any limit row, so
            # the limit is not the last word (CodeRabbit #2749).
            last = False
            continue
        if not isinstance(obj, dict) or obj.get("isSidechain"):
            continue
        if (row or _limit_row)(obj):
            seen, resumed, last = True, False, True
            try:
                at = parse_due(str(obj.get("timestamp") or "")).timestamp()
            except ValueError:
                at = 0.0
        elif obj.get("type") in ("user", "assistant") and not obj.get("isMeta"):
            last = False
            if (seen and obj.get("type") == "assistant"
                    and obj.get("isApiErrorMessage") is not True):
                resumed = True
    return seen, resumed, at, last


def _comeback_stale(entry: dict) -> bool:
    """Has the conversation this comeback would continue ALREADY gone on?
    False whenever the transcript cannot say.

    WITH A LIMIT ROW IN THE TAIL, the question is whether Claude said anything
    after the LAST one (`_limit_tail`) — whenever the comeback was booked.
    A comeback can be booked AFTER the reply (a second window re-attaching to
    the old limited run, a reload's probe), and "a reply newer than the
    booking" never retired that one (Akshil, 2026-12-07). And a turn that
    resumed and then failed or was stopped for another reason still resumed:
    the window is open, there is nothing to "continue after the limit".

    WITHOUT ONE (the limit row not written yet at booking, or scrolled out of
    the tail by a long reply since), the old rule: a finished reply newer than
    the booking."""
    session = _comeback_session(entry)
    if not session:
        return False
    tail = _limit_tail(session)
    if tail is None:
        return False
    seen, resumed, _at, _last = tail
    if seen:
        return resumed
    try:
        booked = parse_due(str(entry.get("created") or "")).timestamp()
    except ValueError:
        return False
    try:
        from fused_render import session_liveness

        last = session_liveness.session_last_turn(session)
    except Exception:  # noqa: BLE001 — no evidence is "not stale"
        return False
    return bool(last) and last.get("state") == "ok" \
        and float(last.get("at") or 0.0) > booked


def _error_echo(session_id: str, entries: list[dict] | None = None) -> bool:
    """`_limit_echo` for ANY final API-error row (D1716): a Retry pressed
    seconds after a turn the API refused ("Claude Code can't use your Claude
    subscription…", a login, an overload) was held as "a turn running right
    now" for the 45-second window, answered "Retry did not go through", and
    went up to 45 s later (Akshil's recording, 2026-12-17). That turn is over:
    its error row is the transcript's last word."""
    return _limit_echo(session_id, entries, row=_api_error_row)


# How far past a dead run's last log write the transcript may still be its own
# (the CLI writes both within the same moment). Short on purpose: a terminal
# that resumed the chat later is somebody's live turn, never an echo.
_DEAD_RUN_SLACK_S = 5.0


def _dead_run_echo(session_id: str, target: str) -> bool:
    """Is this session's liveness only the echo of a run of OURS that died
    mid-turn — its process gone, its turn never closed (`agent._died_mid_turn`,
    the chat's "claude stopped unexpectedly…" row) — with nothing written to
    the transcript since (D1716)? Then nothing is running, and a Retry goes
    now instead of waiting out the 45-second window. False whenever it cannot
    be told."""
    if not (session_id and target):
        return False
    try:
        from fused_render import session_liveness

        agent = _pq().agent_module()
        if agent is None:
            return False
        last_run = agent._session_task_registry(target, session_id)[2]
        if not last_run or not agent._died_mid_turn(last_run):
            return False
        path = session_liveness.transcript_path(session_id)
        if not path:
            return False
        out = os.path.join(last_run, "out.jsonl")
        if os.path.getmtime(path) > os.path.getmtime(out) + _DEAD_RUN_SLACK_S:
            return False
        # …AND THE TRANSCRIPT'S LAST ROW IS THAT RUN'S OWN (CodeRabbit
        # #3062): the clock alone let a terminal that resumed the chat inside
        # the slack read as the dead run's echo — a second `claude` beside it.
        # The CLI streams each row's `uuid` to the run's log, so a last row
        # the log never named was written by somebody else.
        uuid = _last_row_uuid(session_liveness._tail_lines(path) or [])
        return bool(uuid) and _log_names(out, uuid)
    except Exception:  # noqa: BLE001 — no evidence is no echo
        logger.debug("could not read the last run of %s", session_id,
                     exc_info=True)
        return False


def _last_row_uuid(lines) -> str:
    """The `uuid` of the transcript's last main-thread user/assistant row, ""
    when it has none or a row is still being written."""
    uuid = ""
    for line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            uuid = ""
            continue
        if (isinstance(obj, dict) and not obj.get("isSidechain")
                and obj.get("type") in ("user", "assistant")):
            uuid = str(obj.get("uuid") or "")
    return uuid


# How much of a run's log the row lookup reads: the transcript's last row is
# the last thing the run wrote, so it sits near the end.
_LOG_TAIL_BYTES = 4 * 1024 * 1024


def _log_names(out_path: str, uuid: str) -> bool:
    """Does this run's log (its tail) carry `uuid` — a row it wrote itself?"""
    with open(out_path, "rb") as fh:
        fh.seek(0, os.SEEK_END)
        fh.seek(max(0, fh.tell() - _LOG_TAIL_BYTES))
        return uuid.encode() in fh.read()


def _over_echo(session_id: str, target: str,
               entries: list[dict] | None = None) -> bool:
    """The turn this session's liveness comes from is OVER and nothing of the
    agent's is going: its last word is a final API-error row (`_error_echo`,
    the usage limit included) or its run died mid-turn (`_dead_run_echo`),
    and the live-run registry holds no run of it (`_run_live`)."""
    return ((_error_echo(session_id, entries)
             or _dead_run_echo(session_id, target))
            and not _run_live(session_id, target))


def _limit_echo(session_id: str, entries: list[dict] | None = None,
                row=None) -> bool:
    """Is this session's liveness — or a send still on the books for it — only
    the ECHO of the turn the usage limit ended: the transcript's last word that
    turn's limit row (`_limit_tail`: seen, nothing since)?

    Retry now pressed within the 45-second window after the limit hit was held
    as "a turn running right now", and the continue went up to 45 s later from
    the scheduler, which the chat never adopted: no running state, the pause
    still drawn over a turn that was going (2026-12-04 and 2026-12-07). Nothing
    writes after a final API-error row; a turn someone opened since ends on a
    `user` row or a reply and reads `open` / `ok`, which still holds."""
    tail = _limit_tail(session_id, row)
    if not tail or not tail[0] or not tail[3]:
        return False
    # Every send still on the books for this session went out BEFORE that
    # limit row — so the limit row is its answer. One that fired after it (a
    # Retry now pressed a second ago, its prompt not written yet) is in flight.
    for entry in entries or ():
        state = entry.get("state")
        if state != SENDING and not (state == SENT and not entry.get("turn")):
            continue
        if session_id not in (str(entry.get("session_id") or ""),
                              str(entry.get("claude_session_id") or "")):
            continue
        try:
            fired = parse_due(str(entry.get("fired") or "")).timestamp()
        except ValueError:
            return False
        if not tail[2] or fired >= tail[2]:
            return False
    return True


def _run_live(session_id: str, target: str) -> bool:
    """Does the agent's live-run registry hold a run of this session that is
    GOING — a turn open in it, or spawned and not yet written (no output is an
    open turn: `agent._live_run`)? The transcript cannot see the second: the
    CLI writes the prompt's row only once it is up. False when the registry
    cannot be read — the transcript's own word stands then, as before."""
    if not (session_id and target):
        return False
    try:
        agent = _pq().agent_module()
        if agent is None:
            return False
        return bool((agent._live_run(target, session_id) or {}).get("run_id"))
    except Exception:  # noqa: BLE001 — unreadable is no evidence of a run
        logger.debug("could not read the live run of %s", session_id,
                     exc_info=True)
        return False


def comeback_retired(entry: dict | None) -> bool:
    """Should this PENDING comeback be called off rather than sent — booked for
    a reset outside the five-hour window (`comeback_too_far`), or for a
    conversation that has already gone on (`_comeback_stale`)? False for any
    entry that is not a comeback."""
    if not is_comeback(entry) or _asked_again(entry):
        return False
    return comeback_too_far(entry) or _comeback_stale(entry)


def _asked_again(entry: dict) -> bool:
    """A copy a PERSON asked for — "Ask again" on a comeback (`resent_from`)
    or Retry now (`retry_of`): never called off as stale."""
    return "resent_from" in entry or "retry_of" in entry


# What a Retry now that could not go this second says (`run_now`, D1707).
RETRY_WAITING = ("waiting for the chat's last process to close — the retry "
                 "goes in a moment")

# How long a Retry now that has gone out is still "the retry" a second press
# joins rather than repeats (D1707), unless its run has already ended on the
# limit again.
RETRY_JOIN_S = 120.0


def _ended_on_limit(entry: dict, session_id: str) -> bool:
    """Did this send's run end on the usage limit — a limit row in the
    transcript's tail newer than the send, with nothing served since?"""
    tail = _limit_tail(session_id)
    if not tail or not tail[0] or tail[1]:
        return False
    try:
        fired = parse_due(str(entry.get("fired") or "")).timestamp()
    except ValueError:
        return True
    return not tail[2] or tail[2] >= fired


def retry_in_flight(session_id: str, now: datetime | None = None,
                    entries: list[dict] | None = None, *,
                    resay: bool = False) -> dict | None:
    """The retry a second press of Retry now joins (D1707), or None: the
    newest Retry now (`retry_of`) on this session — with `resay`, also the
    chat's own "send it again" (`immediate`) — while it is still IN FLIGHT:
    waiting, going out, or sent in the last `RETRY_JOIN_S` with its turn still
    running (`turn` ""), or answered (`ok`) with no limit row newer than it.

    Only the newest such send is asked. One whose turn FAILED for any reason
    (a 529, "Please run /login" after an account switch), was cancelled, or
    lost its watch is over, and so is one that ended on the limit again: the
    reader fixed something and pressed again, and that press is a new retry —
    joining it would make Retry dead for the whole window."""
    if not session_id:
        return None
    now = now or _now()
    if entries is None:
        with _lock:
            entries = _read()
    for entry in reversed(entries):
        if _comeback_session(entry) != session_id \
                and str(entry.get("claude_session_id") or "") != session_id:
            continue
        retry = "retry_of" in entry
        if not (retry or (resay and entry.get("immediate"))):
            continue
        state = entry.get("state")
        if state == PENDING and not retry:
            # A waiting `immediate` entry may be any one-off the reader
            # scheduled: only one ALREADY going out is the chat's resend. A
            # press never runs it.
            continue
        if state == PENDING:
            return dict(entry)
        return (dict(entry) if _still_going(entry, session_id, now, answered=True)
                else None)
    return None


def _still_going(entry: dict, session_id: str, now: datetime, *,
                 answered: bool = False) -> bool:
    """Is this send still the answer a second ask joins (D1707, D1717): going
    out (`sending`), or sent in the last `RETRY_JOIN_S` with its turn still
    running, and not ended on the usage limit since? A failed, cancelled or
    re-limited one is over. `answered`: a turn answered `ok` joins too —
    Retry now's rule (D1707); a re-ask (`resend`, `resay`) joins only one with
    no verdict yet, so a deliberate press after an answer sends (D1717)."""
    state = entry.get("state")
    if state == SENDING:
        return True
    if state != SENT:
        return False
    if str(entry.get("turn") or "") not in (("", "ok") if answered else ("",)):
        return False
    try:
        made = parse_due(str(entry.get("fired") or entry.get("created")
                             or "")).timestamp()
    except ValueError:
        return False
    if now.timestamp() - made > RETRY_JOIN_S:
        return False
    return not (session_id and _ended_on_limit(entry, session_id))


def _retry_going(session_id: str, now: datetime,
                 entries: list[dict] | None = None) -> dict | None:
    """ANY retry of this conversation still in flight, whichever road made it
    (D1717): a Retry now or a chat's send-again (`retry_in_flight`), or a
    re-ask (`resent_from`) — waiting, going out, or sent with no verdict yet
    (`_still_going`). Every retry road asks it under the session's retry lock
    before it creates, so a press on one road and the job on another make one
    message, never two."""
    if not session_id:
        return None
    if entries is None:
        with _lock:
            entries = _read()
    going = retry_in_flight(session_id, now, entries, resay=True)
    if going is not None and (going.get("state") == PENDING
                              or _still_going(going, session_id, now)):
        return going
    for entry in reversed(entries):
        if not entry.get("resent_from") or session_id not in (
                str(entry.get("session_id") or ""),
                str(entry.get("claude_session_id") or "")):
            continue
        if entry.get("state") == PENDING or _still_going(entry, session_id, now):
            return dict(entry)
        break
    return None


def _reask_session(entry: dict) -> str:
    """The conversation a re-ask went into: the one it named, else the one its
    run learned."""
    return str(entry.get("session_id") or entry.get("claude_session_id") or "")


def resay(session_id: str, target: str, message: str, *, backend: str = "",
          model: str = "", effort: str = "", now: datetime | None = None,
          permission_mode: str = "", auto: bool = False) -> dict:
    """SAY A TYPED MESSAGE AGAIN — the Retry of a chat whose typed message's
    run broke (tasks-lib `rerunAction`'s `resay`): `{"ok", "found", "entry",
    "reason", "queued", "created"}`, `entry` the re-ask, `created` true only when
    this call created it. `message` is the caller's final words — the
    router's reading of the transcript (`tasks.resay_words`, D1717).

    A typed message has no entry to copy (`resend`), so its words go as a new
    one-off into the session, sent now through `run_now` and its claim like
    every other send, on the chat's agent, model and effort. ONE FUNCTION FOR
    THE PRESS AND THE BACKGROUND JOB (D1716, D1717): `POST /api/schedule/resay`
    and `auto_retry` both call it.

    SEND ONCE, keyed on the server (D1717): the re-ask carries `resay_of` (the
    words), and a second ask on the same session joins the newest re-ask of
    the same words while it waits (run again, never copied), goes out, or was
    sent in the last `RETRY_JOIN_S` with no verdict yet (`_still_going`); one
    already answered is over, and a new ask is a new message.
    The check, the create and the send hold the session's retry lock, so a
    person's press and a job pass in the same instant make one message — and
    any OTHER retry of the session in flight (`_retry_going`) is joined too.

    `permission_mode` / `auto`: the background job's re-ask — the chat's own
    mode (never above the scheduler's default) and its mark (D1717). A press
    names neither and runs as it always did."""
    now = now or _now()
    words = str(message or "").strip()
    if not session_id or not words:
        return {"ok": False, "found": False, "entry": None, "queued": False,
                "created": False,
                "reason": "nothing to say again — no conversation or no words"}
    mark = _said(words)
    with _retry_lock(session_id):
        with _lock:
            reasks = [e for e in _read() if e.get("resay_of") == mark
                      and session_id in (str(e.get("session_id") or ""),
                                         str(e.get("claude_session_id") or ""))]
        newest = reasks[-1] if reasks else None
        if newest is not None and newest.get("state") == PENDING:
            return _resay_sent(str(newest.get("id") or ""), newest, now,
                               created=False)
        if newest is not None and _still_going(newest, session_id, now):
            return {"ok": True, "found": True, "entry": dict(newest),
                    "queued": False, "reason": "", "created": False}
        # ANY RETRY OF THIS CONVERSATION already waiting or going, whatever
        # its words or road, is the answer (CodeRabbit #3065, D1717): a stale
        # press resolves to "continue" once the job's re-ask of the words has
        # worked, and a Retry now beside it must not add a second message.
        # Only one still waiting or with no verdict: one already answered is
        # over, and a press after it is a new attempt.
        going = _retry_going(session_id, now)
        if going is not None:
            return {"ok": True, "found": True, "entry": going,
                    "queued": False, "created": False,
                    "reason": (RETRY_WAITING
                               if going.get("state") == PENDING else "")}
        fresh = create(target, words, now, session_id=session_id,
                       backend=backend, model=model,
                       effort=effort, immediate=True, resay_of=mark,
                       permission_mode=permission_mode, auto_retry=auto,
                       # A re-ask after a failure never spawns beside the
                       # chat's idle host (`_fresh_host`, D1717): each
                       # auto-retry left one more process on the session.
                       fresh_host=bool(session_id))
        return _resay_sent(str(fresh["id"]), fresh, now, created=True)


def _resay_sent(entry_id: str, entry: dict, now: datetime, *,
                created: bool) -> dict:
    """`run_now` on a re-ask, and its answer in `resay`'s shape: a note only
    while it still waits (held behind a turn, a closing process, the project
    queue). Nothing went — cancelled before the claim, an agent that would not
    start — is a refusal (`ok` false). `created`: this call made the message
    (not a join) — the endpoint spends the draft only then (D1717)."""
    outcome = run_now(entry_id, now)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == entry_id), None)
    stored = stored or entry
    state = stored.get("state")
    if state in (CANCELLED, ERROR, MISSED):
        # NOTHING WENT (CodeRabbit #3065): archived before the claim, or the
        # agent would not start. Never "sent": the press shows why and keeps
        # the draft; the job counts it as not retried.
        return {"ok": False, "found": True, "entry": stored, "queued": False,
                "reason": _run_now_refusal(stored), "created": created}
    still = state == PENDING
    reason = str(outcome.get("reason") or "") if still else ""
    if reason == "queued":
        # The project queue holds it: a sentence, never a "" that reads as
        # sent (CodeRabbit #3065).
        reason = RESAY_QUEUED
    return {"ok": True, "found": True, "entry": stored,
            "queued": bool(outcome.get("queued")) and still,
            "reason": reason, "created": created}


#: `resay`'s note when the project queue holds the re-ask.
RESAY_QUEUED = ("queued — another task is working in this folder; the retry "
                "goes when it finishes")


def _send_going(session_id: str, now: datetime, entries: list[dict]) -> bool:
    """Is a send on this session still GOING (D1716): claimed and not yet
    spawned, fired within `RETRY_JOIN_S`, or with a live run or a live
    transcript behind it? A `sent` entry with no verdict and none of those is
    a run that died before its watcher stamped it — nothing is in flight."""
    for entry in entries:
        state = entry.get("state")
        if state != SENDING and not (state == SENT and not entry.get("turn")):
            continue
        if session_id not in (str(entry.get("session_id") or ""),
                              str(entry.get("claude_session_id") or "")):
            continue
        if state == SENDING:
            return True
        try:
            fired = parse_due(str(entry.get("fired") or "")).timestamp()
        except ValueError:
            return True
        if now.timestamp() - fired <= RETRY_JOIN_S:
            return True
        if _run_live(session_id, str(entry.get("target") or "")):
            return True
    return _session_live(session_id, now)


# One Retry now at a time per session (D1707): "is one in flight?" → create →
# send is one step, so two presses in the same instant (the card and the banner)
# make one retry and the second joins it. Per session, never module-wide: the
# send can take seconds to spawn.
_retry_locks: dict[str, threading.Lock] = {}
_retry_locks_guard = threading.Lock()


@contextlib.contextmanager
def _retry_lock(session_id: str):
    with _retry_locks_guard:
        lock = _retry_locks.setdefault(session_id, threading.Lock())
    with lock:
        yield


def retry_after_limit(session_id: str, target: str = "", backend: str = "",
                      now: datetime | None = None, *,
                      model: str | None = None, effort: str | None = None,
                      message: str = "", permission_mode: str = "",
                      auto: bool = False) -> dict:
    """RETRY NOW on a conversation the plan's usage limit stopped:
    `{"ok", "found", "entry", "reason", "comeback", "queued"}`.

    The reader switched accounts (or the window reopened early) and does not
    want to wait for the booked comeback. So a message goes NOW, as a NEW
    one-off on the same session — `resend`'s shape, sent through `run_now`
    and its claim like every other send.

    WHAT IT SAYS AND HOW IT RUNS (D1707). `message` is the caller's reading of
    the transcript: the reader's own words when the limit stopped their prompt
    before Claude said anything — "continue the task" into a chat that never
    started is answered "nothing in progress" — else the booked comeback's
    prompt, else `COMEBACK_PROMPT`. `model` / `effort` are the chat's (the
    caller's precedence: the press, then the task row), else — when None, not
    when "" — the comeback's: an entry with none spawns `claude --resume` on
    the CLI's default model, which is not the model the chat was on. A "" the
    caller passes is kept: "Switch to <Model>" drops an effort the new model
    does not take. And the entry is `fresh_host`: it
    is never delivered into a live idle host, which still holds the login it
    started with (`_fresh_host`).

    THE BOOKED COMEBACK IS LEFT WHERE IT IS, and that is what keeps this safe in
    both outcomes. Still limited: the retry dies on the limit too and the
    comeback is still due at the reset — the chat's own re-booking, if it
    makes one, supersedes it (`supersede_comebacks`), so there is never more
    than one. Not limited: the retry is answered, and any assistant output
    after the last limit row retires the comeback (`_comeback_stale`, at claim
    time and in the tasks listing's sweep the moment the reply is seen). The
    retry entry itself (`retry_of`) is never retired as stale.

    A SECOND PRESS IS NEVER AN ERROR: one still waiting is run again, one
    still in flight is the answer (`retry_in_flight`) — and the check, the
    create and the send hold one per-session lock (`_retry_lock`), so a press
    in the same instant as another joins it rather than racing it.

    With no comeback booked (cancelled, or the chat never got to post it) the
    caller names the `target` and `backend` the conversation runs in.

    `permission_mode` / `auto`: the background job's retry (D1717) — never
    above the mode it names (the chat's own) — and its mark. A press names
    neither."""
    now = now or _now()
    with _retry_lock(session_id or ""):
        return _retry_after_limit(session_id, target, backend, now,
                                  model=model, effort=effort, message=message,
                                  permission_mode=permission_mode, auto=auto)


def _retry_after_limit(session_id: str, target: str, backend: str,
                       now: datetime, *, model: str | None,
                       effort: str | None, message: str,
                       permission_mode: str = "", auto: bool = False) -> dict:
    """`retry_after_limit` under its session's lock."""
    with _lock:
        entries = _read()
    booked = pending_comebacks(session_id, entries)
    lead = booked[0] if booked else None
    comeback = str((lead or {}).get("id") or "")
    # What the press itself named, "" included (D1707).
    pressed = {k: str(v) for k, v in (("model", model), ("effort", effort))
               if v is not None}
    model = str((lead or {}).get("model") or "") if model is None else str(model)
    effort = str((lead or {}).get("effort") or "") if effort is None else str(effort)
    # A SECOND PRESS IS NOT A SECOND RETRY. One already in flight on this
    # session is the answer; one still waiting (the conversation was closing
    # its turn) is run again rather than joined by another.
    # …BUT A SEND THE LIMIT ALREADY ENDED IS NOT IN FLIGHT (QA 2026-12-07): a
    # scheduler-run comeback that hit the limit again stays `sent` with no
    # verdict until its watcher catches up, and `_busy_sessions` counts it —
    # so Retry now answered "already retrying" and sent nothing. The
    # transcript ending on the limit row (`_limit_echo`) says that run is over.
    # …AND A SEND WHOSE RUN DIED UNSTAMPED IS NOT IN FLIGHT EITHER (D1716):
    # "already retrying" with nothing going sent nothing. Only a retry still
    # joinable, or a send still going (`_send_going`), is the answer.
    if session_id and session_id in _busy_sessions(entries) \
            and not _limit_echo(session_id, entries):
        going = retry_in_flight(session_id, now, entries, resay=True)
        if going is not None or _send_going(session_id, now, entries):
            return {"ok": True, "found": True, "entry": going,
                    "comeback": comeback, "queued": False,
                    "reason": "already retrying — the continue is running now"}
    joined = retry_in_flight(session_id, now, entries)
    if joined is not None and joined.get("state") == PENDING:
        waiting_id = str(joined.get("id") or "")
        if pressed:
            # The press says which model the chat is on NOW (D1707) — only
            # while nothing has claimed it yet.
            _set_if_pending(waiting_id, **pressed)
        outcome = run_now(waiting_id, now, after_limit=True)
        with _lock:
            stored = next((e for e in _read()
                           if e.get("id") == waiting_id), joined)
        still = stored.get("state") == PENDING
        return {"ok": True, "found": True, "entry": stored,
                "comeback": comeback,
                "queued": bool(outcome.get("queued")) and still,
                "reason": str(outcome.get("reason") or "") if still else ""}
    if joined is not None:
        # Gone out a moment ago and not stopped by the limit again: that run is
        # this press's answer (D1707), never a 409 and never a second send.
        # One already ANSWERED (`turn` set) leaves the press nothing to wait
        # for: no entry, so the page does not hold the button for a turn that
        # has been and gone.
        return {"ok": True, "found": True,
                "entry": None if joined.get("turn") else joined,
                "comeback": comeback, "queued": False, "reason": ""}
    # A re-ask of another road waiting or going (`resay`, `resend`): the
    # answer too — one message per conversation (D1717).
    going = _retry_going(session_id, now, entries)
    if going is not None:
        return {"ok": True, "found": True, "entry": going,
                "comeback": comeback, "queued": False,
                "reason": (RETRY_WAITING if going.get("state") == PENDING
                           else "")}
    asked_mode = permission_mode
    permission_mode = ""
    fallback = COMEBACK_PROMPT
    if lead is not None:
        target = str(lead.get("target") or "") or target
        fallback = str(lead.get("message") or "") or COMEBACK_PROMPT
        permission_mode = str(lead.get("permission_mode") or "")
        backend = _entry_backend(lead)
    if asked_mode:
        # The job's retry: never above the chat's own mode (D1717).
        permission_mode = least_permissive(
            permission_mode or _SCHEDULED_PERMISSION_MODE, asked_mode)
    message = str(message or "").strip() or fallback
    if not session_id or not target:
        return {"ok": False, "found": False, "entry": None, "comeback": "",
                "queued": False,
                "reason": "nothing to retry — this conversation is not paused "
                          "on the usage limit"}
    # `origin="chat"`: the reader pressed for this from their own chat, so it
    # is not a calendar message — no composer lock, no "your scheduled
    # message is running" note over a turn they just asked for.
    fresh = create(target, message, now, session_id=session_id,
                   permission_mode=permission_mode, session_learned=True,
                   origin="chat", backend=backend, model=model, effort=effort,
                   # `fresh_host` (D1707): a new process, never the live
                   # host's inbox.
                   retry_of=str((lead or {}).get("id") or ""), fresh_host=True,
                   auto_retry=auto)
    outcome = run_now(fresh["id"], now, after_limit=True)
    with _lock:
        stored = next((e for e in _read()
                       if str(e.get("id") or "") == fresh["id"]), None)
    entry = stored or fresh
    still = entry.get("state") == PENDING
    return {"ok": True, "found": True, "entry": entry,
            "comeback": comeback,
            "queued": bool(outcome.get("queued")) and still,
            "reason": str(outcome.get("reason") or "") if still else ""}


def _loop() -> None:
    """Daemon-thread body: tick() on a timer — or as soon as something rings —
    forever. `tick` already keeps a per-entry failure on its entry, but wrap
    here too so nothing, not even an unreadable store, can kill the loop and
    take the schedule with it.

    `_wake.wait(POLL_INTERVAL_S)` in place of `time.sleep`: the timer is
    unchanged (an entry that comes due on its own is found by the next pass, as
    it always was) and the wait is what lets work stored ALREADY DUE go
    immediately — see `_wake`. Cleared after the wait and before the tick, so a
    ring that arrives while a tick is running wakes the pass after it."""
    while True:
        try:
            tick()
        except Exception:
            logger.exception("scheduled-message tick failed")
        _wake.wait(POLL_INTERVAL_S)
        _wake.clear()


def start() -> None:
    """Start the background loop. Idempotent (via `_starter`, a
    `StartOnceThread`) — safe to call once at server startup; a redundant
    call while the thread is alive is a no-op.

    The FIRST tick is what catches up anything that came due while the app was
    closed, so this deliberately does not sleep before its first pass."""
    _starter.ensure(
        lambda: threading.Thread(target=_loop, daemon=True, name="fused-schedule"))
