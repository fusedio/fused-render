"""Blocked tasks retry themselves (D1717) — a background loop in the process
that runs the scheduler.

THE TRIGGER IS A PROBE, NOT THE USAGE API. The usage endpoint cannot say when
to retry: measured on a real login (2026-12-18) it answers 429 with
`Retry-After: 3600` after about five reads, a 403 stops the reader until the
token changes (`claude_usage._no_plan`), and a removed or restored seat does
not show in it at all.

EVERY BLOCKED TASK GETS AT LEAST ONE AUTOMATIC RETRY, by the kind of its
failure (`tasks.failure_kind`, off the failed turn's own API-error row or the
scheduler entry's error):
  * ACCOUNT / SERVICE (the limit, a login, no seat, an overload, the network):
    the probe cycle below, no cap;
  * TASK (a run that died, a request the API rejected, anything unrecognised):
    ONE retry per blocked streak (`tasks.once_spent`, kept on disk) — with an
    account failure of the same agent beside it, in that agent's release;
    alone, at once, no probe;
  * LOCAL (the CLI missing; an agent switched off is not listed at all):
    waits until it is seen fixed, then its one retry.

THE PROBE, per agent: the OLDEST eligible account-level task is retried, and
nothing else of that agent goes while it is out. Its verdict
(`_probe_verdict`, off its own send): served — the turn ended without an
API-error row, or it is running and Claude has replied or called a tool — the
account WORKS: every other eligible task of that agent is retried (paced),
then the job idles until the next cycle. Ended on an API-error row — it does
NOT work: nothing else goes, and the next cycle probes the same oldest task
again. No verdict after `ABANDON_CYCLES` cycles: dropped, another goes.

WHEN THE PROBE GOES: every `cycle_s()` (two minutes, monotonic, counted from
the last verdict), limit-blocked tasks included (a seat moved to another plan
lifts the limit under the same login; a probe into a shut window fails at once
and spends nothing); at once when a limit-blocked task's own reset (+
`schedule.COMEBACK_GRACE_S`) passes — a comeback already due is the
scheduler's (`tasks.auto_retry_road`)
— and at once when the signed-in account changes (local files, every
`ACCOUNT_EVERY_S`, kept on disk as a hash), ignoring reset times.

The usage API is DISPLAY ONLY: one non-forced read per agent every
`USAGE_EVERY_S` through the chip's held readers; a failed or throttled read
changes nothing here.

WHICH TASKS: `tasks.auto_retry_road` — a blocked row whose streak began at most
seven days ago (`tasks.blocked_since`, kept on disk here), by the road its own
Retry button takes (`tasks.limit_retry`, `schedule.resend`, `schedule.resay`
with `tasks.resay_words`), so a press and a pass join under the session's
retry lock. A session with a run or a send going is left alone.

PACE: at most `MAX_PER_PASS` attempts a tick, none while the session cap is
full (`session_cap.at_cap`: run-now does not ask it).

Imports the tasks router, so it sits beside the routers, not below them, and
is started through `queue_manager.on_duties` (the router registers it).
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from collections import Counter
from typing import Any, Callable, Optional

from fused_render import (_startonce, agent_usage, claude_usage, schedule,
                          session_cap, session_liveness, tasks_store,
                          tasks_watch)
from fused_render.shell import prefs as shell_prefs

logger = logging.getLogger(__name__)

#: The probe cycle; `FUSED_RENDER_AUTO_RETRY_SECONDS` overrides it (QA).
PROBE_EVERY_S = 120.0
_INTERVAL_ENV = "FUSED_RENDER_AUTO_RETRY_SECONDS"
#: The display-only usage read's cadence (the status bar's chip).
USAGE_EVERY_S = 600.0
#: How often the signed-in account is looked at (local files).
ACCOUNT_EVERY_S = 60.0
#: Most attempts one tick makes.
MAX_PER_PASS = 3
#: Cycles a probe may go without a verdict before another goes.
ABANDON_CYCLES = 3

WORKS = "works"
FAILS = "fails"
GONE = "gone"


def cycle_s() -> float:
    raw = os.environ.get(_INTERVAL_ENV, "").strip()
    try:
        value = float(raw) if raw else PROBE_EVERY_S
    except ValueError:
        value = PROBE_EVERY_S
    return value if value > 0 else PROBE_EVERY_S


def tick_s() -> float:
    return min(ACCOUNT_EVERY_S, cycle_s())


class _Probe:
    """One probe out: the task, its session, the send it made (entry id, ""
    when it joined a retry already going), and when it went."""

    def __init__(self, key: str, session: str, target: str, entry_id: str,
                 wall: float, mono: float) -> None:
        self.key = key
        self.session = session
        self.target = target
        self.entry_id = entry_id
        self.wall = wall
        self.mono = mono


class _State:
    def __init__(self) -> None:
        #: when the job last read usage for the chip (monotonic s; None = never)
        self.usage_at: Optional[float] = None
        #: backend -> (account fingerprint, epoch s it changed to it; 0 = as found)
        self.accounts: dict[str, tuple[str, float]] = {}
        #: the stored accounts have been read (first look after start)
        self.accounts_loaded = False
        #: `.claude.json`'s (path, mtime, size) -> account fingerprint
        self.claude_login: tuple[Any, str] = (None, "")
        #: backend -> the probe out
        self.probes: dict[str, _Probe] = {}
        #: backend -> when its next cycle probe may go (monotonic; absent = now)
        self.next_probe: dict[str, float] = {}
        #: backends whose account changed and whose probe has not gone yet
        self.account_probe: set[str] = set()
        #: backend -> task keys already retried in its release (present = released)
        self.release: dict[str, set[str]] = {}
        #: task key -> the reset time it was already probed at
        self.reset_tried: dict[str, float] = {}
        #: the earliest reset (+ grace) a listed limit task waits for (wall s)
        self.next_reset = float("inf")


_state = _State()
_pass_lock = threading.Lock()
_stop = threading.Event()
_starter = _startonce.StartOnceThread()


# --- the job's store ---------------------------------------------------------------

def _store_file() -> str:
    from fused_render.server.routers import tasks as tasks_router

    return tasks_router.AUTO_RETRY_FILE


def _store_part(name: str) -> dict:
    part = tasks_store.load_state(_store_file()).get(name)
    return part if isinstance(part, dict) else {}


def _store_put(name: str, value: dict, merge: bool = False) -> None:
    def mutate(data: dict):
        held = data.get(name) if isinstance(data.get(name), dict) else {}
        data[name] = {**held, **value} if merge else value
        return None, True

    try:
        tasks_store._update(_store_file(), mutate)
    except OSError:
        logger.warning("auto-retry: could not write its store", exc_info=True)


# --- who is signed in ---------------------------------------------------------

def _fingerprint(*parts: Any) -> str:
    """A hash of who is signed in — never the email itself on disk."""
    raw = "|".join(str(p or "") for p in parts)
    return hashlib.sha256(raw.encode()).hexdigest()[:16] if raw.strip("|") else ""


def _claude_login() -> str:
    """The account fingerprint off Claude Code's `.claude.json` — parsed again
    only when its mtime or size moved: it can be several MB and is looked at
    every tick."""
    path = claude_usage.account_path()
    try:
        st = os.stat(path)
    except OSError:
        _state.claude_login = (None, "")
        return ""
    sig = (path, st.st_mtime_ns, st.st_size)
    if _state.claude_login[0] == sig:
        return _state.claude_login[1]
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        data = None
    acct = claude_usage.account_from(data) or {}
    found = (_fingerprint(acct.get("email"), acct.get("org"), acct.get("name"))
             if acct else "")
    _state.claude_login = (sig, found)
    return found


def _account_of(backend: str) -> str:
    """A fingerprint of the account `backend` is signed in as, "" when it
    cannot be told. Local reads only."""
    if backend == "claude":
        return _claude_login()
    if backend == "codex":
        cred = agent_usage._codex_credential()
        return _fingerprint(cred[1]) if cred and cred[1] else ""
    return ""


def _check_accounts(backends: list[str], now: float) -> set[str]:
    """Record each agent's account; the agents whose account changed now —
    against the last one seen, kept on disk, so the first look after a start
    sees a switch made while the app was closed."""
    if not _state.accounts_loaded:
        _state.accounts_loaded = True
        for backend, fp in _store_part("accounts").items():
            if isinstance(fp, str) and fp:
                _state.accounts.setdefault(backend, (fp, 0.0))
    changed: set[str] = set()
    moved: dict[str, str] = {}
    for backend in backends:
        try:
            fp = _account_of(backend)
        except Exception:  # noqa: BLE001 — unreadable is no change
            logger.debug("auto-retry: account of %s unreadable", backend,
                         exc_info=True)
            continue
        if not fp:
            continue  # signed out: keep the last account, so A → out → A is no change
        held = _state.accounts.get(backend)
        if held is None:
            _state.accounts[backend] = (fp, 0.0)
            moved[backend] = fp
        elif held[0] != fp:
            _state.accounts[backend] = (fp, now)
            moved[backend] = fp
            changed.add(backend)
    if moved:
        _store_put("accounts", moved, merge=True)
    return changed


# --- usage, for the chip only -------------------------------------------------------

def _read_usage_for_display(backends: list[str], mono: float) -> None:
    """One non-forced read per agent every `USAGE_EVERY_S` through the held
    readers, so the status bar's chip stays fresh with no page open. No
    retry decision reads it; a failed or throttled read changes nothing."""
    if _state.usage_at is not None and mono - _state.usage_at < USAGE_EVERY_S:
        return
    _state.usage_at = mono
    for backend in backends:
        try:
            if backend == "claude":
                claude_usage.usage()
            elif backend in agent_usage._READERS:
                agent_usage._READERS[backend].read()
        except Exception:  # noqa: BLE001 — display only
            logger.debug("auto-retry: usage of %s unreadable", backend,
                         exc_info=True)


# --- the probe's verdict -------------------------------------------------------------

def _entry(entry_id: str) -> Optional[dict]:
    if not entry_id:
        return None
    with schedule._lock:
        return next((dict(e) for e in schedule._read()
                     if str(e.get("id") or "") == entry_id), None)


def _since(session: str, since: float) -> tuple[bool, str | None]:
    """`(served, error)` off the session's transcript tail, rows from `since`
    on: did Claude reply or call a tool (a main-thread assistant row that is
    not an API error), and the text of the newest assistant row when it IS an
    API-error row (None when it is not, or there is none)."""
    path = session_liveness.transcript_path(session) if session else ""
    lines = session_liveness._tail_lines(path) if path else None
    served, error = False, None
    for line in lines or ():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if (not isinstance(obj, dict) or obj.get("isSidechain")
                or obj.get("isMeta") or obj.get("type") != "assistant"):
            continue
        try:
            at = schedule.parse_due(str(obj.get("timestamp") or "")).timestamp()
        except ValueError:
            continue
        if at < since - 1.0:
            continue
        if obj.get("isApiErrorMessage") is True:
            message = obj.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            error = tasks_store.first_text(content) or "API error"
        else:
            served, error = True, None
    return served, error


def _probe_verdict(probe: _Probe) -> tuple[str, str]:
    """`(verdict, why)` of the probe's own send:

      * `WORKS` — its turn is over and did not end on an API-error row (an
        answer, or a failure about the task, not the account), or it is still
        running and Claude has already replied or called a tool;
      * `FAILS` — its turn is over and ended on an API-error row (the limit,
        no seat, a login, an overload); `why` is that row's words;
      * `GONE` — the send was cancelled or missed: no verdict will come;
      * "" — no verdict yet (still held, starting or running silently).

    Over: the entry's `turn` verdict (`ok`, `failed`, `unknown`) or `error`
    state; for a probe that joined a retry already going (no entry), nothing of
    the session going any more (`_going`)."""
    entry = _entry(probe.entry_id)
    session, since = probe.session, probe.wall
    if entry is not None:
        state = entry.get("state")
        turn = str(entry.get("turn") or "")
        if state in (schedule.CANCELLED, schedule.MISSED) or turn == "cancelled":
            return GONE, ""
        if state == schedule.PENDING:
            return "", ""  # held behind a turn, or a closing process
        session = str(entry.get("claude_session_id") or entry.get("session_id")
                      or session)
        try:
            since = schedule.parse_due(str(entry.get("fired") or "")).timestamp()
        except ValueError:
            pass
        over = state == schedule.ERROR or turn in ("ok", "failed", "unknown")
    else:
        over = not _going(session, probe.target)
    served, error = _since(session, since)
    if over:
        return (FAILS, error) if error is not None else (WORKS, "")
    if served:
        return WORKS, ""
    return "", ""


# --- one pass ----------------------------------------------------------------------

def run_pass(now: Optional[float] = None, mono: Optional[float] = None) -> dict:
    """One look: what it did — `probed` (task keys a probe went to),
    `verdicts` (backend → verdict), `retried` (released retries made) and a
    `skipped` reason → count map. `now` is the wall clock (compared with task
    and reset times), `mono` the monotonic one (the cycle). Never raises."""
    with _pass_lock:
        try:
            return _pass(time.time() if now is None else now,
                         time.monotonic() if mono is None else mono)
        except Exception:  # noqa: BLE001 — the loop must outlive any pass
            logger.exception("auto-retry pass failed")
            return {}


def _settle_probes(changed: set[str], mono: float) -> dict[str, str]:
    """Read each open probe's verdict and act on it."""
    verdicts: dict[str, str] = {}
    cycle = cycle_s()
    for backend, probe in list(_state.probes.items()):
        if backend in changed:
            # Its verdict would be the old account's.
            del _state.probes[backend]
            continue
        verdict, why = _probe_verdict(probe)
        if not verdict:
            if mono - probe.mono < ABANDON_CYCLES * cycle:
                continue
            verdict = GONE
            logger.info("auto-retry: %s probe on %s abandoned (no verdict)",
                        backend, probe.key)
        del _state.probes[backend]
        verdicts[backend] = verdict
        if verdict == WORKS:
            logger.info("auto-retry: %s account works (probe %s)", backend,
                        probe.key)
            _state.release[backend] = {probe.key}
        elif verdict == FAILS:
            logger.info("auto-retry: %s account does not work (probe %s): %s",
                        backend, probe.key, (why or "")[:120])
            _state.next_probe[backend] = mono + cycle
        else:
            _state.next_probe[backend] = mono  # probe again now
    for backend in changed:
        _state.account_probe.add(backend)
        _state.release.pop(backend, None)
        _state.next_probe[backend] = mono
    return verdicts


