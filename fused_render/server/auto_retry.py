"""Blocked tasks retry themselves when usage is back or the account changes
(D1717) — a background loop in the process that runs the scheduler.

WHAT IT READS, AND HOW OFTEN. The plan's usage every `usage_every_s()` (ten
minutes, on the monotonic clock), through the same held readers the status
bar's chip asks (`claude_usage.usage`, `agent_usage._READERS`): never forced,
never around their five-minute hold or their backoff, so the job adds at most
one read per ten minutes to what the pages already ask. Who is signed in every
tick (about a minute): local files only (`.claude.json`, parsed again only when
its size or mtime moved; Codex's `auth.json`), no request. The last account
seen per agent is kept on disk (`tasks.AUTO_RETRY_FILE`), so a switch made
while the app was closed is seen on the first look after start.

WHEN IT RETRIES, per agent:
  * the last usage read has ROOM (it answered, nothing exhausted for the
    task's model family) and that read is newer than the task's latest
    failure — so a task that fails again waits for the next read;
  * or the signed-in account CHANGED since the task was blocked — once per task
    per change, whatever the last read said: it was the old account's;
  * an agent whose usage cannot be read for a signed-in login (Gemini, Cursor,
    OpenCode; Claude on an API key or with no plan; a Codex or Copilot login
    the endpoint refuses) is treated as room at each usage read.
A read that failed (really signed out, 429, network) is no evidence: nothing
goes on it. Exhausted and the account unchanged: nothing goes. No cap on
attempts.

WHICH TASKS: `tasks.auto_retry_road` — a blocked row whose blocked streak began
at most seven days ago (`tasks.blocked_since`, kept on disk here), by the road
its own Retry button takes. HOW: those same roads (`tasks.limit_retry`,
`schedule.resend`, `schedule.resay` with `tasks.resay_words`), so a press and a
pass join each other under the session's retry lock. A session with a run or a
send going is left alone.

PACE: at most `MAX_PER_PASS` attempts a pass (sent, joined, refused or
failed alike), least-recently-tried first, none while the session cap is full
(`session_cap.at_cap`: run-now does not ask it); the rest wait for the next
tick. The project queue holds a retry into a busy folder as it holds any
run-now.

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

#: The usage read's cadence; overridable for QA.
USAGE_EVERY_S = 600.0
_INTERVAL_ENV = "FUSED_RENDER_AUTO_RETRY_SECONDS"
#: How often the signed-in account is looked at (local files).
ACCOUNT_EVERY_S = 60.0
#: Most attempts one pass makes.
MAX_PER_PASS = 3

ROOM = "room"
EXHAUSTED = "exhausted"
UNKNOWN = "unknown"
UNREADABLE = "unreadable"

#: A Claude Code login that has no plan to read: an API key or a cloud
#: provider in the environment the CLI is spawned with.
_API_LOGIN_ENV = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
                  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX")
#: The model family words a per-model window and a task's model are matched on.
_FAMILIES = ("opus", "sonnet", "haiku", "fable")


def usage_every_s() -> float:
    raw = os.environ.get(_INTERVAL_ENV, "").strip()
    try:
        value = float(raw) if raw else USAGE_EVERY_S
    except ValueError:
        value = USAGE_EVERY_S
    return value if value > 0 else USAGE_EVERY_S


def tick_s() -> float:
    return min(ACCOUNT_EVERY_S, usage_every_s())


class _State:
    def __init__(self) -> None:
        #: when the job last read usage (monotonic s; None = never)
        self.usage_at: Optional[float] = None
        #: backend -> (verdict, evidence epoch s, limits)
        self.room: dict[str, tuple[str, float, list]] = {}
        #: backend -> (account fingerprint, epoch s it changed to it; 0 = as found)
        self.accounts: dict[str, tuple[str, float]] = {}
        #: the stored accounts have been read (first look after start)
        self.accounts_loaded = False
        #: task key -> the room reading (its time) it was last tried on
        self.tried_room: dict[str, float] = {}
        #: task key -> the account it was last tried under after a change
        self.tried_acct: dict[str, str] = {}
        #: task key -> when the job last tried it (monotonic s)
        self.last_tried: dict[str, float] = {}
        #: `.claude.json`'s (path, mtime, size) -> (fingerprint, API-key login)
        self.claude_login: tuple[Any, tuple[str, bool]] = (None, ("", False))
        #: a pass left eligible work for the next tick
        self.backlog = False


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


def _claude_login() -> tuple[str, bool]:
    """(account fingerprint, an API key is stored) off Claude Code's
    `.claude.json` — parsed again only when its mtime or size moved: it can be
    several MB and is looked at every tick."""
    path = claude_usage.account_path()
    try:
        st = os.stat(path)
    except OSError:
        _state.claude_login = (None, ("", False))
        return "", False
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
             if acct else "",
             isinstance(data, dict) and bool(data.get("primaryApiKey")))
    _state.claude_login = (sig, found)
    return found


def _claude_without_plan() -> bool:
    """Is Claude Code signed in with nothing the usage endpoint reads — an API
    key, a cloud provider, or a sign-in it refused (403, `_no_plan`)?"""
    return (any(os.environ.get(k) for k in _API_LOGIN_ENV)
            or claude_usage.no_plan_token() or _claude_login()[1])


def _account_of(backend: str) -> str:
    """A fingerprint of the account `backend` is signed in as, "" when it
    cannot be told. Local reads only."""
    if backend == "claude":
        return _claude_login()[0]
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


# --- is there usage ---------------------------------------------------------------

def _read_usage(backend: str, now: float) -> tuple[str, float, list]:
    """`(verdict, evidence time, limits)` off the held reader — never forced.
    Signed in with usage this login cannot read: UNREADABLE (room at each
    read); really signed out or a failed read: UNKNOWN (no evidence)."""
    r: Optional[dict]
    if backend == "claude":
        r = claude_usage.usage()
        if r.get("state") == "signed_out":
            return (UNREADABLE if _claude_without_plan() else UNKNOWN), now, []
    elif backend in agent_usage._READERS:
        reader = agent_usage._READERS[backend]
        r = reader.read()
        if r is None:
            # None is "no sign-in" or "a sign-in the endpoint refused".
            return (UNREADABLE if reader.cred[1] else UNKNOWN), now, []
    else:
        return UNREADABLE, now, []
    if r.get("state") != "ok" or r.get("stale"):
        return UNKNOWN, now, []
    limits = list(r.get("limits") or [])
    at = float(r.get("fetched_at") or now)
    full = any(_full(lim, "", now) for lim in limits
               if not str(lim.get("key") or "").startswith("weekly_scoped:"))
    return (EXHAUSTED if full else ROOM), at, limits


def _family(model: Any) -> str:
    text = str(model or "").lower()
    return next((f for f in _FAMILIES if f in text), "")


def _full(limit: dict, family: str, now: float) -> bool:
    """Is this window used up for a task on model `family`? A per-model window
    counts only for a task of that family; one whose family is not known is
    held back by the all-model windows alone."""
    try:
        if float(limit.get("percent") or 0.0) < 100.0:
            return False
    except (TypeError, ValueError):
        return False
    resets = limit.get("resets_at")
    if isinstance(resets, (int, float)) and 0 < resets <= now:
        return False
    key = str(limit.get("key") or "")
    if key.startswith("weekly_scoped:"):
        return bool(family) and _family(key.split(":", 1)[1]) == family
    return True


def _room_for(backend: str, family: str, now: float) -> float:
    """The time of the usage reading that says this task may go, or 0.0."""
    verdict, at, limits = _state.room.get(backend, (UNKNOWN, 0.0, []))
    if verdict == UNREADABLE:
        return at
    if verdict != ROOM or any(_full(lim, family, now) for lim in limits):
        return 0.0
    return at


def _claude_default_model() -> str:
    """The model a Claude run naming none gets: the global preference
    (`~/.claude/settings.json`, as a new chat reads it), "" when unset."""
    try:
        from fused_render.claude_agent import agent as claude_agent

        return str(claude_agent._global_defaults()[0] or "")
    except Exception:  # noqa: BLE001 — unknown: the all-model windows decide
        return ""


# --- one pass ----------------------------------------------------------------------

def run_pass(now: Optional[float] = None, mono: Optional[float] = None) -> dict:
    """One look: the counts of what it did (`considered`, `retried`, and a
    `skipped` reason → count map). `now` is the wall clock (compared with
    task and usage times), `mono` the monotonic one (the cadence). Never
    raises."""
    with _pass_lock:
        try:
            return _pass(time.time() if now is None else now,
                         time.monotonic() if mono is None else mono)
        except Exception:  # noqa: BLE001 — the loop must outlive any pass
            logger.exception("auto-retry pass failed")
            return {}


def _pass(now: float, mono: float) -> dict:
    if not shell_prefs.auto_retry_blocked_enabled():
        return {}
    from fused_render.agent_backends import registry

    backends = list(registry.enabled_ids())
    changed = _check_accounts(backends, now)
    usage_pass = (_state.usage_at is None
                  or mono - _state.usage_at >= usage_every_s())
    if usage_pass:
        _state.usage_at = mono
        for backend in backends:
            try:
                _state.room[backend] = _read_usage(backend, now)
            except Exception:  # noqa: BLE001 — one agent never sinks the rest
                logger.debug("auto-retry: usage of %s unreadable", backend,
                             exc_info=True)
                _state.room[backend] = (UNKNOWN, now, [])
    if not (usage_pass or changed or _state.backlog):
        return {}
    _state.backlog = False
    return _retry_eligible(now, mono)


def _rows() -> list[dict]:
    from fused_render.server.routers import tasks as tasks_router

    return tasks_router._task_rows()


def _note_streaks(rows: list[dict], ctx: Any) -> None:
    """Keep when each blocked task's streak began (`tasks.blocked_since`), on
    disk: a blocked row's, and a running or queued row's already held (a
    retry going is the same streak); any other row's is dropped."""
    from fused_render.server.routers import tasks as tasks_router

    since: dict[str, float] = {}
    for row in rows:
        key = str(row.get("key") or "")
        status = row.get("status")
        if not key:
            continue
        if status == "blocked":
            since[key] = tasks_router.blocked_since(row, ctx)
        elif status in ("in_progress", "queued") and key in ctx.since:
            since[key] = ctx.since[key]
    if since != ctx.since:
        ctx.since = since
        _store_put("since", since)


