"""Blocked tasks retry themselves (D1717): `fused_render.server.auto_retry` —
one probe task per cycle, the limit's own reset time, an account change — its
eligibility rule (`tasks.auto_retry_road`) and the send-once joins it leans on
(`schedule.resay`, `schedule._resend`).

Every pass is driven by hand (`auto_retry.run_pass`, on a monotonic clock the
tests move) with the usage reader and the account read stood in for; nothing
spawns and nothing reads ~/.claude.
"""
import json
import os
import threading
import time
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from fused_render import (claude_spawn, claude_usage, drafts, queue_manager,
                          schedule, schedule_wake, session_liveness,
                          tasks_store, tasks_watch)
from fused_render.agent_backends import registry
from fused_render.server import auto_retry, create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod
from fused_render.shell import prefs as shell_prefs

WRITE = {"X-Fused": "1"}
#: The real `_fresh_host`, before the fixture stands it in (one test drives
#: the job's re-ask through it).
_REAL_FRESH_HOST = schedule._fresh_host
LIMITED = "sess-limited"
BROKEN = "sess-broken"


# ------------------------------------------------------------------ fixtures


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_SCHEDULE_MAX_LATE", raising=False)
    monkeypatch.delenv("FUSED_RENDER_AUTO_RETRY_SECONDS", raising=False)


@pytest.fixture(autouse=True)
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(session_liveness, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state" / "claude-sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(d))
    monkeypatch.setattr(drafts, "STATE_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    tasks_mod.reset_cache()
    auto_retry.reset_for_tests()
    schedule._events.clear()
    schedule._watched.clear()
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: False)
    monkeypatch.setattr(schedule, "_run_live", lambda session, target: False)
    monkeypatch.setattr(schedule, "_fresh_host", lambda entry: None)
    monkeypatch.setattr(registry, "enabled_ids", lambda: ["claude"])
    _MONO[0] = 10_000.0
    yield
    tasks_mod.reset_cache()
    auto_retry.reset_for_tests()
    schedule._events.clear()
    schedule._watched.clear()


@pytest.fixture()
def spawned(monkeypatch):
    calls = []

    def fake_spawn(target, prompt, permission_mode, session_id="", **kw):
        calls.append({"message": prompt, "session_id": session_id,
                      "model": kw.get("model", ""),
                      "permission_mode": permission_mode})
        return {"run_id": f"r-{len(calls)}"}

    monkeypatch.setattr(claude_spawn, "spawn_helper", fake_spawn)
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    return calls


class Plan:
    """The usage endpoint stood in for (display only: it decides nothing), and
    the sign-in written where Claude Code keeps it (`.claude.json` under
    CLAUDE_CONFIG_DIR)."""

    def __init__(self, config_dir):
        self.config = config_dir / ".claude.json"
        self.reads = 0
        self.broken = False
        self._writes = 0
        self.account = "a@example.com"

    @property
    def account(self):
        return self._account

    @account.setter
    def account(self, email):
        self._account = email
        self._writes += 1
        self.config.write_text(json.dumps({
            "oauthAccount": {"emailAddress": email},
            "n": "x" * self._writes}))  # the size moves with every write

    def usage(self, force=False):
        assert not force, "the job never forces a read"
        self.reads += 1
        if self.broken:
            raise RuntimeError("429 Retry-After: 3600")
        return {"state": "ok", "stale": False, "fetched_at": time.time(),
                "spend": None, "limits": []}


@pytest.fixture()
def plan(tmp_path, monkeypatch):
    config = tmp_path / "claude-config"
    config.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(config))
    p = Plan(config)
    monkeypatch.setattr(claude_usage, "usage", p.usage)
    return p


@pytest.fixture()
def target(tmp_path):
    d = tmp_path / "project"
    d.mkdir()
    return d


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


# ------------------------------------------------------------------- records