def _pass(now: float, mono: float) -> dict:
    if not shell_prefs.auto_retry_blocked_enabled():
        return {}
    from fused_render.agent_backends import registry

    backends = list(registry.enabled_ids())
    changed = _check_accounts(backends, now)
    _read_usage_for_display(backends, mono)
    verdicts = _settle_probes(changed, mono)
    due = (bool(_state.release) or bool(_state.account_probe)
           or now >= _state.next_reset
           or any(b not in _state.probes
                  and mono >= _state.next_probe.get(b, float("-inf"))
                  for b in backends))
    if not due:
        return {"verdicts": verdicts} if verdicts else {}
    report = _act(backends, now, mono)
    if verdicts:
        report["verdicts"] = verdicts
    return report


def _rows() -> list[dict]:
    from fused_render.server.routers import tasks as tasks_router

    return tasks_router._task_rows()


def _note_streaks(rows: list[dict], ctx: Any) -> None:
    """Keep when each blocked task's streak began (`tasks.blocked_since`), on
    disk: a blocked row's (a limit past its reset still unanswered too), and a
    running or queued row's already held (a retry going is the same streak);
    any other row's is dropped."""
    from fused_render.server.routers import tasks as tasks_router

    since: dict[str, float] = {}
    for row in rows:
        key = str(row.get("key") or "")
        status = row.get("status")
        if not key:
            continue
        if status == "blocked" or tasks_router.limit_resets_at(row):
            since[key] = tasks_router.blocked_since(row, ctx)
        elif status in ("in_progress", "queued") and key in ctx.since:
            since[key] = ctx.since[key]
    if since != ctx.since:
        ctx.since = since
        _store_put("since", since)


