"""Blocked tasks retry themselves when usage is back or the account changes
(D1717): `fused_render.server.auto_retry`, its eligibility rule
(`tasks.auto_retry_road`) and the send-once joins it leans on
(`schedule.resay`, `schedule._resend`).

Every pass is driven by hand (`auto_retry.run_pass`) with the usage reader and
the account read stood in for; nothing spawns and nothing reads ~/.claude.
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
                      "model": kw.get("model", "")})
        return {"run_id": f"r-{len(calls)}"}

    monkeypatch.setattr(claude_spawn, "spawn_helper", fake_spawn)
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    return calls


class Plan:
    """The usage endpoint stood in for, and the sign-in written where Claude
    Code keeps it (`.claude.json` under CLAUDE_CONFIG_DIR)."""

    def __init__(self, config_dir):
        self.config = config_dir / ".claude.json"
        self.full = False
        self.state = "ok"
        self.scoped: list = []
        self.fetched_at = None  # None: the read is fresh
        self.reads = 0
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
        if self.state != "ok":
            return {"state": self.state, "limits": [], "spend": None,
                    "fetched_at": None, "now": time.time()}
        return {"state": "ok", "stale": False,
                "fetched_at": self.fetched_at or time.time(),
                "spend": None, "limits": [{
                    "key": "session", "label": "Current session",
                    "window": "short", "percent": 100.0 if self.full else 20.0,
                    "resets_at": time.time() + 3600, "severity": "normal"},
                    *self.scoped]}


@pytest.fixture()
def plan(tmp_path, monkeypatch):
    config = tmp_path / "claude-config"
    config.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(config))
    for name in auto_retry._API_LOGIN_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(claude_usage, "no_plan_token", lambda: False)
    monkeypatch.setattr(auto_retry, "_claude_default_model", lambda: "")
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


def _limit(offset):
    row = _api_error("You've hit your session limit · resets 7:20pm", offset)
    row["quotaLimits"] = {"status": "rejected", "rateLimitType": "five_hour",
                          "resetsAt": int(time.time() + 3600)}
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


def _limited(projects_dir, target, ago=900.0):
    _write(projects_dir, LIMITED, [_user("wire up the chart", -ago),
                                   _limit(-ago + 10)], target)


def _broken(projects_dir, target, ago=900.0):
    _write(projects_dir, BROKEN, [
        _user("fix the build", -ago),
        _api_error("Claude Code can't use your Claude subscription", -ago + 10)],
        target)


def _pass(**kw):
    tasks_mod.reset_cache()
    return auto_retry.run_pass(**kw)


def _read_pass():
    """A pass that reads usage again (the ten minutes gone by)."""
    auto_retry._state.usage_at = None
    return _pass()


def _tool_use(offset):
    return {"type": "assistant", "timestamp": _iso(offset),
            "message": {"role": "assistant", "stop_reason": "tool_use",
                        "content": [{"type": "tool_use", "id": "t1",
                                     "name": "Bash", "input": {}}]}}


def _by_session(spawned):
    return sorted(c["session_id"] for c in spawned)


# --------------------------------------------------------------- the rule


def test_room_retries_a_limited_and_a_broken_task_once_each(
        projects_dir, target, plan, spawned):
    _limited(projects_dir, target)
    _broken(projects_dir, target)
    report = _pass()
    assert report["retried"] == 2
    assert _by_session(spawned) == [BROKEN, LIMITED]
    # The limit stopped the first message before Claude said anything: its
    # words go again (D1707); the broken chat's typed words are said again.
    assert {c["session_id"]: c["message"] for c in spawned} == {
        LIMITED: "wire up the chart", BROKEN: "fix the build"}
    # The next tick, with the retries in flight: nothing more.
    assert _pass().get("retried", 0) == 0
    assert len(spawned) == 2


def test_exhausted_usage_retries_nothing(projects_dir, target, plan, spawned):
    plan.full = True
    _limited(projects_dir, target)
    _broken(projects_dir, target)
    report = _pass()
    assert report["retried"] == 0 and report["skipped"]["no_usage"] == 2
    assert spawned == []


def test_unreadable_usage_alone_retries_nothing(projects_dir, target, plan,
                                                spawned):
    plan.state = "error"
    _limited(projects_dir, target)
    assert _pass()["retried"] == 0
    assert spawned == []


def test_an_account_switch_retries_once_even_when_usage_is_unreadable(
        projects_dir, target, plan, spawned):
    plan.state = "error"
    _limited(projects_dir, target)
    assert _pass()["retried"] == 0  # the first look only learns the account
    plan.account = "b@example.com"
    assert _pass()["retried"] == 1
    assert _by_session(spawned) == [LIMITED]
    # That retry failed (B is limited too): no second try on the same change.
    retry = [e for e in schedule.list_entries() if "retry_of" in e][-1]
    schedule._update(retry["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(-1))
    assert _pass().get("retried", 0) == 0
    assert len(spawned) == 1


def test_an_account_switch_beats_exhausted_usage(projects_dir, target, plan,
                                                 spawned):
    plan.full = True
    _broken(projects_dir, target)
    _pass()
    plan.account = "b@example.com"
    assert _pass()["retried"] == 1
    assert _by_session(spawned) == [BROKEN]


def test_a_block_older_than_seven_days_is_left(projects_dir, target, plan,
                                              spawned):
    _limited(projects_dir, target, ago=8 * 86400.0)
    _broken(projects_dir, target, ago=8 * 86400.0)
    assert _pass().get("considered", 0) == 0
    assert spawned == []


def test_an_archived_task_is_left(client, projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    r = client.post("/api/tasks/archive", headers=WRITE, json={"key": BROKEN})
    assert r.status_code == 200, r.text
    _pass()
    assert spawned == []


def test_a_running_session_is_left_and_looked_at_again(
        projects_dir, target, plan, spawned, monkeypatch):
    _broken(projects_dir, target)
    monkeypatch.setattr(schedule, "_run_live", lambda session, t: True)
    report = _pass()
    assert report["skipped"] == {"busy": 1} and spawned == []
    # The run ends: the next tick takes it, on the same reading.
    monkeypatch.setattr(schedule, "_run_live", lambda session, t: False)
    assert _pass()["retried"] == 1


def test_a_retry_already_going_is_joined_not_repeated(
        projects_dir, target, plan, spawned):
    _broken(projects_dir, target)
    entry = schedule.create(str(target), "fix the build", datetime.now(
        timezone.utc), session_id=BROKEN, immediate=True)
    schedule._update(entry["id"], state=schedule.SENDING, fired=_iso(-1))
    _pass()
    assert spawned == []


def test_the_rule_skips_rows_waiting_on_a_person_or_not_blocked():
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
    _limited(projects_dir, target)
    _broken(projects_dir, target)

    def boom(*a, **kw):
        raise RuntimeError("disk on fire")

    monkeypatch.setattr(schedule, "resay", boom)
    report = _pass()
    assert report["retried"] == 1 and report["skipped"] == {"error": 1}
    assert _by_session(spawned) == [LIMITED]


def test_pacing_stops_at_the_session_cap(projects_dir, target, plan, spawned,
                                         monkeypatch):
    from fused_render import session_cap

    _limited(projects_dir, target)
    _broken(projects_dir, target)
    monkeypatch.setattr(session_cap, "at_cap", lambda: True)
    report = _pass()
    assert report["retried"] == 0 and report["skipped"]["paced"] == 2
    monkeypatch.setattr(session_cap, "at_cap", lambda: False)
    assert _pass()["retried"] == 2  # the backlog goes on the next tick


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


def test_the_interval_env_sets_the_usage_cadence(monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_AUTO_RETRY_SECONDS", "20")
    assert auto_retry.usage_every_s() == 20.0 and auto_retry.tick_s() == 20.0
    monkeypatch.setenv("FUSED_RENDER_AUTO_RETRY_SECONDS", "nope")
    assert auto_retry.usage_every_s() == 600.0 and auto_retry.tick_s() == 60.0


# ----------------------------------------------- review round 2 (D1717)


def _no_session_entry(target, words="pull the news"):
    entry = schedule.create(str(target), words, datetime.now(timezone.utc))
    schedule._update(entry["id"], state=schedule.ERROR, fired=_iso(-900),
                     turn="failed", turn_at=_iso(-890))
    return entry


def test_an_entry_that_never_got_a_session_is_asked_again_once(
        target, plan, spawned):
    entry = _no_session_entry(target)
    assert _pass()["retried"] == 1
    assert len(spawned) == 1
    reask = [e for e in schedule.list_entries()
             if e.get("resent_from") == entry["id"]]
    assert len(reask) == 1
    # The re-ask failed too, in its own new conversation: the original row is
    # still blocked, and no read ever asks it again.
    schedule._update(reask[0]["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(-1))
    for _ in range(3):
        _read_pass()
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
    assert _pass()["retried"] == 1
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
    assert _pass()["retried"] == 1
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


def test_a_login_with_no_plan_reads_as_room_and_signed_out_does_not(
        projects_dir, target, plan, spawned, monkeypatch):
    plan.state = "signed_out"
    _broken(projects_dir, target)
    assert _pass()["retried"] == 0  # really signed out: no evidence
    monkeypatch.setattr(claude_usage, "no_plan_token", lambda: True)
    assert _read_pass()["retried"] == 1
    assert _by_session(spawned) == [BROKEN]


def test_an_api_key_login_reads_as_room(projects_dir, target, plan, spawned,
                                        monkeypatch):
    plan.state = "signed_out"
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test")
    _limited(projects_dir, target)
    assert _pass()["retried"] == 1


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


def test_a_task_that_keeps_failing_never_starves_the_rest(
        projects_dir, target, plan, spawned, monkeypatch):
    monkeypatch.setattr(auto_retry, "MAX_PER_PASS", 1)
    _broken(projects_dir, target, ago=900.0)
    _write(projects_dir, "sess-older", [
        _user("tidy the docs", -1800),
        _api_error("API Error: overloaded", -1790)], target)
    tried = []

    def refuse(session, *a, **kw):
        tried.append(session)
        return {"ok": False}

    monkeypatch.setattr(schedule, "resay", refuse)
    report = _pass(mono=1000.0)
    # A refusal is an attempt: the cap is spent and the other waits.
    assert report["skipped"] == {"refused": 1, "paced": 1}
    assert tried == [BROKEN]  # the newest block first…
    auto_retry._state.usage_at = None
    _pass(mono=2000.0)
    assert tried == [BROKEN, "sess-older"]  # …then the one never tried


def test_one_transcript_walk_per_pass_for_limit_retries(
        projects_dir, target, plan, spawned, monkeypatch):
    _limited(projects_dir, target)
    _write(projects_dir, "sess-limited-2", [
        _user("draw the map", -1200), _limit(-1190)], target)
    seen = []
    real = tasks_mod.limit_retry

    def spy(key, body, tasks=None):
        seen.append(tasks)
        return real(key, body, tasks)

    monkeypatch.setattr(tasks_mod, "limit_retry", spy)
    assert _pass()["retried"] == 2
    assert len(seen) == 2 and seen[0] is not None and seen[0] is seen[1]


def test_the_cadence_runs_on_the_monotonic_clock(plan):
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
    plan.state = "error"
    _limited(projects_dir, target)
    _pass()  # learns A, and keeps it on disk
    assert spawned == []
    auto_retry.reset_for_tests()  # the app restarts…
    plan.account = "b@example.com"  # …after a switch made while it was closed
    assert _pass()["retried"] == 1
    stored = tasks_store.load_state(tasks_mod.AUTO_RETRY_FILE)["accounts"]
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


def test_a_per_model_window_holds_back_only_its_own_family(
        projects_dir, target, plan, spawned, monkeypatch):
    now = time.time()
    opus_full = {"key": "weekly_scoped:Opus", "percent": 100.0,
                 "resets_at": now + 86400}
    auto_retry._state.room["claude"] = (auto_retry.ROOM, now, [opus_full])
    assert auto_retry._room_for("claude", "sonnet", now) == now
    assert auto_retry._room_for("claude", "opus", now) == 0.0
    assert auto_retry._room_for("claude", "", now) == now  # not known: not held
    assert auto_retry._family("claude-opus-5-5") == "opus"
    # A task naming no model runs on the global default: Opus here — held.
    plan.scoped = [opus_full]
    monkeypatch.setattr(auto_retry, "_claude_default_model",
                        lambda: "claude-opus-5-5")
    _broken(projects_dir, target)
    assert _pass()["skipped"] == {"no_usage": 1}
    # …Sonnet: the Opus window is not its own.
    monkeypatch.setattr(auto_retry, "_claude_default_model", lambda: "sonnet")
    assert _read_pass()["retried"] == 1


def test_the_switch_rings_the_listing(client, monkeypatch):
    rung = []
    monkeypatch.setattr(tasks_watch, "notify_all", lambda: rung.append(1))
    r = client.put("/api/prefs", headers=WRITE,
                   json={"auto_retry_blocked": False})
    assert r.status_code == 200, r.text
    assert rung == [1]


def test_a_cached_read_older_than_the_block_waits_for_the_next(
        projects_dir, target, plan, spawned):
    plan.fetched_at = time.time() - 3600  # held from before the task broke
    _broken(projects_dir, target)
    report = _pass()
    assert report["retried"] == 0
    assert report["skipped"] == {"waiting_for_newer_read": 1}
    plan.fetched_at = None
    assert _read_pass()["retried"] == 1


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
    assert _pass()["retried"] == 1  # joined, not sent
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