def _iso(offset: float) -> str:
    return datetime.fromtimestamp(time.time() + offset, timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z")


def _user(text, offset):
    return {"type": "user", "timestamp": _iso(offset),
            "message": {"role": "user",
                        "content": [{"type": "text", "text": text}]}}


def _api_error(text, offset):
    row = {"type": "assistant", "timestamp": _iso(offset),
           "isApiErrorMessage": True,
           "message": {"role": "assistant",
                       "content": [{"type": "text", "text": text}]}}
    return row


def _limit(offset, resets_in=3600.0):
    """The usage-limit row; `resets_in` None: one that names no reset."""
    row = _api_error("You've hit your session limit · resets 7:20pm", offset)
    if resets_in is not None:
        row["quotaLimits"] = {"status": "rejected", "rateLimitType": "five_hour",
                              "resetsAt": int(time.time() + resets_in)}
    return row


def _write(projects_dir, sid, records, cwd):
    d = projects_dir / ("-encoded-" + sid)
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{sid}.jsonl"
    lines = []
    for i, record in enumerate(records):
        record = dict(record, cwd=str(cwd), sessionId=sid,
                      uuid=f"{sid}-{i}")
        lines.append(json.dumps(record))
    path.write_text("\n".join(lines) + "\n")
    last = datetime.fromisoformat(
        records[-1]["timestamp"].replace("Z", "+00:00")).timestamp()
    old = min(time.time() - 600, last)
    os.utime(path, (old, old))
    return path


def _limited(projects_dir, target, ago=900.0, resets_in=3600.0,
             sid=LIMITED):
    _write(projects_dir, sid, [_user("wire up the chart", -ago),
                               _limit(-ago + 10, resets_in)], target)


def _broken(projects_dir, target, ago=900.0, sid=BROKEN):
    _write(projects_dir, sid, [
        _user("fix the build", -ago),
        _api_error("Claude Code can't use your Claude subscription", -ago + 10)],
        target)


#: The job's monotonic clock, moved by the tests (`_pass`'s `advance`).
_MONO = [10_000.0]


def _pass(advance=0.0, **kw):
    tasks_mod.reset_cache()
    _MONO[0] += advance
    kw.setdefault("mono", _MONO[0])
    return auto_retry.run_pass(**kw)


def _cycle_pass(**kw):
    """A pass one probe cycle later."""
    return _pass(advance=auto_retry.cycle_s() + 1, **kw)


def _probe_entry():
    """The scheduler entry of the probe out."""
    probe = auto_retry._state.probes["claude"]
    return next(e for e in schedule.list_entries() if e["id"] == probe.entry_id)


def _settle(projects_dir, turn, api_error=None):
    """The probe's turn ends: `turn` stamped on its entry, and `api_error`
    (words) written as the transcript's last row when it ended on one."""
    entry = _probe_entry()
    sid = entry.get("session_id") or entry.get("claude_session_id")
    # The run learned its session, as a real one does.
    schedule._update(entry["id"], state=schedule.SENT, turn=turn,
                     turn_at=_iso(1), claude_session_id=sid)
    if api_error is not None:
        path = projects_dir / ("-encoded-" + sid) / f"{sid}.jsonl"
        with open(path, "a") as f:
            f.write(json.dumps(dict(_api_error(api_error, 2), sessionId=sid,
                                    uuid=f"{sid}-err")) + "\n")


def _tool_use(offset):
    return {"type": "assistant", "timestamp": _iso(offset),
            "message": {"role": "assistant", "stop_reason": "tool_use",
                        "content": [{"type": "tool_use", "id": "t1",
                                     "name": "Bash", "input": {}}]}}


def _by_session(spawned):
    return sorted(c["session_id"] for c in spawned)


# --------------------------------------------------------------- the rule


def test_one_probe_goes_and_nothing_else_while_its_verdict_is_open(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    report = _pass()
    assert report["probed"] == ["sess-b2"]  # the OLDEST account failure
    assert _by_session(spawned) == ["sess-b2"]
    assert spawned[0]["message"] == "fix the build"
    # Still no verdict, a cycle later: nothing else goes.
    report = _cycle_pass()
    assert report.get("probed", []) == [] and len(spawned) == 1


def test_a_served_probe_releases_the_rest_paced(projects_dir, target, plan,
                                                spawned, monkeypatch):
    monkeypatch.setattr(auto_retry, "MAX_PER_PASS", 2)
    _broken(projects_dir, target, ago=600.0)
    for i in range(3):
        _broken(projects_dir, target, ago=900.0 + i * 60, sid=f"sess-b{i}")
    assert _pass()["probed"] == ["sess-b2"]
    _settle(projects_dir, "ok")
    report = _pass()
    assert report["verdicts"] == {"claude": auto_retry.WORKS}
    assert report["retried"] == 2 and report["skipped"]["paced"] == 1
    assert _pass()["retried"] == 1  # the rest on the next tick
    assert len(spawned) == 4
    # The release is over: nothing more, and no probe before the next cycle.
    assert _pass().get("retried", 0) == 0
    assert len(spawned) == 4
    assert "claude" not in auto_retry._state.release


def test_an_account_failure_holds_the_rest_and_the_next_cycle_probes_it_again(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    assert _pass()["probed"] == ["sess-b2"]
    _settle(projects_dir, "failed",
            api_error="Claude Code can't use your Claude subscription")
    report = _pass()
    assert report["verdicts"] == {"claude": auto_retry.FAILS}
    assert len(spawned) == 1  # nothing else went
    assert _pass(advance=60.0).get("probed", []) == []  # inside the cycle
    # The next cycle probes the same oldest task again.
    assert _cycle_pass()["probed"] == ["sess-b2"]
    assert _by_session(spawned) == ["sess-b2", "sess-b2"]


def test_a_finished_probe_that_served_nothing_releases_nothing(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    _pass()
    # The run died: no reply, no tool call, no API-error row — nothing says
    # the account works (review #3065: a runaway release every cycle).
    _settle(projects_dir, "failed")
    report = _pass()
    assert report["verdicts"] == {"claude": auto_retry.GONE}
    assert report.get("retried", 0) == 0 and len(spawned) == 1
    assert "claude" not in auto_retry._state.release
    # A full step before anything goes again.
    assert _pass(advance=60.0).get("probed", []) == []


def test_a_probe_that_replied_then_failed_on_the_task_says_the_account_works(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    _pass()
    path = projects_dir / "-encoded-sess-b2" / "sess-b2.jsonl"
    with open(path, "a") as f:
        f.write(json.dumps(dict(_tool_use(2), sessionId="sess-b2",
                                uuid="t")) + "\n")
    _settle(projects_dir, "failed")
    report = _pass()
    assert report["verdicts"] == {"claude": auto_retry.WORKS}
    assert report["retried"] == 1


def test_a_running_probe_that_replied_says_the_account_works(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    _pass()
    path = projects_dir / ("-encoded-" + BROKEN) / f"{BROKEN}.jsonl"
    with open(path, "a") as f:
        f.write(json.dumps(dict(_tool_use(2), sessionId=BROKEN,
                                uuid="t")) + "\n")
    assert _pass()["verdicts"] == {"claude": auto_retry.WORKS}


def test_a_limit_task_is_probed_on_the_cycle_before_its_reset(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target, resets_in=3600.0)
    assert _pass()["probed"] == [LIMITED]
    assert _by_session(spawned) == [LIMITED]


def test_a_limit_past_its_reset_reads_done_and_still_goes(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target, ago=7200.0, resets_in=-600.0)
    row = {r["key"]: r for r in tasks_mod._task_rows()}[LIMITED]
    # The flag follows the road's own rule (D1717): the job takes it.
    assert row["status"] == "done" and row["auto_retry"] is True
    assert _pass()["probed"] == [LIMITED]


def test_a_limit_with_no_reset_time_follows_the_cycle(projects_dir, target,
                                                      plan, spawned):
    _limited(projects_dir, target, resets_in=None)
    assert _pass()["probed"] == [LIMITED]


def test_an_account_change_probes_at_once_before_the_next_cycle(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target, resets_in=3600.0)
    # The cycle probes a limit task too, before its reset (a seat moved to
    # another plan lifts the limit under the same login).
    assert _pass()["probed"] == [LIMITED]
    _settle(projects_dir, "failed", api_error="You've hit your session limit")
    assert _pass(advance=1.0)["verdicts"] == {"claude": auto_retry.FAILS}
    # Well inside the cycle: nothing goes…
    assert _pass(advance=5.0).get("probed", []) == []
    # …until the account changes: at once, one probe for the change.
    plan.account = "b@example.com"
    assert _pass(advance=60.0)["probed"] == [LIMITED]
    assert len(spawned) == 2


def test_a_due_comeback_is_not_doubled(projects_dir, target, plan, spawned):
    _limited(projects_dir, target, ago=1800.0, resets_in=-120.0)
    schedule.create(str(target), schedule.COMEBACK_PROMPT,
                    datetime.fromtimestamp(time.time() - 60, timezone.utc),
                    session_id=LIMITED, title=schedule.COMEBACK_TITLE)
    _pass()
    assert spawned == []  # the scheduler's comeback is the one that goes


def test_no_usage_read_is_needed_to_retry(projects_dir, target, plan, spawned):
    plan.broken = True  # the usage endpoint throttled for an hour
    _broken(projects_dir, target)
    assert _pass()["probed"] == [BROKEN]
    assert plan.reads == 1  # still read once, for the chip


def test_an_abandoned_probe_makes_way_after_its_cycles(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    _pass()
    cycle = auto_retry.cycle_s()
    assert _pass(advance=cycle * (auto_retry.ABANDON_CYCLES - 1)).get(
        "probed", []) == []
    report = _pass(advance=cycle + 1)
    assert report["verdicts"] == {"claude": auto_retry.GONE}
    assert report.get("probed", []) == []  # GONE waits a full step
    # Its own task's send is still in flight (`_going`): the next oldest goes.
    assert _cycle_pass()["probed"] == [BROKEN]


def test_a_block_older_than_seven_days_is_left(projects_dir, target, plan,
                                              spawned):
    _limited(projects_dir, target, ago=8 * 86400.0, resets_in=None)
    _broken(projects_dir, target, ago=8 * 86400.0)
    assert _pass().get("considered", 0) == 0
    assert spawned == []


def test_an_archived_task_is_left(client, projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    r = client.post("/api/tasks/archive", headers=WRITE, json={"key": BROKEN})
    assert r.status_code == 200, r.text
    _pass()
    assert spawned == []


def test_a_task_archived_after_the_listing_is_left(projects_dir, target, plan,
                                                  spawned, monkeypatch):
    _broken(projects_dir, target)
    monkeypatch.setattr(tasks_mod, "_filed_on_disk", lambda key: True)
    assert _pass()["skipped"] == {"archived": 1}
    assert spawned == []


def test_a_running_session_is_left_and_looked_at_again(
        projects_dir, target, plan, spawned, monkeypatch):
    _broken(projects_dir, target)
    monkeypatch.setattr(schedule, "_run_live", lambda session, t: True)
    report = _pass()
    assert report["skipped"] == {"busy": 1} and spawned == []
    # The run ends: the next tick takes it.
    monkeypatch.setattr(schedule, "_run_live", lambda session, t: False)
    assert _pass(advance=60.0)["probed"] == [BROKEN]


def test_a_retry_already_going_is_joined_not_repeated(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    entry = schedule.create(str(target), "fix the build", datetime.now(
        timezone.utc), session_id=BROKEN, immediate=True)
    schedule._update(entry["id"], state=schedule.SENDING, fired=_iso(-1))
    _pass()
    assert spawned == []


def test_the_rule_skips_rows_waiting_on_a_person_or_not_blocked(monkeypatch):
    monkeypatch.setattr(tasks_mod, "_resay_readable", lambda path, anchor: True)
    now = time.time()
    base = {"key": "k", "session_id": "s", "target": "/p", "last_active": now,
            "blocked_reason": "failed", "next_run": 0.0,
            "messages": [{"kind": "chat", "state": "sent", "entry_id": "",
                          "body": "hi", "anchor": "u1", "at": now}]}
    assert tasks_mod.auto_retry_road({**base, "status": "blocked"}, now) == (
        "resay", "u1")
    for status in ("needs_attention", "in_progress", "queued", "done",
                   "archived"):
        assert tasks_mod.auto_retry_road({**base, "status": status}, now) == (
            "", "")
    # A message waiting on a broken task goes at its own time.
    assert tasks_mod.auto_retry_road(
        {**base, "status": "blocked", "next_run": now + 60}, now) == ("", "")
    # A limited task's comeback booked for later does not stop Retry now…
    limited = {**base, "status": "blocked", "blocked_reason": "usage_limit"}
    assert tasks_mod.auto_retry_road({**limited, "next_run": now + 600},
                                     now) == ("limit", "")
    # …one already due is the scheduler's to send.
    assert tasks_mod.auto_retry_road({**limited, "next_run": now - 5},
                                     now) == ("", "")
    # A limit past its reset reads done and is still the job's.
    past = {**base, "status": "done", "blocked_reason": "", "messages": [
        {**base["messages"][0], "limit_resets_at": now - 60}]}
    assert tasks_mod.auto_retry_road(past, now) == ("limit", "")
    # A scheduled message is resent by its entry, when its run learned this
    # row's session.
    sched = {**base, "status": "blocked", "messages": [
        {"kind": "scheduled", "state": "sent", "entry_id": "e1", "body": "x",
         "at": now}]}
    ctx = tasks_mod.RetryContext(
        [{"id": "e1", "claude_session_id": "s"}], {}, None)
    assert tasks_mod.auto_retry_road(sched, now, ctx) == ("resend", "e1")
    ctx = tasks_mod.RetryContext(
        [{"id": "e1", "claude_session_id": "other"}], {}, None)
    assert tasks_mod.auto_retry_road(sched, now, ctx) == ("", "")
    # One that NAMED a conversation and never learned one: a resend would
    # open a new conversation, so the job leaves it.
    ctx = tasks_mod.RetryContext([{"id": "e1", "session_id": "s"}], {}, None)
    assert tasks_mod.auto_retry_road(sched, now, ctx) == ("", "")


def test_the_switch_off_does_nothing_and_reads_no_usage(
        client, projects_dir, target, plan, spawned):
    r = client.put("/api/prefs", headers=WRITE,
                   json={"auto_retry_blocked": False})
    assert r.status_code == 200, r.text
    assert r.json()["auto_retry"] == {"enabled": False}
    _broken(projects_dir, target)
    assert _pass() == {}
    assert spawned == [] and plan.reads == 0


def test_the_row_says_which_tasks_the_job_takes(client, projects_dir, target,
                                                plan):
    _broken(projects_dir, target)
    _write(projects_dir, "sess-old", [
        _user("old", -9 * 86400.0),
        _api_error("API Error: overloaded", -9 * 86400.0 + 5)], target)
    tasks_mod.reset_cache()
    rows = {t["key"]: t for t in client.get("/api/tasks").json()["tasks"]}
    assert rows[BROKEN]["auto_retry"] is True
    assert rows["sess-old"]["auto_retry"] is False
    shell_prefs.write_pref("auto_retry_blocked", False)
    tasks_mod.reset_cache()
    rows = {t["key"]: t for t in client.get("/api/tasks").json()["tasks"]}
    assert rows[BROKEN]["auto_retry"] is False


def test_one_task_raising_never_stops_the_pass(projects_dir, target, plan,
                                              spawned, monkeypatch):
    _limited(projects_dir, target, ago=900.0, resets_in=None)
    _broken(projects_dir, target, ago=1500.0)

    def boom(*a, **kw):
        raise RuntimeError("disk on fire")

    monkeypatch.setattr(schedule, "resay", boom)
    report = _pass()
    assert report["probed"] == [LIMITED] and report["skipped"] == {"error": 1}
    assert _by_session(spawned) == [LIMITED]


def test_pacing_stops_at_the_session_cap(projects_dir, target, plan, spawned,
                                         monkeypatch):
    from fused_render import session_cap

    _broken(projects_dir, target)
    monkeypatch.setattr(session_cap, "at_cap", lambda: True)
    report = _pass()
    assert report["probed"] == [] and report["skipped"]["paced"] == 1
    monkeypatch.setattr(session_cap, "at_cap", lambda: False)
    assert _pass(advance=60.0)["probed"] == [BROKEN]  # on the next tick


# ------------------------------------------------------- send once (finding E)


def test_a_press_and_a_pass_make_one_message(client, projects_dir, target,
                                             plan, spawned):
    _broken(projects_dir, target)
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 200, r.text
    _pass()
    assert len(spawned) == 1
    # …and the other way round: a press while the job's retry is in flight.
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 200, r.text
    assert len(spawned) == 1
    assert len([e for e in schedule.list_entries()
                if e.get("resay_of")]) == 1


def test_resay_joins_until_its_run_fails(target, spawned):
    first = schedule.resay(BROKEN, str(target), "fix the build")
    again = schedule.resay(BROKEN, str(target), "fix  the build")
    assert again["entry"]["id"] == first["entry"]["id"]
    assert len(spawned) == 1
    schedule._update(first["entry"]["id"], state=schedule.SENT, turn="failed")
    third = schedule.resay(BROKEN, str(target), "fix the build")
    assert third["entry"]["id"] != first["entry"]["id"]
    assert len(spawned) == 2


def test_resend_joins_a_sending_or_just_sent_reask(target, spawned):
    original = schedule.create(str(target), "pull the news",
                               datetime.now(timezone.utc), session_id=BROKEN)
    schedule._update(original["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-600), claude_session_id=BROKEN)
    first = schedule.resend(original["id"])
    assert first["ok"] and len(spawned) == 1
    reask = first["entry"]["id"]
    # Just sent, no verdict yet: joined.
    assert schedule.resend(original["id"])["entry"]["id"] == reask
    # Going out: joined.
    schedule._update(reask, state=schedule.SENDING)
    assert schedule.resend(original["id"])["entry"]["id"] == reask
    assert len(spawned) == 1
    # Failed: a new re-ask.
    schedule._update(reask, state=schedule.SENT, turn="failed")
    assert schedule.resend(original["id"])["entry"]["id"] != reask
    assert len(spawned) == 2


# ----------------------------------------------------------------- the loop


def test_the_loop_starts_as_a_machine_duty_and_stops(monkeypatch):
    # The tasks router registered the job as a duty at import.
    assert queue_manager._duty_hooks.get("auto_retry") is \
        tasks_mod._start_auto_retry
    started = []
    monkeypatch.setattr(auto_retry, "start", lambda: started.append("job"))
    queue_manager._duty_hooks["auto_retry"]()
    assert started == ["job"]
    monkeypatch.setattr(queue_manager, "_duty_hooks", {})
    monkeypatch.setattr(queue_manager, "_duties_won", False)
    queue_manager.on_duties("t", lambda: started.append(1))
    assert started == ["job"]
    queue_manager._start_duty_hooks()
    assert started == ["job", 1]
    # Registered after the lease was won: started at once.
    queue_manager.on_duties("t2", lambda: started.append(2))
    assert started == ["job", 1, 2]
    # The real loop: it ticks, and stop() ends its thread.
    passes = []
    monkeypatch.setattr(auto_retry, "tick_s", lambda: 0.01)
    monkeypatch.setattr(auto_retry, "run_pass", lambda: passes.append(1))
    auto_retry._launch()
    try:
        deadline = time.monotonic() + 5
        while len(passes) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        assert len(passes) >= 2
    finally:
        auto_retry.stop()
    thread = auto_retry._starter._thread
    assert thread is not None and not thread.is_alive()
    auto_retry._starter.reset_for_tests()


def test_the_interval_env_sets_the_probe_cycle(monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_AUTO_RETRY_SECONDS", "20")
    assert auto_retry.cycle_s() == 20.0 and auto_retry.tick_s() == 20.0
    monkeypatch.setenv("FUSED_RENDER_AUTO_RETRY_SECONDS", "nope")
    assert auto_retry.cycle_s() == 120.0 and auto_retry.tick_s() == 60.0


# ----------------------------------------------- review round 2 (D1717)


def _no_session_entry(target, words="pull the news"):
    entry = schedule.create(str(target), words, datetime.now(timezone.utc))
    schedule._update(entry["id"], state=schedule.ERROR, fired=_iso(-900),
                     turn="failed", turn_at=_iso(-890))
    return entry


def test_an_entry_that_never_got_a_session_is_asked_again_once(
        target, plan, spawned):
    entry = _no_session_entry(target)
    # A task-level failure, alone: its one retry, no probe.
    report = _pass()
    assert report["retried"] == 1 and report["probed"] == []
    assert len(spawned) == 1
    reask = [e for e in schedule.list_entries()
             if e.get("resent_from") == entry["id"]]
    assert len(reask) == 1
    # The re-ask failed too, in its own new conversation: the original row is
    # still blocked, and no read ever asks it again.
    schedule._update(reask[0]["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(-1))
    for _ in range(3):
        _cycle_pass()
    assert [e["id"] for e in schedule.list_entries()
            if e.get("resent_from") == entry["id"]] == [reask[0]["id"]]
    assert len(spawned) == 1
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    assert rows[tasks_store.pending_key(entry["id"])]["auto_retry"] is False
    # …nor the re-ask's own row: no chain of new conversations.
    assert rows[tasks_store.pending_key(reask[0]["id"])]["auto_retry"] is False


def test_a_reask_a_person_made_is_never_followed_by_the_job(target, plan,
                                                             spawned):
    entry = _no_session_entry(target)
    schedule.resend(entry["id"])
    assert len(spawned) == 1
    _pass()
    assert len(spawned) == 1


def test_seven_days_count_from_the_first_failure_not_the_last_retry(
        projects_dir, target, plan, spawned):
    week = 8 * 86400.0
    _write(projects_dir, BROKEN, [
        _user("fix the build", -week),
        _api_error("API Error: overloaded", -week + 10),
        # The job's resume, an hour ago, broke too: `last_active` is recent.
        _user(schedule.RETRY_CONTINUE_PROMPT, -3600),
        _api_error("API Error: overloaded", -3590)], target)
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert time.time() - row["last_active"] < 7200
    assert _pass().get("considered", 0) == 0
    assert spawned == []


def test_the_stored_streak_start_outlives_the_listing_window():
    now = time.time()
    retry = {"kind": "scheduled", "state": "sent", "entry_id": "r",
             "body": "again", "at": now - 600, "anchor": ""}
    row = {"key": "k", "session_id": "s", "target": "/p", "status": "blocked",
           "blocked_reason": "usage_limit", "last_active": now - 60,
           "next_run": 0.0, "messages": [retry] * 3}
    entries = [{"id": "r", "retry_of": "c"}]
    # Three retries fill the listing; the store says the block is 8 days old.
    ctx = tasks_mod.RetryContext(entries, {"k": now - 8 * 86400}, None)
    assert tasks_mod.auto_retry_road(row, now, ctx) == ("", "")
    # Nothing stored: the oldest listed message is the best reading.
    ctx = tasks_mod.RetryContext(entries, {}, None)
    assert tasks_mod.auto_retry_road(row, now, ctx) == ("limit", "")
    # A person's own new ask since the stored start: a new streak.
    mine = {"kind": "chat", "state": "sent", "entry_id": "", "body": "new",
            "at": now - 120, "anchor": "u"}
    ctx = tasks_mod.RetryContext(entries, {"k": now - 8 * 86400}, None)
    assert tasks_mod.auto_retry_road(
        {**row, "messages": [mine, retry]}, now, ctx) == ("limit", "")


def test_the_job_keeps_each_streak_start_on_disk(projects_dir, target, plan,
                                                spawned):
    _broken(projects_dir, target)
    _pass()
    since = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["since"]
    assert abs(since[BROKEN] - (time.time() - 900)) < 5


def test_a_long_prompt_is_said_again_whole(client, projects_dir, target, plan,
                                          spawned):
    words = "rebuild the chart " * 200  # past the listing's 2000 characters
    _write(projects_dir, BROKEN, [
        _user(words, -900), _api_error("API Error: overloaded", -890)], target)
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert len(row["messages"][0]["body"]) < len(words.strip())
    assert _pass()["probed"] == [BROKEN]
    assert spawned[0]["message"] == words.strip()
    # The press says the same, from the cut words it holds.
    schedule._update(next(e["id"] for e in schedule.list_entries()
                          if e.get("resay_of")), state=schedule.SENT,
                     turn="failed")
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": row["messages"][0]["body"],
        "anchor": row["messages"][0]["anchor"]})
    assert r.status_code == 200, r.text
    assert spawned[1]["message"] == words.strip()


def test_a_turn_claude_had_worked_in_is_resumed_not_restarted(
        client, projects_dir, target, plan, spawned):
    _write(projects_dir, BROKEN, [
        _user("migrate the database", -900), _tool_use(-895),
        _api_error("API Error: overloaded", -890)], target)
    assert _pass()["probed"] == [BROKEN]
    assert spawned[0]["message"] == schedule.RETRY_CONTINUE_PROMPT
    # The press: the same rule.
    schedule._update(next(e["id"] for e in schedule.list_entries()
                          if e.get("resay_of")), state=schedule.SENT,
                     turn="failed")
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "migrate the database"})
    assert r.status_code == 200, r.text
    assert spawned[1]["message"] == schedule.RETRY_CONTINUE_PROMPT


def test_unreadable_words_are_never_guessed(projects_dir, target):
    path = _write(projects_dir, BROKEN, [
        _user("fix the build", -900),
        _api_error("API Error: overloaded", -890)], target)
    assert tasks_mod.resay_words(str(path), f"{BROKEN}-0") == "fix the build"
    assert tasks_mod.resay_words(str(path), "someone-else") is None
    assert tasks_mod.resay_words("", f"{BROKEN}-0") is None
    assert tasks_mod.resay_words(str(path) + ".gone", "") is None


def test_the_row_says_no_when_its_agent_is_switched_off(
        client, projects_dir, target, plan, monkeypatch):
    _broken(projects_dir, target)
    monkeypatch.setattr(registry, "enabled_ids", lambda: ["codex"])
    tasks_mod.reset_cache()
    rows = {t["key"]: t for t in client.get("/api/tasks").json()["tasks"]}
    assert rows[BROKEN]["auto_retry"] is False


def test_a_press_after_an_answered_reask_sends_again(target, spawned):
    first = schedule.resay(BROKEN, str(target), "fix the build")
    schedule._update(first["entry"]["id"], state=schedule.SENT, turn="ok",
                     fired=_iso(-5))
    again = schedule.resay(BROKEN, str(target), "fix the build")
    assert again["created"] and again["entry"]["id"] != first["entry"]["id"]
    assert len(spawned) == 2
    original = schedule.create(str(target), "pull the news",
                               datetime.now(timezone.utc), session_id=LIMITED)
    schedule._update(original["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-600), claude_session_id=LIMITED)
    reask = schedule.resend(original["id"])["entry"]["id"]
    schedule._update(reask, state=schedule.SENT, turn="ok", fired=_iso(-5))
    assert schedule.resend(original["id"])["entry"]["id"] != reask
    assert len(spawned) == 4


def test_a_joined_press_keeps_the_composer_draft(client, projects_dir, target,
                                                 plan, spawned):
    _broken(projects_dir, target)
    body = {"session_id": BROKEN, "target": str(target),
            "message": "fix the build"}
    drafts.put_chat(BROKEN, "half a thought")
    assert client.post("/api/schedule/resay", headers=WRITE,
                       json=body).status_code == 200
    assert drafts.get_chat(BROKEN) is None  # a message was made: spent
    drafts.put_chat(BROKEN, "the next thought")
    assert client.post("/api/schedule/resay", headers=WRITE,
                       json=body).status_code == 200
    assert len(spawned) == 1  # joined
    assert drafts.get_chat(BROKEN)["text"] == "the next thought"


def test_a_refused_probe_makes_way_for_the_next_oldest(
        projects_dir, target, plan, spawned, monkeypatch):
    _broken(projects_dir, target, ago=900.0)
    _write(projects_dir, "sess-older", [
        _user("tidy the docs", -1800),
        _api_error("API Error: overloaded", -1790)], target)
    tried = []

    def refuse(session, *a, **kw):
        tried.append(session)
        return {"ok": False}

    monkeypatch.setattr(schedule, "resay", refuse)
    report = _pass()
    assert report["skipped"] == {"refused": 2} and report["probed"] == []
    assert tried == ["sess-older", BROKEN]  # the oldest first, then the next


def test_one_transcript_walk_per_pass_for_limit_retries(
        projects_dir, target, plan, spawned, monkeypatch):
    _limited(projects_dir, target, resets_in=None)
    _write(projects_dir, "sess-limited-2", [
        _user("draw the map", -1200), _limit(-1190, None)], target)
    auto_retry._state.release["claude"] = set()  # the account works
    seen = []
    real = tasks_mod.limit_retry

    def spy(key, body, tasks=None, **kw):
        seen.append(tasks)
        return real(key, body, tasks, **kw)

    monkeypatch.setattr(tasks_mod, "limit_retry", spy)
    assert _pass()["retried"] == 2
    assert len(seen) == 2 and seen[0] is not None and seen[0] is seen[1]


def test_the_chip_read_runs_on_the_monotonic_clock(plan):
    wall = time.time()
    _pass(now=wall, mono=5000.0)
    assert plan.reads == 1
    # The wall clock jumps back an hour; ten minutes have not gone by.
    _pass(now=wall - 3600, mono=5000.0 + 599)
    assert plan.reads == 1
    _pass(now=wall - 3600, mono=5000.0 + 600)
    assert plan.reads == 2


def test_a_switch_made_while_the_app_was_closed_is_seen(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target)
    _pass()  # learns A, and keeps it on disk
    before = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["accounts"]
    auto_retry.reset_for_tests()  # the app restarts…
    plan.account = "b@example.com"  # …after a switch made while it was closed
    _pass()
    stored = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["accounts"]
    assert stored != before  # the new account is seen and kept
    assert "b@example.com" not in json.dumps(stored)  # a hash, not the email


def test_claude_json_is_parsed_again_only_when_it_moved(plan, monkeypatch):
    parses = []
    real = claude_usage.account_from

    def counted(data):
        parses.append(1)
        return real(data)

    monkeypatch.setattr(claude_usage, "account_from", counted)
    first = auto_retry._account_of("claude")
    assert auto_retry._account_of("claude") == first and len(parses) == 1
    plan.account = "b@example.com"
    assert auto_retry._account_of("claude") != first and len(parses) == 2


def test_the_switch_rings_the_listing(client, monkeypatch):
    rung = []
    monkeypatch.setattr(tasks_watch, "notify_all", lambda: rung.append(1))
    r = client.put("/api/prefs", headers=WRITE,
                   json={"auto_retry_blocked": False})
    assert r.status_code == 200, r.text
    assert rung == [1]


def test_a_press_and_a_pass_join_under_the_lock(client, projects_dir, target,
                                                plan, spawned, monkeypatch):
    # Past the job's own look (`_going`): the re-ask roads join by themselves.
    monkeypatch.setattr(auto_retry, "_going", lambda session, t: False)
    _broken(projects_dir, target)
    # The job's listing is a moment behind the press: it still reads blocked.
    stale = tasks_mod._task_rows()
    monkeypatch.setattr(auto_retry, "_rows", lambda: stale)
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 200, r.text
    assert _pass()["probed"] == [BROKEN]  # joined, not sent
    assert len(spawned) == 1
    # A scheduled message: a press and a pass on `resend`.
    original = schedule.create(str(target), "pull the news",
                               datetime.now(timezone.utc), session_id=LIMITED)
    schedule._update(original["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-600), claude_session_id=LIMITED)
    schedule.resend(original["id"])
    assert schedule.resend(original["id"])["ok"]
    assert len(spawned) == 2


def test_two_asks_in_the_same_instant_make_one_message(target, monkeypatch):
    calls = []

    def slow_spawn(target, prompt, permission_mode, session_id="", **kw):
        calls.append(prompt)
        time.sleep(0.2)  # the second ask arrives while this one spawns
        return {"run_id": f"r-{len(calls)}"}

    monkeypatch.setattr(claude_spawn, "spawn_helper", slow_spawn)
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    results = []
    threads = [threading.Thread(target=lambda: results.append(
        schedule.resay(BROKEN, str(target), "fix the build")))
        for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(5)
    assert len(calls) == 1
    assert len({r["entry"]["id"] for r in results}) == 1
    assert [r["created"] for r in results].count(True) == 1


# ----------------------------------------------- review round 3 (CodeRabbit #3065)


def test_a_reask_that_never_went_is_a_refusal(client, projects_dir, target,
                                              plan, spawned, monkeypatch):
    _broken(projects_dir, target)
    drafts.put_chat(BROKEN, "half a thought")

    def wont_start(entry):
        schedule._update(entry["id"], state=schedule.ERROR,
                         error="claude would not start")

    monkeypatch.setattr(schedule, "_send", wont_start)
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 409, r.text
    assert "claude would not start" in r.json()["error"]
    assert drafts.get_chat(BROKEN)["text"] == "half a thought"  # kept


def test_a_draft_saved_while_the_retry_starts_survives(
        client, projects_dir, target, plan, spawned, monkeypatch):
    _broken(projects_dir, target)
    drafts.put_chat(BROKEN, "half a thought")
    real = schedule.resay

    def resay_then_save(*a, **kw):
        out = real(*a, **kw)
        drafts.put_chat(BROKEN, "typed in another window")
        return out

    monkeypatch.setattr(schedule, "resay", resay_then_save)
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 200, r.text
    assert drafts.get_chat(BROKEN)["text"] == "typed in another window"


def test_a_stale_continue_joins_the_retry_going(target, spawned):
    first = schedule.resay(BROKEN, str(target), "fix the build")
    again = schedule.resay(BROKEN, str(target), schedule.RETRY_CONTINUE_PROMPT)
    assert not again["created"]
    assert again["entry"]["id"] == first["entry"]["id"]
    assert len(spawned) == 1
    # That retry answered: a continue pressed after it is a new attempt.
    schedule._update(first["entry"]["id"], state=schedule.SENT, turn="ok",
                     fired=_iso(-5))
    third = schedule.resay(BROKEN, str(target), schedule.RETRY_CONTINUE_PROMPT)
    assert third["created"] and len(spawned) == 2


def test_a_message_that_never_ran_starts_no_streak():
    now = time.time()
    cancelled = {"kind": "scheduled", "state": schedule.CANCELLED,
                 "entry_id": "c", "body": "later", "at": now - 60,
                 "ran_at": 0.0}
    old = {"kind": "chat", "state": "sent", "entry_id": "", "body": "hi",
           "at": now - 8 * 86400, "ran_at": now - 8 * 86400, "anchor": "u"}
    row = {"key": "k", "messages": [cancelled, old], "last_active": now}
    ctx = tasks_mod.RetryContext([{"id": "c"}], {}, None)
    assert tasks_mod.blocked_since(row, ctx) == now - 8 * 86400


# ------------------------------------------------- failure kinds (D1717)


TOO_LONG = ('API Error: 400 {"type":"error","error":{"type":'
            '"invalid_request_error","message":"Prompt is too long"}}')


def _too_long(projects_dir, target, sid=BROKEN, ago=900.0):
    _write(projects_dir, sid, [_user("summarise the repo", -ago),
                               _api_error(TOO_LONG, -ago + 10)], target)


def test_a_request_the_api_rejected_is_a_task_failure(projects_dir, target):
    _too_long(projects_dir, target)
    _limited(projects_dir, target)
    _write(projects_dir, "sess-529", [
        _user("go", -900), _api_error("API Error: 529 Overloaded", -890)],
        target)
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    ctx = tasks_mod.retry_context()
    assert tasks_mod.failure_kind(rows[BROKEN], ctx) == tasks_mod.FAIL_TASK
    assert tasks_mod.failure_kind(rows[LIMITED], ctx) == tasks_mod.FAIL_ACCOUNT
    assert tasks_mod.failure_kind(rows["sess-529"], ctx) == \
        tasks_mod.FAIL_ACCOUNT


def test_a_task_failure_gets_one_retry_per_streak_across_restarts(
        projects_dir, target, plan, spawned):
    _too_long(projects_dir, target)
    assert _pass()["retried"] == 1
    assert len(spawned) == 1
    reask = next(e for e in schedule.list_entries() if e.get("resay_of"))
    schedule._update(reask["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(1), claude_session_id=BROKEN)
    assert _cycle_pass().get("retried", 0) == 0
    auto_retry.reset_for_tests()  # the app restarts: no second retry
    assert _cycle_pass().get("retried", 0) == 0
    assert len(spawned) == 1
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert row["status"] == "blocked" and row["auto_retry"] is False


def test_only_task_failures_each_get_their_retry_without_a_probe(
        projects_dir, target, plan, spawned):
    _too_long(projects_dir, target)
    _too_long(projects_dir, target, sid="sess-long-2", ago=1200.0)
    report = _pass()
    assert report["retried"] == 2 and report["probed"] == []
    assert "claude" not in auto_retry._state.probes


def test_task_failures_wait_for_the_account_beside_them(
        projects_dir, target, plan, spawned):
    _too_long(projects_dir, target)
    _broken(projects_dir, target, sid="sess-seat", ago=1200.0)
    report = _pass()
    assert report["probed"] == ["sess-seat"] and report["retried"] == 0
    _settle(projects_dir, "ok")
    assert _pass()["retried"] == 1  # released: the task failure's one retry
    assert _by_session(spawned) == sorted([BROKEN, "sess-seat"])


def test_a_missing_cli_waits_until_it_is_found_then_retries_once(
        target, plan, spawned, monkeypatch):
    entry = _no_session_entry(target)
    schedule._update(entry["id"], error="claude CLI not found — install it")
    monkeypatch.setattr(tasks_mod, "_cli_found", lambda backend: False)
    assert _pass().get("retried", 0) == 0 and spawned == []
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    assert rows[tasks_store.pending_key(entry["id"])]["auto_retry"] is False
    monkeypatch.setattr(tasks_mod, "_cli_found", lambda backend: True)
    assert _cycle_pass()["retried"] == 1
    assert len(spawned) == 1


def test_d1717_an_old_answered_re_ask_never_claims_the_same_words_typed_later():
    """"again", retried and answered an hour ago, then typed again and failed:
    the old entry (its turn long over) must not join the new prompt — the row
    read Done and the job never retried it."""
    from fused_render.server.routers import tasks as t

    now = 1_800_000_000.0

    def iso(ts):
        from datetime import datetime, timezone
        return datetime.fromtimestamp(ts, timezone.utc).isoformat()

    old = {"id": "e1", "state": "sent", "message": "again", "turn": "ok",
           "due": iso(now - 3600), "fired": iso(now - 3600),
           "turn_at": iso(now - 3590)}
    prompts = [{"body": "again", "at": now - 30, "anchor": "u9",
                "failed": True, "limit": False, "resets_at": 0.0}]
    messages = t._merge(prompts, [old])
    kinds = sorted(m["kind"] for m in messages)
    assert kinds == ["chat", "scheduled"], messages
    chat = next(m for m in messages if m["kind"] == "chat")
    assert chat["turn"] == "error"


def test_d1717_an_entry_still_joins_the_prompt_of_its_own_run():
    from fused_render.server.routers import tasks as t

    now = 1_800_000_000.0

    def iso(ts):
        from datetime import datetime, timezone
        return datetime.fromtimestamp(ts, timezone.utc).isoformat()

    entry = {"id": "e2", "state": "sent", "message": "again", "turn": "ok",
             "due": iso(now - 100), "fired": iso(now - 100),
             "turn_at": iso(now - 40)}
    prompts = [{"body": "again", "at": now - 97, "anchor": "u3",
                "failed": False, "limit": False, "resets_at": 0.0}]
    messages = t._merge(prompts, [entry])
    assert [m["kind"] for m in messages] == ["scheduled"], messages


def test_d1717_an_automatic_re_ask_is_quiet_until_it_succeeds():
    """A probe that fails again every cycle must not toast every cycle: the
    job's own re-ask narrates only its success; a typed message said again
    (`resay_of`) narrates nothing, like Retry now."""
    before = schedule._event_seq
    schedule._emit(schedule.EVENT_FAILED, {"id": "a1", "auto_retry": True}, "no seat")
    schedule._emit(schedule.EVENT_STARTED, {"id": "a1", "auto_retry": True})
    schedule._emit(schedule.EVENT_FAILED, {"id": "a2", "resay_of": "again"}, "no seat")
    assert schedule._event_seq == before
    schedule._emit(schedule.EVENT_DONE, {"id": "a1", "auto_retry": True})
    assert schedule._event_seq == before + 1
    schedule._emit(schedule.EVENT_FAILED, {"id": "a3"}, "broke")
    assert schedule._event_seq == before + 2


# ------------------------------------------- review round 3 (D1717, backoff)


def _fail_probe(projects_dir, words="Claude Code can't use your Claude subscription"):
    _settle(projects_dir, "failed", api_error=words)


def test_the_probe_backs_off_two_five_then_ten_minutes(projects_dir, target,
                                                       plan, spawned):
    _broken(projects_dir, target)
    assert _pass()["probed"] == [BROKEN]  # a new situation: the first tick
    waits = []
    for _ in range(4):
        _fail_probe(projects_dir)
        assert _pass(advance=1.0)["verdicts"] == {"claude": auto_retry.FAILS}
        wait = auto_retry._state.next_probe["claude"] - _MONO[0]
        waits.append(wait)
        assert _pass(advance=wait - 5.0).get("probed", []) == []
        assert _pass(advance=5.0)["probed"] == [BROKEN]
    assert waits == [120.0, 300.0, 600.0, 600.0]


def test_the_env_scales_every_step(monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_AUTO_RETRY_SECONDS", "20")
    assert [auto_retry.step_s(n) for n in (1, 2, 3, 9)] == [20.0, 50.0,
                                                           100.0, 100.0]


def test_a_served_probe_resets_the_step(projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    _pass()
    _fail_probe(projects_dir)
    _pass(advance=1.0)
    _pass(advance=121.0)
    _fail_probe(projects_dir)
    _pass(advance=1.0)
    assert auto_retry._state.fails["claude"] == 2
    _pass(advance=301.0)
    path = projects_dir / ("-encoded-" + BROKEN) / f"{BROKEN}.jsonl"
    with open(path, "a") as f:
        f.write(json.dumps(dict(_tool_use(3), sessionId=BROKEN,
                                uuid="t")) + "\n")
    _settle(projects_dir, "ok")
    assert _pass(advance=1.0)["verdicts"] == {"claude": auto_retry.WORKS}
    assert "claude" not in auto_retry._state.fails


def test_an_account_change_probes_at_once_from_the_first_step(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target, resets_in=900.0)
    _pass()
    for wait in (121.0, 301.0):
        _fail_probe(projects_dir, "You've hit your session limit")
        _pass(advance=1.0)
        _pass(advance=wait)
    _fail_probe(projects_dir, "You've hit your session limit")
    _pass(advance=1.0)
    assert auto_retry._state.fails["claude"] == 3
    plan.account = "b@example.com"
    assert _pass(advance=60.0)["probed"] == [LIMITED]
    assert "claude" not in auto_retry._state.fails
    _fail_probe(projects_dir, "You've hit your session limit")
    _pass(advance=1.0)
    assert auto_retry._state.next_probe["claude"] - _MONO[0] == 120.0


def test_a_limits_reset_probes_at_once_from_the_first_step(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target, resets_in=900.0)
    _pass()
    # The probe met the limit again, naming the same reset.
    entry = _probe_entry()
    path = projects_dir / ("-encoded-" + LIMITED) / f"{LIMITED}.jsonl"
    with open(path, "a") as f:
        for i, rec in enumerate((_user(entry["message"], 1), _limit(2, 900.0))):
            f.write(json.dumps(dict(rec, cwd=str(target), sessionId=LIMITED,
                                    uuid=f"again-{i}")) + "\n")
    schedule._update(entry["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(3), claude_session_id=LIMITED)
    assert _pass(advance=1.0)["verdicts"] == {"claude": auto_retry.FAILS}
    auto_retry._state.fails["claude"] = 3  # deep in the backoff
    auto_retry._state.next_probe["claude"] = _MONO[0] + 600.0
    assert _pass(advance=10.0).get("probed", []) == []
    later = time.time() + 900.0 + schedule.COMEBACK_GRACE_S + 5
    assert _pass(advance=10.0, now=later)["probed"] == [LIMITED]
    assert "claude" not in auto_retry._state.fails


def test_the_step_resets_when_the_probe_task_leaves_the_pool(
        client, projects_dir, target, plan, spawned):
    _broken(projects_dir, target, ago=900.0)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    _pass()
    for wait in (121.0, 301.0):
        _fail_probe(projects_dir)
        _pass(advance=1.0)
        _pass(advance=wait)
    _fail_probe(projects_dir)
    _pass(advance=1.0)  # third failure: ten minutes
    r = client.post("/api/tasks/archive", headers=WRITE, json={"key": "sess-b2"})
    assert r.status_code == 200, r.text
    # The old probe task left: the next one waits the first step only.
    assert _pass(advance=60.0).get("probed", []) == []
    assert _pass(advance=61.0)["probed"] == [BROKEN]


def test_later_probes_say_the_resume_prompt_not_the_words_again(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    _pass()
    for _ in range(2):
        _fail_probe(projects_dir)
        _pass(advance=1.0)
        _pass(advance=601.0)
    assert [c["message"] for c in spawned] == [
        "fix the build", schedule.RETRY_CONTINUE_PROMPT,
        schedule.RETRY_CONTINUE_PROMPT]
    # A restart grants no second ask in full words.
    _fail_probe(projects_dir)
    _pass(advance=1.0)
    auto_retry.reset_for_tests()
    _pass(advance=601.0)
    assert spawned[-1]["message"] == schedule.RETRY_CONTINUE_PROMPT


def test_a_cancelled_auto_reask_is_final_for_the_streak(projects_dir, target,
                                                        plan, spawned):
    _broken(projects_dir, target)
    _pass()
    # The person stops the job's re-ask mid-turn.
    schedule._update(_probe_entry()["id"], state=schedule.SENT,
                     turn="cancelled", turn_at=_iso(1),
                     claude_session_id=BROKEN)
    assert _pass(advance=1.0)["verdicts"] == {"claude": auto_retry.GONE}
    for _ in range(4):
        _pass(advance=601.0)
    assert len(spawned) == 1
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert row["auto_retry"] is False
    # A new ask of the person's is a new streak.
    assert BROKEN in tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["declined"]


def test_a_cancel_before_it_ran_declines_too(projects_dir, target, plan,
                                             spawned, monkeypatch):
    _broken(projects_dir, target)
    _broken(projects_dir, target, ago=1200.0, sid="sess-b2")
    auto_retry._state.release["claude"] = set()  # the account works
    monkeypatch.setattr(schedule, "run_now", lambda entry_id, now=None, **kw:
                        {"ok": True, "queued": True, "reason": "queued"})
    _pass()
    for e in schedule.list_entries():
        if e.get("auto_retry") and e.get("session_id") == BROKEN:
            schedule.cancel(e["id"])
    _pass(advance=601.0)
    ctx = tasks_mod.retry_context()
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    assert tasks_mod.auto_retry_road(rows[BROKEN], time.time(), ctx) == ("", "")
    assert list(ctx.declined) == [BROKEN]


@pytest.mark.parametrize("recorded,expected", [
    ("plan", "plan"), ("prompt", "prompt"), ("acceptEdits", "acceptEdits"),
    ("auto", "auto"), ("", "prompt")])
def test_the_jobs_reask_runs_in_the_chats_own_mode(projects_dir, target, plan,
                                                   spawned, recorded,
                                                   expected):
    _broken(projects_dir, target)
    if recorded:
        tasks_store.record_settings(BROKEN, permission=recorded)
    _pass()
    assert spawned[0]["permission_mode"] == expected


def test_a_pressed_retry_keeps_its_mode(client, projects_dir, target, plan,
                                        spawned):
    _broken(projects_dir, target)
    tasks_store.record_settings(BROKEN, permission="plan")
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the build"})
    assert r.status_code == 200, r.text
    assert spawned[0]["permission_mode"] == schedule._SCHEDULED_PERMISSION_MODE


def test_a_limit_retry_and_a_resend_carry_the_mode(projects_dir, target, plan,
                                                   spawned):
    _limited(projects_dir, target, resets_in=None)
    tasks_store.record_settings(LIMITED, permission="plan")
    _pass()
    assert spawned[0]["permission_mode"] == "plan"
    original = schedule.create(str(target), "nightly", datetime.now(
        timezone.utc), permission_mode="acceptEdits")
    schedule._update(original["id"], state=schedule.ERROR, fired=_iso(-60))
    res = schedule.resend(original["id"], permission_mode="prompt", auto=True)
    assert res["ok"] and res["entry"]["permission_mode"] == "prompt"
    assert res["entry"]["auto_retry"] is True
    res = schedule.resend(original["id"])  # a press: the original's own
    assert res["entry"]["permission_mode"] in ("acceptEdits", "prompt")


def test_a_dying_run_after_an_old_error_row_is_a_task_failure(projects_dir,
                                                              target):
    _broken(projects_dir, target, ago=900.0)  # an old "no seat" row
    reask = schedule.create(str(target), "fix the build", datetime.now(
        timezone.utc), session_id=BROKEN, immediate=True, resay_of="x")
    # Its run died before writing anything: no prompt, no error row of its own.
    schedule._update(reask["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-60), turn_at=_iso(-55),
                     claude_session_id=BROKEN)
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert row["messages"][0].get("entry_id") == reask["id"]
    ctx = tasks_mod.retry_context()
    assert tasks_mod.failure_kind(row, ctx) == tasks_mod.FAIL_TASK
    # …and one that wrote its prompt and died: the old row is not its either.
    path = projects_dir / ("-encoded-" + BROKEN) / f"{BROKEN}.jsonl"
    with open(path, "a") as f:
        f.write(json.dumps(dict(_user("fix the build", -50), cwd=str(target),
                                sessionId=BROKEN, uuid="again")) + "\n")
    tasks_mod.reset_cache()
    assert tasks_mod._error_after(BROKEN, 0.0) is None


def test_the_error_rows_own_fields_decide_before_its_words(projects_dir,
                                                           target):
    def write(sid, words, **fields):
        row = dict(_api_error(words, -890), **fields)
        _write(projects_dir, sid, [_user("go", -900), row], target)

    write("s-seat", "Your organization has disabled access",
          error="oauth_org_not_allowed", apiErrorStatus=403)
    write("s-long", "Prompt is too long", error="invalid_request")
    write("s-model", "There's an issue with the selected model",
          error="model_not_found", apiErrorStatus=404)
    write("s-529", "API Error: 529 Overloaded", error="server_error",
          apiErrorStatus=529)
    write("s-free", "the network share is down and the rate limit is 5")
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    ctx = tasks_mod.retry_context()
    kinds = {k: tasks_mod.failure_kind(rows[k], ctx)
             for k in ("s-seat", "s-long", "s-model", "s-529", "s-free")}
    assert kinds == {"s-seat": "account", "s-long": "task", "s-model": "task",
                     "s-529": "account", "s-free": "task"}


def test_a_press_on_another_road_joins_the_reask_in_flight(target, spawned):
    original = schedule.create(str(target), "nightly", datetime.now(
        timezone.utc))
    schedule._update(original["id"], state=schedule.SENT, turn="failed",
                     claude_session_id=BROKEN, fired=_iso(-600))
    first = schedule.resay(BROKEN, str(target), "fix the build")
    assert first["ok"] and len(spawned) == 1
    second = schedule.resend(original["id"])
    assert second["ok"] and second["entry"]["id"] == first["entry"]["id"]
    third = schedule.retry_after_limit(BROKEN, target=str(target))
    assert third["ok"] and len(spawned) == 1


def test_a_mismatched_anchor_never_says_the_clients_words(
        client, projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the bu", "anchor": "someone-else"})
    assert r.status_code == 409, r.text
    assert spawned == []
    going = schedule.resay(BROKEN, str(target), "fix the build")
    r = client.post("/api/schedule/resay", headers=WRITE, json={
        "session_id": BROKEN, "target": str(target),
        "message": "fix the bu", "anchor": "someone-else"})
    assert r.status_code == 200 and r.json()["entry"]["id"] == \
        going["entry"]["id"]
    assert [c["message"] for c in spawned] == ["fix the build"]


def test_once_is_on_disk_before_the_send(projects_dir, target, plan, spawned,
                                         monkeypatch):
    _too_long(projects_dir, target)
    seen = []
    real = schedule.resay

    def spy(*a, **kw):
        seen.append(tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)
                    .get("once", {}).get(BROKEN))
        return real(*a, **kw)

    monkeypatch.setattr(schedule, "resay", spy)
    assert _pass()["retried"] == 1
    assert seen and seen[0]


def test_nothing_made_spends_nothing(projects_dir, target, plan, spawned,
                                     monkeypatch):
    _too_long(projects_dir, target)
    monkeypatch.setattr(tasks_mod, "resay_words", lambda path, anchor="": None)
    monkeypatch.setattr(tasks_mod, "_resay_readable", lambda p, a: True)
    assert _pass()["skipped"] == {"unreadable": 1}
    assert BROKEN not in tasks_store.load_state(
        tasks_mod.AUTO_RETRY_FILE).get("once", {})


def test_an_unreadable_row_is_not_promised(projects_dir, target, plan,
                                           monkeypatch):
    _broken(projects_dir, target)
    monkeypatch.setattr(tasks_mod, "resay_words", lambda path, anchor="": None)
    row = {r["key"]: r for r in tasks_mod._task_rows()}[BROKEN]
    assert row["auto_retry"] is False


def test_streak_starts_outlive_a_short_listing(projects_dir, target, plan,
                                              spawned, monkeypatch):
    _broken(projects_dir, target)
    _pass()
    held = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["since"][BROKEN]
    monkeypatch.setattr(auto_retry, "_rows", lambda: [])
    _pass(advance=601.0)
    assert tasks_store.load_state(
        tasks_mod.AUTO_RETRY_FILE)["since"][BROKEN] == held


def test_the_records_age_out_after_seven_days(plan):
    old = time.time() - 8 * 86400
    for name in ("since", "once", "worded", "declined"):
        auto_retry._store_put(name, {"k": old, "fresh": time.time()})
    auto_retry._state.reset_tried["k"] = old
    auto_retry._pass(time.time(), _MONO[0])
    state = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)
    for name in ("since", "once", "worded", "declined"):
        assert list(state[name]) == ["fresh"], name
    assert "k" not in auto_retry._state.reset_tried


def test_switching_off_forgets_probes_and_backoff(client, projects_dir, target,
                                                  plan, spawned):
    _broken(projects_dir, target)
    _pass()
    _fail_probe(projects_dir)
    _pass(advance=1.0)
    assert auto_retry._state.fails
    shell_prefs.write_pref("auto_retry_blocked", False)
    assert _pass() == {}
    assert not (auto_retry._state.fails or auto_retry._state.next_probe
                or auto_retry._state.probes)
    shell_prefs.write_pref("auto_retry_blocked", True)
    assert _pass(advance=1.0)["probed"] == [BROKEN]


def test_an_agent_switched_off_loses_its_probe(projects_dir, target, plan,
                                              spawned, monkeypatch):
    _broken(projects_dir, target)
    _pass()
    monkeypatch.setattr(registry, "enabled_ids", lambda: [])
    _pass(advance=1.0)
    assert "claude" not in auto_retry._state.probes


def test_the_jobs_reask_ends_an_idle_host_and_never_spawns_beside_a_busy_one(
        projects_dir, target, plan, spawned, monkeypatch):
    class Agent:
        RUNS = "/runs"

        def __init__(self, turn):
            self.turn, self.killed, self.sent = turn, [], []

        def _send(self, run_id, text, *rest):
            self.sent.append(run_id)
            return {"sent": True}

        def _turn_state(self, run_dir):
            return False, False

        def _inbox_dir(self, run_dir):
            return "/no/such/inbox"

        def _live_run(self, target, session):
            return {"run_id": self.turn}

        def _live_host(self, target, session):
            return {"run_id": "r-host"}

        def _kill_tree(self, run_dir):
            self.killed.append(run_dir)

        def _host_alive(self, run_dir):
            return False

    def use(agent):
        class PQ:
            @staticmethod
            def agent_module():
                return agent

            @staticmethod
            def enabled():
                return False

        monkeypatch.setattr(schedule, "_pq", lambda: PQ)

    monkeypatch.setattr(schedule, "_fresh_host", _REAL_FRESH_HOST)
    _broken(projects_dir, target)
    idle = Agent(turn="")
    use(idle)
    assert _pass()["probed"] == [BROKEN]
    # Idle: ended, then ONE fresh process on the session.
    assert idle.killed == [os.path.join("/runs", "r-host")]
    assert _by_session(spawned) == [BROKEN]
    _fail_probe(projects_dir)
    _pass(advance=1.0)
    busy = Agent(turn="r-host")
    use(busy)
    _pass(advance=121.0)
    # Busy: into that host, never a spawn beside it.
    assert busy.killed == [] and busy.sent == ["r-host"]
    assert len(spawned) == 1


def test_d1717_a_reclaimed_entry_still_joins_its_first_claims_prompt():
    from fused_render.server.routers import tasks as t

    now = 1_800_000_000.0

    def iso(ts):
        return datetime.fromtimestamp(ts, timezone.utc).isoformat()

    # Claimed at now-300 (the prompt landed), put back, claimed again at
    # now-100: `fired` moved past the prompt it became.
    entry = {"id": "e3", "state": "sent", "message": "again", "turn": "ok",
             "created": iso(now - 310), "due": iso(now - 310),
             "fired": iso(now - 100), "turn_at": iso(now - 40)}
    prompts = [{"body": "again", "at": now - 298, "anchor": "u4",
                "failed": False, "limit": False, "resets_at": 0.0}]
    messages = t._merge(prompts, [entry])
    assert [m["kind"] for m in messages] == ["scheduled"], messages


def _agent_module():
    import importlib.util

    path = os.path.join("fused_render", "claude_agent", "agent.py")
    spec = importlib.util.spec_from_file_location("claude_agent_retry", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_d1717_resume_prompts_fold_into_the_question():
    agent = _agent_module()
    assert agent._RETRY_CONTINUE_PROMPT == schedule.RETRY_CONTINUE_PROMPT
    err = {"role": "error", "text": "API Error: 529 Overloaded"}
    turns = [{"role": "user", "text": "fix the build", "uuid": "q1"}, err,
             {"role": "user", "text": "fix the build", "uuid": "q2"}, dict(err)]
    for i in range(3):
        turns += [{"role": "user", "text": schedule.RETRY_CONTINUE_PROMPT,
                   "uuid": f"c{i}"}, dict(err)]
    out = agent._collapse_limit_resends(turns)
    users = [t for t in out if t["role"] == "user"]
    assert [u["text"] for u in users] == ["fix the build"]
    assert users[0]["aliases"] == ["q1", "c0", "c1", "c2"]
    assert [t["role"] for t in out] == ["user", "error"]
    # Answered in between: the resume after work stays its own turn.
    worked = [{"role": "user", "text": "fix the build", "uuid": "q1"},
              {"role": "assistant", "text": "on it"}, dict(err),
              {"role": "user", "text": schedule.RETRY_CONTINUE_PROMPT,
               "uuid": "c0"}]
    assert len([t for t in agent._collapse_limit_resends(worked)
                if t["role"] == "user"]) == 2


def test_a_task_failure_waits_while_the_probe_is_out(projects_dir, target,
                                                    plan, spawned):
    _broken(projects_dir, target, ago=1200.0)
    _too_long(projects_dir, target, sid="sess-long", ago=900.0)
    assert _pass()["probed"] == [BROKEN]
    # Each pass a full first step later reads the listing (`next_look`):
    # due, with the probe still out and its own row no longer a candidate.
    for _ in range(2):
        report = _pass(advance=auto_retry.cycle_s() + 1)
        assert "considered" in report and report.get("retried", 0) == 0
    assert _by_session(spawned) == [BROKEN]


def test_the_failed_turn_is_read_past_a_message_still_waiting():
    now = time.time()
    waiting = {"kind": "scheduled", "state": "pending", "entry_id": "w",
               "body": "tomorrow", "at": now + 86400, "ran_at": 0.0}
    skipped = {**waiting, "state": "skipped", "at": now - 30}
    failed = {"kind": "chat", "state": "sent", "body": "go", "at": now - 900,
              "anchor": "u", "limit_resets_at": now + 600}
    row = {"messages": [waiting, skipped, failed]}
    assert tasks_mod.limit_resets_at(row) == now + 600
    # A skipped occurrence never ran: it starts no streak.
    ctx = tasks_mod.RetryContext([], {}, None)
    assert tasks_mod._streak_marks({"messages": [skipped, failed]}, ctx) == (
        now - 900, now - 900)