class _Candidate:
    def __init__(self, row: dict, road: str, ref: str, kind: str,
                 since: float, resets: float) -> None:
        self.row = row
        self.road = road
        self.ref = ref
        self.kind = kind
        self.since = since
        self.key = str(row.get("key") or "")
        #: when its limit's window reopens, plus the comeback's grace (0: none)
        self.due = resets + schedule.COMEBACK_GRACE_S if resets else 0.0


class _Tick:
    """One tick's shared pace and counts."""

    def __init__(self, tasks: Callable[[], dict], mono: float) -> None:
        self.tasks = tasks
        self.mono = mono
        self.budget = MAX_PER_PASS
        self.skipped: Counter = Counter()
        self.probed: list[str] = []
        self.retried = 0
        self.spent: dict[str, float] = {}

    def paced(self) -> bool:
        return self.budget <= 0 or session_cap.at_cap()

    def attempt(self, cand: _Candidate) -> tuple[str, str]:
        """Retry one candidate: `(outcome, entry id)`; "busy" spends nothing."""
        outcome, entry_id = _retry_one(cand.row, cand.road, cand.ref,
                                       self.tasks)
        if outcome == "busy":
            # A run or a send is going (a listing a moment behind): no
            # attempt made — looked at again next tick.
            self.skipped["busy"] += 1
            return outcome, entry_id
        self.budget -= 1
        if cand.kind != _tasks().FAIL_ACCOUNT:
            # Its ONE automatic retry, on this streak (kept on disk).
            self.spent[cand.key] = cand.since
        if outcome != "retried":
            self.skipped[outcome] += 1
        return outcome, entry_id