def _retry_eligible(now: float, mono: float) -> dict:
    from fused_render.server.routers import tasks as tasks_router

    rows = _rows()
    ctx = tasks_router.retry_context()
    _note_streaks(rows, ctx)
    skipped: Counter = Counter()
    picks = []
    considered = 0
    default_model: Optional[str] = None
    for row in rows:
        road, ref = tasks_router.auto_retry_road(row, now, ctx)
        if not road:
            continue
        considered += 1
        key = str(row.get("key") or "")
        backend = str(row.get("backend") or "claude")
        # The LATEST failure — a reading must be newer than it to count.
        blocked_at = float(row.get("last_active") or 0.0)
        model = str(row.get("model") or "")
        if not model and backend == "claude":
            if default_model is None:
                default_model = _claude_default_model()
            model = default_model
        family = _family(model)
        fp, changed_at = _state.accounts.get(backend, ("", 0.0))
        if fp and changed_at > blocked_at and _state.tried_acct.get(key) != fp:
            why = "account"
        else:
            at = _room_for(backend, family, now)
            if not at:
                skipped["no_usage"] += 1
                continue
            if at <= blocked_at or _state.tried_room.get(key) == at:
                skipped["waiting_for_newer_read"] += 1
                continue
            why = "room"
        picks.append((blocked_at, row, road, ref, why, family))
    # Least recently tried first, then the newest block: a task that keeps
    # failing never starves the rest.
    picks.sort(key=lambda p: (_state.last_tried.get(str(p[1].get("key") or ""),
                                                    float("-inf")), -p[0]))
    collected: dict[str, Any] = {}

    def tasks() -> dict:
        # One transcript walk per pass for every limit retry in it, not one
        # per retry (`limit_retry`'s own `_collect`).
        if "tasks" not in collected:
            collected["tasks"] = tasks_router._collect()
        return collected["tasks"]

    retried = attempts = 0
    for i, (_at, row, road, ref, why, family) in enumerate(picks):
        if attempts >= MAX_PER_PASS or session_cap.at_cap():
            skipped["paced"] += len(picks) - i
            _state.backlog = True
            break
        outcome = _retry_one(row, road, ref, tasks)
        key = str(row.get("key") or "")
        backend = str(row.get("backend") or "claude")
        if outcome == "busy":
            # A run or a send is going (a listing a moment behind): no
            # attempt made — looked at again next tick.
            skipped["busy"] += 1
            _state.backlog = True
            continue
        attempts += 1
        _state.last_tried[key] = mono
        if why == "account":
            _state.tried_acct[key] = _state.accounts.get(backend, ("", 0.0))[0]
        else:
            _state.tried_room[key] = _room_for(backend, family, now)
        if outcome == "retried":
            retried += 1
        else:
            skipped[outcome] += 1
    report = {"considered": considered, "retried": retried,
              "skipped": dict(skipped)}
    if picks:
        logger.info("auto-retry: considered %d, retried %d, skipped %s",
                    considered, retried, dict(skipped) or "none")
    return report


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
               tasks: Callable[[], dict]) -> str:
    """Retry one task by its road: "retried" (sent, or joined one going),
    "busy", or why it did not go."""
    from fused_render.server.routers import tasks as tasks_router

    key = str(row.get("key") or "")
    session = str(row.get("session_id") or "")
    target = str(row.get("target") or row.get("project") or "")
    try:
        if session and _going(session, target):
            return "busy"
        if road == "limit":
            res: Any = tasks_router.limit_retry(key, {"key": key}, tasks())
            ok = isinstance(res, dict) and bool(res.get("ok"))
        elif road == "resend":
            ok = bool(schedule.resend(ref).get("ok"))
        elif road == "resay":
            # The prompt's full words, or the resume prompt, off the
            # transcript (D1707's rule); unreadable: nothing is said.
            words = tasks_router.resay_words(
                session_liveness.transcript_path(session), ref)
            if not words:
                return "unreadable"
            ok = bool(schedule.resay(
                session, target, words,
                backend=str(row.get("backend") or ""),
                model=str(row.get("model") or ""),
                effort=str(row.get("effort") or "")).get("ok"))
        else:
            return "no_road"
    except Exception:  # noqa: BLE001 — one task never stops the pass
        logger.exception("auto-retry of %s failed", key)
        return "error"
    if ok:
        tasks_watch.notify({key})
        return "retried"
    return "refused"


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