def _tasks():
    from fused_render.server.routers import tasks as tasks_router

    return tasks_router


def _act(backends: list[str], now: float, mono: float) -> dict:
    tasks_router = _tasks()
    rows = _rows()
    ctx = tasks_router.retry_context()
    _note_streaks(rows, ctx)
    by_backend: dict[str, list[_Candidate]] = {}
    next_reset = float("inf")
    for row in rows:
        road, ref = tasks_router.auto_retry_road(row, now, ctx)
        if not road:
            continue
        cand = _Candidate(row, road, ref, tasks_router.failure_kind(row, ctx),
                          tasks_router.blocked_since(row, ctx),
                          tasks_router.limit_resets_at(row))
        by_backend.setdefault(str(row.get("backend") or "claude"), []).append(cand)
        if cand.due and _state.reset_tried.get(cand.key) != cand.due:
            next_reset = min(next_reset, cand.due)
    _state.next_reset = next_reset
    collected: dict[str, Any] = {}

    def tasks() -> dict:
        # One transcript walk per pass for every limit retry in it, not one
        # per retry (`limit_retry`'s own `_collect`).
        if "tasks" not in collected:
            collected["tasks"] = tasks_router._collect()
        return collected["tasks"]

    tick = _Tick(tasks, mono)
    considered = sum(len(c) for c in by_backend.values())
    cycle = cycle_s()
    for backend in backends:
        # Oldest blocked streak first: the probe is the OLDEST account task.
        cands = sorted(by_backend.get(backend, []), key=lambda c: c.since)
        account = [c for c in cands if c.kind == tasks_router.FAIL_ACCOUNT]
        if backend in _state.release:
            _release(backend, cands, tick, cycle)
        elif not account:
            # Only task-level failures: each its one retry, no probe; then
            # nothing to look at before the next cycle.
            if not _each_once(cands, tick):
                _state.next_probe[backend] = mono + cycle
        elif backend in _state.probes:
            tick.skipped["probe_out"] += len(cands)
        else:
            _maybe_probe(backend, account, tick, now, cycle)
    if tick.spent:
        _store_put("once", tick.spent, merge=True)
    report: dict[str, Any] = {"considered": considered, "probed": tick.probed,
                              "retried": tick.retried,
                              "skipped": dict(tick.skipped)}
    if tick.probed or tick.retried or tick.skipped:
        logger.info("auto-retry: considered %d, probed %s, retried %d, "
                    "skipped %s", considered, tick.probed or "none",
                    tick.retried, dict(tick.skipped) or "none")
    return report


def _maybe_probe(backend: str, account: list[_Candidate], tick: _Tick,
                 now: float, cycle: float) -> None:
    """Send the probe when it is due: an account change, a limit's reset
    passed, or the cycle — over every account-level task, limits included."""
    mono = tick.mono
    changed = backend in _state.account_probe
    reset_due = [c for c in account if c.due and now >= c.due
                 and _state.reset_tried.get(c.key) != c.due]
    if not (changed or reset_due
            or mono >= _state.next_probe.get(backend, float("-inf"))):
        return
    # A LIMIT TASK IS PROBED LIKE ANY OTHER (owner, 2026-12-18): a seat moved
    # to another plan lifts the limit under the same login, and a probe into
    # a window still shut fails at once and spends nothing.
    pool = account
    if not pool:
        _state.account_probe.discard(backend)
        _state.next_probe[backend] = mono + cycle
        return
    refused = False
    for cand in pool:
        if tick.paced():
            tick.skipped["paced"] += 1
            return
        outcome, entry_id = tick.attempt(cand)
        if outcome == "busy":
            continue
        if outcome != "retried":
            refused = True
            continue
        for due in reset_due:
            _state.reset_tried[due.key] = due.due
        _state.probes[backend] = _Probe(
            cand.key, str(cand.row.get("session_id") or ""),
            str(cand.row.get("target") or cand.row.get("project") or ""),
            entry_id, now, mono)
        _state.account_probe.discard(backend)
        tick.probed.append(cand.key)
        logger.info("auto-retry: %s probe sent to %s", backend, cand.key)
        return
    if refused:
        # Every candidate refused: the next cycle tries again.
        _state.account_probe.discard(backend)
        _state.next_probe[backend] = mono + cycle


def _each_once(cands: list[_Candidate], tick: _Tick) -> bool:
    """Task-level failures with nothing account-level beside them: each gets
    its one retry, paced. True when some are left for the next tick."""
    left = False
    for i, cand in enumerate(cands):
        if tick.paced():
            tick.skipped["paced"] += len(cands) - i
            return True
        outcome = tick.attempt(cand)[0]
        if outcome == "retried":
            tick.retried += 1
        left = left or outcome == "busy"
    return left


def _release(backend: str, cands: list[_Candidate], tick: _Tick,
             cycle: float) -> None:
    """The account works: every eligible task of `backend` once — account
    tasks, and task-level ones within their one retry — paced; when none is
    left, the release ends and the next cycle waits."""
    done = _state.release[backend]
    todo = [c for c in cands if c.key not in done]
    busy = False
    for i, cand in enumerate(todo):
        if tick.paced():
            tick.skipped["paced"] += len(todo) - i
            return
        outcome, _entry_id = tick.attempt(cand)
        if outcome == "busy":
            busy = True
            continue
        done.add(cand.key)
        if outcome == "retried":
            tick.retried += 1
    if not busy:
        logger.info("auto-retry: %s release done", backend)
        del _state.release[backend]
        _state.next_probe[backend] = tick.mono + cycle


def _going(session: str, target: str) -> bool:
    """Is anything of this conversation going — a run, a retry or a send in
    flight, a live turn that is not the echo of the failure itself?"""
    now_dt = schedule._now()
    with schedule._lock:
        entries = schedule._read()
    if schedule.retry_in_flight(session, now_dt, entries, resay=True) is not None:
        return True
    if session in schedule.busy_sessions(entries) \
            and schedule._send_going(session, now_dt, entries) \
            and not schedule._over_echo(session, target, entries):
        return True
    if schedule._run_live(session, target):
        return True
    return (schedule._session_live(session, now_dt)
            and not schedule._over_echo(session, target, entries))


def _retry_one(row: dict, road: str, ref: str,
               tasks: Callable[[], dict]) -> tuple[str, str]:
    """Retry one task by its road: `(outcome, entry id)` — "retried" (sent,
    or joined one going; the id of that send, "" when unknown), "busy",
    "archived", or why it did not go."""
    from fused_render.server.routers import tasks as tasks_router

    key = str(row.get("key") or "")
    session = str(row.get("session_id") or "")
    target = str(row.get("target") or row.get("project") or "")
    try:
        if session and _going(session, target):
            return "busy", ""
        if tasks_router._filed_on_disk(key):
            # Archived since the listing this pass read (CodeRabbit #3065).
            return "archived", ""
        res: Any
        if road == "limit":
            res = tasks_router.limit_retry(key, {"key": key}, tasks())
            res = res if isinstance(res, dict) else {}
        elif road == "resend":
            res = schedule.resend(ref, auto=True)
        elif road == "resay":
            # The prompt's full words, or the resume prompt, off the
            # transcript (D1707's rule); unreadable: nothing is said.
            words = tasks_router.resay_words(
                session_liveness.transcript_path(session), ref)
            if not words:
                return "unreadable", ""
            res = schedule.resay(
                session, target, words,
                backend=str(row.get("backend") or ""),
                model=str(row.get("model") or ""),
                effort=str(row.get("effort") or ""))
        else:
            return "no_road", ""
    except Exception:  # noqa: BLE001 — one task never stops the pass
        logger.exception("auto-retry of %s failed", key)
        return "error", ""
    if res.get("ok"):
        tasks_watch.notify({key})
        entry = res.get("entry")
        return "retried", (str(entry.get("id") or "")
                           if isinstance(entry, dict) else "")
    return "refused", ""


# --- the loop ----------------------------------------------------------------------

def _loop() -> None:
    while not _stop.wait(tick_s()):
        run_pass()


def start() -> None:
    """Start the loop (idempotent). The first look is one tick after start."""
    _launch()


def _launch() -> None:
    _stop.clear()
    _starter.ensure(lambda: threading.Thread(
        target=_loop, daemon=True, name="fused-auto-retry"))


def stop(timeout: float = 5.0) -> None:
    """Stop the loop and wait for it (tests; a clean shutdown)."""
    _stop.set()
    thread = _starter._thread
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout)


def reset_for_tests() -> None:
    global _state
    _state = _State()
