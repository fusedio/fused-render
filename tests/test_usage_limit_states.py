"""Blocked means "the chat ends on an error row", and the usage limit's Retry now.

Akshil, 2026-11-23: "even when my task is done it shows blocked. If there is no
error at the bottom of the task it should be done. If it is blocked there must
be an error at the bottom of the chat that tells you why. And if something
comes after that error's timestamp, it is not blocked any more." — and "add
retry / force start when I have a message queued because I hit my session
limit; I can switch Claude accounts and then the wait is gone."

Every scenario below is played out against BOTH readers of one transcript: the
tasks row (`GET /api/tasks`) and the chat's own rule for which error rows it
still draws (agent.py `_drop_resolved_errors`). The row may say `blocked` only
when the chat's last row is an error.

Nothing here spawns anything or reads the real ~/.claude.
"""
import importlib.util
import json
import os
import time
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from fused_render import claude_spawn, schedule, schedule_wake, session_liveness
from fused_render import tasks_store
from fused_render.server import create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod

WRITE = {"X-Fused": "1"}
SID = "sess-limit"
# The real one, before the autouse fixture stands a "no run" in for it.
_REAL_RUN_LIVE = schedule._run_live
_REAL_FRESH_HOST = schedule._fresh_host


# ------------------------------------------------------------------ fixtures


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_SCHEDULE_MAX_LATE", raising=False)


@pytest.fixture(autouse=True)
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    # The scheduler's own transcript reader (`_comeback_stale`).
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
    schedule._events.clear()
    schedule._watched.clear()
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)
    # No session reads as mid-turn: every transcript here is minutes old.
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: False)
    # …and the agent's live-run registry holds no run of it.
    monkeypatch.setattr(schedule, "_run_live", lambda session, target: False)
    # …nor a live host for a retry to end (`_fresh_host`, tested on its own).
    monkeypatch.setattr(schedule, "_fresh_host", lambda entry: None)
    yield
    tasks_mod.reset_cache()
    schedule._events.clear()
    schedule._watched.clear()


@pytest.fixture()
def spawned(monkeypatch):
    calls = []

    def fake_spawn(target, prompt, permission_mode, session_id="", **kw):
        calls.append({"message": prompt, "session_id": session_id,
                      "target": target, "model": kw.get("model", ""),
                      "effort": kw.get("effort", "")})
        return {"run_id": f"r-{len(calls)}"}

    monkeypatch.setattr(claude_spawn, "spawn_helper", fake_spawn)
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    return calls


@pytest.fixture()
def target(tmp_path):
    d = tmp_path / "project"
    d.mkdir()
    return d


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


@pytest.fixture(scope="module")
def agent():
    path = os.path.join("fused_render", "claude_agent", "agent.py")
    spec = importlib.util.spec_from_file_location("claude_agent_limit", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ------------------------------------------------------------------- records


def _iso(offset: float) -> str:
    return datetime.fromtimestamp(time.time() + offset, timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z")


def _user(text, offset):
    return {"type": "user", "timestamp": _iso(offset),
            "message": {"role": "user",
                        "content": [{"type": "text", "text": text}]}}


def _reply(text, offset):
    return {"type": "assistant", "timestamp": _iso(offset),
            "message": {"role": "assistant",
                        "content": [{"type": "text", "text": text}]}}


def _tool_call(offset):
    return {"type": "assistant", "timestamp": _iso(offset),
            "message": {"role": "assistant",
                        "content": [{"type": "tool_use", "id": "t1",
                                     "name": "Bash", "input": {}}]}}


def _limit(offset, resets_in=3600.0):
    """The row Claude Code writes when the plan's window is spent, with the
    window it reported (`quotaLimits`)."""
    row = _reply("You've hit your session limit · resets 7:20pm", offset)
    row["isApiErrorMessage"] = True
    row["apiErrorStatus"] = 429
    row["quotaLimits"] = {"status": "rejected", "rateLimitType": "five_hour",
                          "resetsAt": int(time.time() + resets_in)}
    return row


def _broke(offset):
    row = _reply("API Error: Can't reach the API server (ENOTFOUND)", offset)
    row["isApiErrorMessage"] = True
    return row


def _write(projects_dir, records, cwd="/p"):
    d = projects_dir / ("-encoded-" + SID)
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{SID}.jsonl"
    lines = []
    for i, record in enumerate(records):
        record = dict(record)
        record.setdefault("cwd", cwd)
        record.setdefault("sessionId", SID)
        record.setdefault("uuid", f"{SID}-{i}")
        lines.append(json.dumps(record))
    path.write_text("\n".join(lines) + "\n")
    # Minutes old: the row reads the transcript's verdict, not its liveness.
    old = time.time() - 600
    os.utime(path, (old, old))
    return path


def _chat_bottom_is_error(agent, records) -> bool:
    """What the CHAT draws at the bottom of this transcript: the turns as
    `_history` shapes them, then `_drop_resolved_errors`."""
    turns = []
    for row in records:
        if row["type"] == "user":
            turns.append({"role": "user", "text": "x"})
        elif row.get("isApiErrorMessage"):
            turn = {"role": "error",
                    "text": row["message"]["content"][0]["text"]}
            if row.get("quotaLimits"):
                turn["quota"] = agent._quota_info(
                    {"rate_limit_info": row["quotaLimits"]})
            turns.append(turn)
        else:
            content = row["message"]["content"]
            text = "".join(b.get("text", "") for b in content
                           if b.get("type") == "text")
            turns.append({"role": "assistant", "text": text,
                          **({} if text else {"segments": [{"kind": "tool"}]})})
    shown = agent._drop_resolved_errors(turns)
    return bool(shown) and shown[-1]["role"] == "error"


def _row(client):
    tasks_mod.reset_cache()
    r = client.get("/api/tasks")
    assert r.status_code == 200, r.text
    return {t["key"]: t for t in r.json()["tasks"]}[SID]


def _book_comeback(client, target, due_in=3600.0):
    """What the chat posts when a turn ends on the limit (`scheduleComeback`)."""
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": schedule.COMEBACK_PROMPT,
        "due": _iso(due_in), "session_id": SID,
        "title": schedule.COMEBACK_TITLE})
    assert r.status_code == 200, r.text
    return r.json()["entry"]


def _backdate(entry_id, seconds_ago):
    """When the comeback was booked — moved into the past so a reply written
    "a minute ago" in the fixture is newer than it, as it would be live."""
    schedule._update(entry_id, created=datetime.fromtimestamp(
        time.time() - seconds_ago, timezone.utc).isoformat())


def _comebacks():
    return [e for e in schedule.list_entries()
            if e.get("title") == schedule.COMEBACK_TITLE]


def _pending_comebacks():
    return [e for e in _comebacks() if e["state"] == schedule.PENDING]


def _retry(client):
    return client.post("/api/tasks/limit/retry", headers=WRITE,
                       json={"key": SID})


def _assert_agrees(agent, records, row):
    """THE RULE: blocked exactly when the chat ends on an error row."""
    assert (row["status"] == "blocked") == _chat_bottom_is_error(agent, records)


# ----------------------------------------------------------------- (1) hit


def test_1_a_limit_hit_is_blocked_with_the_row_showing(client, projects_dir,
                                                       target, agent):
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records)
    comeback = _book_comeback(client, target)

    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    assert row["resumes_at"] > time.time()
    assert _chat_bottom_is_error(agent, records)
    _assert_agrees(agent, records, row)
    # The comeback is untouched by the listing: nothing has answered since.
    assert [e["id"] for e in _pending_comebacks()] == [comeback["id"]]


# ------------------------------------------------- (2) retry, account switched


def test_2_retry_now_after_an_account_switch_runs_and_lands_done(
        client, projects_dir, target, agent, spawned):
    # Claude got going (a tool call) before the limit: there is a task to
    # continue, so the continue prompt is what goes (D1707).
    records = [_user("wire up the chart", -900), _tool_call(-895),
               _limit(-890)]
    _write(projects_dir, records)
    comeback = _book_comeback(client, target)
    _backdate(comeback["id"], 880)

    r = _retry(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["note"] == ""
    assert body["comeback"] == comeback["id"]
    # The continue prompt went NOW, into the same conversation…
    assert len(spawned) == 1
    assert spawned[0]["session_id"] == SID
    assert spawned[0]["message"] == schedule.COMEBACK_PROMPT
    # …and the booked comeback is still there until something answers.
    assert [e["id"] for e in _pending_comebacks()] == [comeback["id"]]

    # The other account answers.
    retry_id = body["entry"]["id"]
    schedule._update(retry_id, state=schedule.SENT, turn="ok",
                     turn_at=_iso(-60), claude_session_id=SID)
    records += [_user(schedule.COMEBACK_PROMPT, -120), _tool_call(-100),
                _reply("Picked it up — the chart is wired.", -60)]
    _write(projects_dir, records)

    row = _row(client)
    assert row["status"] == "done"
    assert row["blocked_reason"] == ""
    assert row["resumes_at"] == 0.0
    _assert_agrees(agent, records, row)
    # THE COMEBACK IS RETIRED BY THE SERVER, no chat frame needed.
    assert _pending_comebacks() == []
    assert {e["state"] for e in _comebacks()} == {schedule.CANCELLED}


# -------------------------------------------------- (3) retry, still limited


def test_3_retry_while_still_limited_is_blocked_again_with_one_comeback(
        client, projects_dir, target, agent, spawned):
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records)
    first = _book_comeback(client, target)
    _backdate(first["id"], 880)

    body = _retry(client).json()
    # `fired` before its own prompt, as a real send is (the join is by run).
    schedule._update(body["entry"]["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-125), turn_at=_iso(-60),
                     claude_session_id=SID)
    # The retry's own words are what its run wrote (D1707 resends the prompt).
    records += [_user(str(body["entry"]["message"]), -120), _limit(-110)]
    _write(projects_dir, records)

    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    _assert_agrees(agent, records, row)
    # Nothing answered, so the first comeback stands…
    assert [e["id"] for e in _pending_comebacks()] == [first["id"]]
    # …and when the chat books another for the same limit, it REPLACES it.
    second = _book_comeback(client, target, due_in=3700)
    assert [e["id"] for e in _pending_comebacks()] == [second["id"]]
    assert _row(client)["resumes_at"] > 0


def test_3b_a_second_retry_never_piles_up_comebacks(client, projects_dir,
                                                    target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)])
    _book_comeback(client, target)
    for _ in range(3):
        assert _retry(client).status_code == 200
    assert len(_pending_comebacks()) == 1
    # A press while the first retry is still in flight starts nothing new.
    assert len(spawned) == 1
    assert len([e for e in schedule.list_entries() if "retry_of" in e]) == 1


# ------------------------------------------- (4) reset passes, comeback runs


def test_4_the_comeback_runs_itself_after_the_reset_and_lands_done(
        client, projects_dir, target, agent, spawned):
    records = [_user("wire up the chart", -900), _limit(-890, resets_in=-120)]
    _write(projects_dir, records)
    comeback = _book_comeback(client, target, due_in=-60)
    _backdate(comeback["id"], 880)

    sent = schedule.tick()
    assert [e["id"] for e in sent] == [comeback["id"]], \
        "a comeback whose chat is still stopped is sent, not retired"
    assert spawned and spawned[0]["session_id"] == SID

    schedule._update(comeback["id"], state=schedule.SENT, turn="ok",
                     turn_at=_iso(-30), claude_session_id=SID)
    records += [_user(schedule.COMEBACK_PROMPT, -50),
                _reply("Continuing — done now.", -30)]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "done"
    assert row["blocked_reason"] == ""
    _assert_agrees(agent, records, row)


# ------------------------------------------- (5) reset passes, nothing ran


def test_5_a_reset_with_nothing_run_is_not_blocked_without_a_row(
        client, projects_dir, agent):
    """The chat stops drawing a limit row once its reset is behind us; the
    row stops saying blocked at the same moment — with no comeback booked and
    nothing sent since."""
    records = [_user("wire up the chart", -900), _limit(-890, resets_in=-60)]
    _write(projects_dir, records)
    row = _row(client)
    assert not _chat_bottom_is_error(agent, records)
    assert row["status"] == "done"
    assert row["blocked_reason"] == ""
    assert row["failed"] is False
    _assert_agrees(agent, records, row)


def test_5b_a_limit_row_without_a_reset_stays_blocked(client, projects_dir,
                                                      agent):
    """No `quotaLimits` on the row: the chat keeps drawing it, so the row
    keeps saying why."""
    row_ = _limit(-890)
    del row_["quotaLimits"]
    records = [_user("wire up the chart", -900), row_]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "blocked" and row["blocked_reason"] == "usage_limit"
    _assert_agrees(agent, records, row)


# --------------------------------- (6) finished elsewhere / page reloaded


def test_6_a_task_finished_elsewhere_is_done_and_its_comeback_retired(
        client, projects_dir, target, agent):
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records)
    comeback = _book_comeback(client, target)
    _backdate(comeback["id"], 880)
    # Continued in the terminal on another account — no chat frame was open.
    records += [_user("go on", -300), _reply("Done.", -280)]
    _write(projects_dir, records)

    row = _row(client)
    assert row["status"] == "done"
    assert row["resumes_at"] == 0.0
    _assert_agrees(agent, records, row)
    assert _pending_comebacks() == []


def test_6b_a_stale_comeback_is_called_off_at_send_time(
        client, projects_dir, target, spawned):
    """No listing ran between the reply and the comeback's due time (the app
    was closed): the scheduler itself sees the conversation went on, and
    cancels instead of sending."""
    records = [_user("wire up the chart", -900), _limit(-890),
               _user("go on", -300), _reply("Done.", -280)]
    _write(projects_dir, records)
    entry = schedule.create(str(target), schedule.COMEBACK_PROMPT,
                            datetime.fromtimestamp(time.time() - 30,
                                                   timezone.utc),
                            session_id=SID, title=schedule.COMEBACK_TITLE)
    _backdate(entry["id"], 880)

    assert schedule.tick() == []
    assert spawned == []
    assert {e["state"] for e in _comebacks()} == {schedule.CANCELLED}


def test_6c_a_tool_call_after_the_limit_is_the_window_open(
        client, projects_dir, agent):
    """The API served the retry's first request — a bare tool call — so the
    chat has already dropped the limit row (Akshil, 2026-10-18). The row
    follows: not blocked."""
    records = [_user("wire up the chart", -900), _limit(-890),
               _user("try again", -300), _tool_call(-280)]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] != "blocked"
    _assert_agrees(agent, records, row)


# ------------------------------------------- (7) an ordinary failure


def test_7_a_non_limit_error_is_blocked_and_a_follow_up_clears_it(
        client, projects_dir, agent):
    records = [_user("wire up the chart", -900), _broke(-890)]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "failed"
    _assert_agrees(agent, records, row)

    records += [_user("try again", -300), _reply("Done this time.", -280)]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "done"
    assert row["blocked_reason"] == ""
    _assert_agrees(agent, records, row)


def test_7b_a_tool_call_does_not_clear_an_ordinary_failure(
        client, projects_dir, agent):
    """Only the LIMIT is cleared by a bare tool call: an ordinary failure needs
    an answer with words, in the chat and on the row alike."""
    records = [_user("wire up the chart", -900), _tool_call(-895),
               _broke(-890)]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "blocked"
    _assert_agrees(agent, records, row)


def test_7c_a_scheduled_run_the_watcher_failed_reads_the_transcript(
        client, projects_dir, target, agent):
    """The watcher filed `failed` but the transcript ends on the plan's limit
    row: the row says usage limit (not "failed"), as the chat does."""
    records = [_user("pull the news", -900), _limit(-890)]
    _write(projects_dir, records)
    entry = schedule.create(str(target), "pull the news",
                            datetime.fromtimestamp(time.time() - 905,
                                                   timezone.utc),
                            session_id=SID)
    schedule._update(entry["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-905), claude_session_id=SID,
                     turn_at=_iso(-880))
    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    _assert_agrees(agent, records, row)


# ------------------------------------------------------- the endpoint itself


def test_retry_without_a_comeback_continues_a_limited_chat(
        client, projects_dir, target, spawned):
    """The comeback was cancelled (or never booked): Retry now still sends the
    continue prompt, into the folder the conversation ran in."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)], cwd=str(target))
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert len(spawned) == 1 and spawned[0]["session_id"] == SID
    assert spawned[0]["message"] == schedule.COMEBACK_PROMPT
    assert _pending_comebacks() == []


def test_retry_refuses_a_chat_the_limit_did_not_stop(client, projects_dir,
                                                     spawned):
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -890)])
    r = _retry(client)
    assert r.status_code == 409
    assert spawned == []


def test_retry_needs_the_header_and_a_key(client):
    assert client.post("/api/tasks/limit/retry",
                       json={"key": SID}).status_code in (400, 403)
    assert client.post("/api/tasks/limit/retry", headers=WRITE,
                       json={}).status_code == 400
    assert client.post("/api/tasks/limit/retry", headers=WRITE,
                       json={"key": "pending:abc"}).status_code == 400


def test_the_comeback_constants_match_the_chats():
    """The chat books the comeback (`protocol/quota.ts`) and the server keeps
    it single and retires it (`schedule`): the title and prompt are a wire
    fact between the two and must read the same on both sides."""
    with open(os.path.join("frontend", "src", "apps", "claude", "protocol",
                           "quota.ts"), encoding="utf-8") as f:
        source = f.read()
    flat = " ".join(source.split())
    assert f'CONTINUE_TITLE = "{schedule.COMEBACK_TITLE}"' in flat
    prompt = schedule.COMEBACK_PROMPT
    head, tail = prompt[:40], prompt[-40:]
    assert head in source.replace('" +\n  "', "")
    assert tail in source.replace('" +\n  "', "")


# ------------------------- the five-hour gate (Akshil, 2026-12-07, "in 24d")


def _limit_far(offset, resets_in=24 * 86400.0, kind="overage"):
    """A weekly or monthly (usage-credit) limit: the reset is days away."""
    row = _limit(offset, resets_in=resets_in)
    row["quotaLimits"]["rateLimitType"] = kind
    return row


def _book_directly(target, due_in, created_ago=0.0):
    """A comeback stored the way an older build stored it — no router gate."""
    entry = schedule.create(str(target), schedule.COMEBACK_PROMPT,
                            datetime.fromtimestamp(time.time() + due_in,
                                                   timezone.utc),
                            session_id=SID, title=schedule.COMEBACK_TITLE)
    if created_ago:
        _backdate(entry["id"], created_ago)
    return entry


def test_a_comeback_five_hours_or_more_out_is_not_stored(client, target):
    """An older tab may still post one: a quiet 200 that says `skipped` (the
    chat's card already says when), and nothing stored."""
    for due_in in (5 * 3600 + 60 + 5, 7 * 86400, 24 * 86400):
        r = client.post("/api/schedule", headers=WRITE, json={
            "target": str(target), "message": schedule.COMEBACK_PROMPT,
            "due": _iso(due_in), "session_id": SID,
            "title": schedule.COMEBACK_TITLE})
        assert r.status_code == 200, (due_in, r.text)
        assert r.json() == {"ok": True, "skipped": True, "entry": None}
    assert _comebacks() == []
    # An ordinary message far ahead is no comeback and is stored.
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": "nightly", "due": _iso(7 * 86400)})
    assert r.status_code == 200, r.text
    assert r.json()["entry"]["id"]


def test_a_comeback_under_five_hours_out_is_booked(client, target):
    """4h59m to the reset (+ the minute's grace): the five-hour window."""
    entry = _book_comeback(client, target, due_in=(4 * 3600 + 59 * 60) + 60)
    assert [e["id"] for e in _pending_comebacks()] == [entry["id"]]


def test_a_far_comeback_already_booked_is_called_off_by_the_listing(
        client, projects_dir, target):
    """Booked by an older build for a monthly reset (Dec 31 7:01 PM): the
    listing cancels it, and the Done row keeps its own past time."""
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -880),
                          _user("and the legend", -600), _limit_far(-590)])
    _book_directly(target, due_in=24 * 86400, created_ago=580)
    row = _row(client)
    assert _pending_comebacks() == []
    assert row["resumes_at"] == 0.0
    assert row["last_active"] <= time.time()


def test_a_far_comeback_is_called_off_at_send_time(projects_dir, target,
                                                   spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit_far(-890)])
    entry = _book_directly(target, due_in=-30)
    schedule._update(entry["id"], created=_iso(-7 * 86400))
    assert schedule.tick() == []
    assert spawned == []
    assert {e["state"] for e in _comebacks()} == {schedule.CANCELLED}


def test_a_comeback_booked_after_the_reply_is_retired(client, projects_dir,
                                                      target):
    """A second window re-attached to the old limited run and booked again
    AFTER the chat had gone on: no reply is newer than that booking, and it
    used to live until it fired into a finished chat."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _user("go on", -300), _reply("Done.", -280)])
    _book_comeback(client, target)          # created now, after the reply
    _row(client)
    assert _pending_comebacks() == []


def test_every_duplicate_comeback_goes_once_claude_answers(
        client, projects_dir, target):
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records)
    _book_directly(target, due_in=3600, created_ago=880)
    _book_directly(target, due_in=3600, created_ago=870)
    _book_directly(target, due_in=3660)
    assert len(_pending_comebacks()) == 3
    _row(client)
    assert len(_pending_comebacks()) == 3, "nothing answered yet"
    records += [_user(schedule.COMEBACK_PROMPT, -120),
                _reply("Picked it up.", -60)]
    _write(projects_dir, records)
    row = _row(client)
    assert _pending_comebacks() == []
    assert row["blocked_reason"] == "" and row["resumes_at"] == 0.0


def test_retry_on_a_far_limit_with_no_comeback_runs_and_lands_done(
        client, projects_dir, target, agent, spawned):
    """The new world: a weekly/monthly limit books nothing, and Retry now is
    the only way on — it must send, and the answer must clear the pause."""
    records = [_user("wire up the chart", -900), _tool_call(-895),
               _limit_far(-890)]
    _write(projects_dir, records, cwd=str(target))
    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    assert row["resumes_at"] == 0.0

    r = _retry(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["comeback"] == "" and body["note"] == ""
    assert len(spawned) == 1 and spawned[0]["session_id"] == SID
    assert spawned[0]["message"] == schedule.COMEBACK_PROMPT
    # A second press while it runs starts nothing new.
    assert _retry(client).status_code == 200
    assert len(spawned) == 1

    schedule._update(body["entry"]["id"], state=schedule.SENT, turn="ok",
                     turn_at=_iso(-60), claude_session_id=SID)
    records += [_user(schedule.COMEBACK_PROMPT, -120),
                _reply("Account switched — picked it up.", -60)]
    _write(projects_dir, records, cwd=str(target))
    row = _row(client)
    assert row["status"] == "done"
    assert row["blocked_reason"] == ""
    assert row["last_active"] <= time.time()
    _assert_agrees(agent, records, row)
    assert _comebacks() == []


def test_a_session_with_past_activity_keeps_its_past_time(
        client, projects_dir, target):
    """A message scheduled for next week on a chat that already ran: the row
    is dated by what happened, never by what is coming."""
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -880)], cwd=str(target))
    schedule.create(str(target), "check again",
                    datetime.fromtimestamp(time.time() + 7 * 86400,
                                           timezone.utc), session_id=SID)
    row = _row(client)
    assert row["next_run"] > time.time() + 6 * 86400
    assert row["last_active"] <= time.time()


def test_the_five_hour_line_matches_the_chats():
    with open(os.path.join("frontend", "src", "apps", "claude", "protocol",
                           "quota.ts"), encoding="utf-8") as f:
        flat = " ".join(f.read().split())
    assert "COMEBACK_MAX_AHEAD_S = 5 * 3600" in flat
    assert f"CONTINUE_GRACE_S = {schedule.COMEBACK_GRACE_S}" in flat


def test_retry_inside_the_liveness_window_goes_now(client, projects_dir,
                                                   target, spawned,
                                                   monkeypatch):
    """Retry now pressed seconds after the limit hit: the transcript still
    reads live (its last write is the limit row), but that turn is over — the
    continue goes NOW, not 45 s later from the scheduler."""
    _write(projects_dir, [_user("wire up the chart", -20), _limit(-10)],
           cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["queued"] is False and r.json()["note"] == ""
    assert len(spawned) == 1


def test_retry_still_waits_for_a_turn_somebody_opened(client, projects_dir,
                                                      target, spawned,
                                                      monkeypatch):
    """…but a turn opened after the limit (the reader typed again) is live,
    and the retry waits for it."""
    _write(projects_dir, [_user("wire up the chart", -60), _limit(-50),
                          _user("hello?", -5)], cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    # The scan's newest prompt is the open one — the endpoint needs a booked
    # comeback to know the chat is limited.
    _book_comeback(client, target)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert spawned == []
    assert "running right now" in r.json()["note"]


def test_retry_waits_for_a_run_spawned_before_its_user_row_landed(
        client, projects_dir, target, spawned, monkeypatch):
    """A composer turn spawned a second ago has not written its user row: the
    transcript still ends on the limit (the echo), but the agent's live-run
    registry has the run — Retry now holds rather than start a second
    `claude --resume` beside it."""
    _write(projects_dir, [_user("wire up the chart", -20), _limit(-10)],
           cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    asked = []

    def live(session, where):
        asked.append((session, where))
        return True

    monkeypatch.setattr(schedule, "_run_live", live)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert spawned == []
    assert "running right now" in r.json()["note"]
    assert asked and asked[0][0] == SID


def test_run_live_reads_the_agents_live_run(monkeypatch):
    """`_run_live` asks `agent._live_run(target, session)`; no agent module,
    or one that raises, is no run."""
    from fused_render import project_queue
    from types import SimpleNamespace

    run_live = _REAL_RUN_LIVE
    seen = []
    fake = SimpleNamespace(_live_run=lambda target, session: (
        seen.append((target, session)) or {"run_id": "r9" if session == "s-live" else ""}))
    monkeypatch.setattr(project_queue, "agent_module", lambda: fake)
    assert run_live("s-live", "/p/app") is True
    assert run_live("s-idle", "/p/app") is False
    assert seen == [("/p/app", "s-live"), ("/p/app", "s-idle")]
    assert run_live("", "/p/app") is False
    monkeypatch.setattr(project_queue, "agent_module", lambda: None)
    assert run_live("s-live", "/p/app") is False

    def boom(target, session):
        raise OSError("gone")

    monkeypatch.setattr(project_queue, "agent_module",
                        lambda: SimpleNamespace(_live_run=boom))
    assert run_live("s-live", "/p/app") is False


# ----------------------------------------------- fix round (QA 2026-12-07)


def _fresh(path):
    now = time.time()
    os.utime(path, (now, now))


def test_a_comeback_booked_before_the_limit_row_lands_is_kept(
        client, projects_dir, target, spawned):
    """The limit row is not in the transcript yet when the chat books: the
    last turn is the earlier ok reply, which is no reason to call it off."""
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -880)])
    entry = _book_comeback(client, target)
    _row(client)
    assert [e["id"] for e in _pending_comebacks()] == [entry["id"]]
    assert schedule.comeback_retired(entry) is False


def test_a_resumed_turn_that_then_failed_still_retires_the_comeback(
        client, projects_dir, target):
    """Claude answered after the limit (a tool call), then the turn broke on
    something else: the window is open, the comeback goes — even one booked
    after all of it."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _user(schedule.COMEBACK_PROMPT, -300),
                          _tool_call(-290), _broke(-280)])
    _book_comeback(client, target)          # created now
    _row(client)
    assert _pending_comebacks() == []


def test_ask_again_on_a_comeback_is_sent_not_retired(projects_dir, target,
                                                     spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _user("go on", -300), _reply("Done.", -280)])
    entry = _book_directly(target, due_in=-30, created_ago=880)
    schedule._update(entry["id"], resent_from="orig")
    sent = schedule.tick()
    assert [e["id"] for e in sent] == [entry["id"]]
    assert len(spawned) == 1


def test_retry_after_a_scheduler_comeback_hit_the_limit_again_sends(
        client, projects_dir, target, spawned):
    """The comeback ran and hit the limit again; its entry is still `sent`
    with no verdict, which used to read as "already retrying"."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _user(schedule.COMEBACK_PROMPT, -120),
                          _limit(-110)], cwd=str(target))
    entry = _book_directly(target, due_in=-130, created_ago=880)
    schedule._update(entry["id"], state=schedule.SENT, fired=_iso(-125),
                     claude_session_id=SID)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["note"] == ""
    assert len(spawned) == 1


def test_retry_while_a_send_fired_after_the_limit_is_in_flight_waits(
        client, projects_dir, target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)],
           cwd=str(target))
    entry = _book_directly(target, due_in=-30, created_ago=880)
    schedule._update(entry["id"], state=schedule.SENT, fired=_iso(-5),
                     claude_session_id=SID)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert "already retrying" in r.json()["note"]
    assert spawned == []


def test_past_the_reset_with_the_comeback_still_due_the_row_stays_paused(
        client, projects_dir, target):
    """Between the reset and the comeback's due time (its minute of grace, or
    longer with the Mac asleep) the row stays paused — not done, and not In
    Progress off the limit row's own fresh write."""
    path = _write(projects_dir, [_user("wire up the chart", -40),
                                 _limit(-30, resets_in=-10)])
    _fresh(path)
    comeback = _book_comeback(client, target, due_in=50)
    _backdate(comeback["id"], 25)
    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    assert row["resumes_at"] > time.time()
    # …and once nothing is booked, the clock alone ends the pause as before.
    schedule.cancel(comeback["id"])
    _fresh(path)
    row = _row(client)
    assert row["blocked_reason"] != "usage_limit"


def test_a_pending_comeback_holds_the_pause_only_ten_minutes_past_its_due():
    """`held` is bounded: reset + the comeback's grace + ten minutes. A
    comeback the queue holds, or one a sleeping Mac never sent, does not keep
    the row Paused for as long as the window has been open."""
    reset = 1_000_000.0
    prompt = {"failed": True, "limit": True, "resets_at": reset}
    grace = schedule.COMEBACK_GRACE_S
    # Before the reset: limited, comeback or not.
    assert tasks_mod._prompt_fate(prompt, held=True, now=reset - 5) is True
    # Past the reset, inside the bound: the pending comeback holds it.
    assert tasks_mod._prompt_fate(prompt, held=True, now=reset + grace + 599) is True
    # …past it, the clock resolves the limit as with nothing booked.
    assert tasks_mod._prompt_fate(prompt, held=True, now=reset + grace + 601) is False
    assert tasks_mod._prompt_fate(prompt, held=False, now=reset + 1) is False


def test_a_comeback_long_overdue_does_not_keep_the_row_paused(
        client, projects_dir, target):
    path = _write(projects_dir, [_user("wire up the chart", -1300),
                                 _limit(-1290, resets_in=-700)])
    _fresh(path)
    comeback = _book_comeback(client, target, due_in=3600)
    # Booked for the reset's minute of grace, and never sent (queue held, the
    # Mac asleep): due 640 s ago.
    schedule._update(comeback["id"], due=_iso(-640))
    _backdate(comeback["id"], 1280)
    row = _row(client)
    assert row["blocked_reason"] != "usage_limit"


def test_the_listing_sweep_reads_an_unchanged_transcript_once(
        projects_dir, target, monkeypatch):
    """`_stale_comebacks` memoises `comeback_retired` per session on the
    transcript's path and size: an unchanged transcript costs no tail read on
    the next listing build; a write to it asks again."""
    path = _write(projects_dir, [_user("wire up the chart", -900),
                                 _limit(-890)])
    entry = _book_directly(target, due_in=3600)
    calls = []
    real = schedule.comeback_retired

    def counted(e):
        calls.append(e["id"])
        return real(e)

    monkeypatch.setattr(schedule, "comeback_retired", counted)
    rec = tasks_mod._scan(str(path))
    task = {"key": SID, "session_id": SID, "path": str(path),
            "entries": [e for e in schedule.list_entries() if e["id"] == entry["id"]]}
    assert tasks_mod._stale_comebacks(task) == []
    assert tasks_mod._stale_comebacks(task) == []
    assert calls == [entry["id"]]
    # The chat went on: the transcript grew, the scan sees the new size, and
    # the sweep asks again — and calls the comeback off.
    with open(path, "a") as f:
        f.write(json.dumps({**_reply("picked it up", -10), "sessionId": SID,
                            "uuid": "u-after", "cwd": "/p"}) + "\n")
    rec = tasks_mod._scan(str(path))
    assert rec is not None
    assert tasks_mod._stale_comebacks(task) == [entry["id"]]
    assert calls == [entry["id"], entry["id"]]


def test_a_users_own_entry_titled_like_the_comeback_is_not_one(
        client, projects_dir, target):
    """The title alone is not the mark: a person's own message filed under
    "Continue after usage limit" is never gated, swept or called off as a
    comeback — only the title AND the fixed continue prompt together are."""
    own = {"title": schedule.COMEBACK_TITLE, "message": "carry on with the report"}
    assert schedule.is_comeback(own) is False
    assert schedule.is_comeback({"title": "", "message": schedule.COMEBACK_PROMPT}) is False
    assert schedule.is_comeback({"title": schedule.COMEBACK_TITLE,
                                 "message": "  " + schedule.COMEBACK_PROMPT + "\n"}) is True
    # Days ahead: stored (no five-hour gate), and the listing leaves it alone
    # even though the chat already went on.
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": own["message"],
        "due": _iso(7 * 86400), "session_id": SID, "title": own["title"]})
    assert r.status_code == 200, r.text
    assert r.json().get("skipped") is not True
    entry = r.json()["entry"]
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _reply("picked it up", -100)])
    _row(client)
    stored = next(e for e in schedule.list_entries() if e["id"] == entry["id"])
    assert stored["state"] == schedule.PENDING
    assert schedule.comeback_retired(stored) is False


def test_a_half_written_row_after_the_limit_is_not_the_limit_echo(
        projects_dir):
    """A terminal resumed the chat and its user row is still being written:
    the limit is no longer the last word, so Retry now must not read the
    session's liveness as the limit's echo (CodeRabbit #2749)."""
    path = _write(projects_dir, [_user("wire up the chart", -900),
                                 _limit(-890)])
    assert schedule._limit_echo(SID) is True
    with open(path, "a") as f:
        f.write('{"type": "user", "message": {"role": "us')
    assert schedule._limit_tail(SID)[3] is False
    assert schedule._limit_echo(SID) is False


def test_a_new_comeback_does_not_supersede_a_queued_retry_or_ask_again(
        client, target):
    """`supersede_comebacks` keeps one PLAIN comeback per chat; a person's
    Retry now (`retry_of`) or "Ask again" copy (`resent_from`) still waiting
    is not one (CodeRabbit #2749)."""
    old = _book_directly(target, due_in=3600)
    retry = _book_directly(target, due_in=3600)
    schedule._update(retry["id"], retry_of=old["id"])
    again = _book_directly(target, due_in=3600)
    schedule._update(again["id"], resent_from=old["id"])
    fresh = _book_comeback(client, target, due_in=3700)
    pending = {e["id"] for e in _pending_comebacks()}
    assert pending == {retry["id"], again["id"], fresh["id"]}


def test_a_far_comeback_by_delay_seconds_is_not_stored(client, target):
    """The five-hour gate holds for a `delay_seconds` body too."""
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": schedule.COMEBACK_PROMPT,
        "delay_seconds": 7 * 86400, "session_id": SID,
        "title": schedule.COMEBACK_TITLE})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "skipped": True, "entry": None}
    assert _comebacks() == []


def test_the_clis_5_hour_sentence_is_the_usage_limit(client, projects_dir, agent):
    """Newer CLIs say "You've hit your 5-hour limit": with no `quotaLimits` on
    the row, its words alone must still file it as the usage limit, never as
    a failure ("Something went wrong")."""
    row_ = _limit(-890)
    del row_["quotaLimits"]
    row_["message"]["content"][0]["text"] = (
        "You've hit your 5-hour limit · resets 9pm (America/New_York)")
    records = [_user("wire up the chart", -900), row_]
    _write(projects_dir, records)
    row = _row(client)
    assert row["status"] == "blocked" and row["blocked_reason"] == "usage_limit"
    assert agent._is_limit_error(row_["message"]["content"][0]["text"])
    assert schedule._limit_row(row_)
    # Not any number of hours: a tool's "15-hour limit" is no plan limit.
    assert not agent._is_limit_error("Command exceeded the 15-hour limit")
    assert not schedule._limit_row({"type": "assistant", "isApiErrorMessage": True,
                                    "message": {"content": [{"type": "text",
                                    "text": "API Error: exceeded the 15-hour limit"}]}})
    from fused_render.server.routers import tasks as tasks_router
    assert tasks_router._limit_hit("You've hit your 5-hour limit · resets 9pm")
    assert not tasks_router._limit_hit("API Error: exceeded the 15-hour limit")


# ------------------------------------------- D1707: what a retry sends, how


def _retry_with(client, **body):
    return client.post("/api/tasks/limit/retry", headers=WRITE,
                       json={"key": SID, **body})


def _model_limit(offset, model="Fable"):
    """The per-model sentence, with no window riding on it: the words alone
    must read as the plan's limit."""
    row = _reply(f"You've hit your {model} limit · resets Dec 17 at 8:30pm "
                 "(Asia/Calcutta). Switch to another model to continue.",
                 offset)
    row["isApiErrorMessage"] = True
    return row


def test_d1707_a_first_message_the_limit_stopped_is_sent_again(
        client, projects_dir, target, spawned):
    """The limit hit before Claude said a word: the retry is the reader's own
    message, not "continue the task" (answered "nothing in progress")."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)],
           cwd=str(target))
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert [c["message"] for c in spawned] == ["wire up the chart"]
    entry = r.json()["entry"]
    assert entry["fresh_host"] is True and "retry_of" in entry
    assert entry["origin"] == "chat"


def test_d1707_with_a_comeback_booked_the_first_message_still_goes(
        client, projects_dir, target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)])
    comeback = _book_comeback(client, target)
    body = _retry(client).json()
    assert body["comeback"] == comeback["id"]
    assert [c["message"] for c in spawned] == ["wire up the chart"]


def test_d1707_a_comeback_the_limit_stopped_again_is_a_continue(
        client, projects_dir, target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890), _user(schedule.COMEBACK_PROMPT, -300),
                          _limit(-290)], cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == [schedule.COMEBACK_PROMPT]


def test_d1707_a_slash_command_is_not_sent_again(client, projects_dir,
                                                   target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("Done.", -895),
                          _user("<command-name>/review</command-name>\n"
                                "<command-message>review</command-message>\n"
                                "<command-args></command-args>", -893),
                          _limit(-890)], cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == [schedule.COMEBACK_PROMPT]


def test_d1707_the_per_model_limit_is_the_plans_limit(
        client, projects_dir, target, agent, spawned):
    records = [_user("wire up the chart", -900), _model_limit(-890)]
    _write(projects_dir, records, cwd=str(target))
    row = _row(client)
    assert row["status"] == "blocked"
    assert row["blocked_reason"] == "usage_limit"
    assert agent._is_limit_error(records[1]["message"]["content"][0]["text"])
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == ["wire up the chart"]


def test_d1707_the_limit_pattern_is_one_pattern_in_three_places(agent):
    from fused_render.server.routers import tasks as router

    assert (schedule._HIT_LIMIT_RE.pattern == router._HIT_LIMIT_RE.pattern
            == agent._HIT_LIMIT_RE.pattern)
    hit = schedule._HIT_LIMIT_RE.search
    assert hit("you've hit your fable limit · resets dec 17")
    assert hit("you've hit your opus 4.7 limit · resets 9pm")
    assert hit("you've hit your 5-hour limit")
    assert hit("you've hit your claude opus 4.5 limit · resets 9pm")
    assert hit("you've hit your fable limit. rate limit info follows")
    assert not hit("you've hit your rate limit")
    assert not hit("you've hit your api rate limit")
    assert not hit("api error: rate limit reached")
    # …and the page's copies (quota.ts, trouble.ts) are the same pattern.
    from pathlib import Path

    src = Path(__file__).resolve().parents[1] / "frontend" / "src"
    js = schedule._HIT_LIMIT_RE.pattern.replace("\\-", "-")
    for rel in ("apps/claude/protocol/quota.ts", "platform/lib/trouble.ts"):
        assert js in (src / rel).read_text(encoding="utf-8"), rel
    assert "usage limit" in agent._account_error(
        "You've hit your Fable limit · resets 8:30pm", "claude")


def test_d1707_the_retry_runs_on_the_chats_model(client, projects_dir,
                                                  target, spawned):
    """The press names the model; with none, the comeback's (the chat booked
    it with its own) — never no model at all, which is the CLI's default."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)])
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": schedule.COMEBACK_PROMPT,
        "due": _iso(3600), "session_id": SID, "model": "fable",
        "effort": "high", "title": schedule.COMEBACK_TITLE})
    assert r.status_code == 200, r.text
    assert _retry(client).status_code == 200
    assert (spawned[0]["model"], spawned[0]["effort"]) == ("fable", "high")


def test_d1707_the_press_model_wins(client, projects_dir, target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)],
           cwd=str(target))
    assert _retry_with(client, model="opus", effort="max").status_code == 200
    assert (spawned[0]["model"], spawned[0]["effort"]) == ("opus", "max")
    stored = [e for e in schedule.list_entries() if "retry_of" in e]
    assert stored[0]["model"] == "opus" and stored[0]["effort"] == "max"


def test_d1707_a_second_press_after_the_retry_answered_is_not_an_error(
        client, projects_dir, target, spawned):
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records, cwd=str(target))
    first = _retry(client).json()["entry"]
    schedule._update(first["id"], state=schedule.SENT, turn="ok",
                     fired=_iso(-20), turn_at=_iso(-5), claude_session_id=SID)
    records += [_user("wire up the chart", -15), _reply("Wired.", -5)]
    _write(projects_dir, records, cwd=str(target))
    r = _retry(client)
    assert r.status_code == 200, r.text
    # Already answered: nothing for the press to wait on (D1707).
    assert r.json()["entry"] is None and r.json()["note"] == ""
    assert len(spawned) == 1


def test_d1707_a_press_after_the_retry_hit_the_limit_again_retries(
        client, projects_dir, target, spawned):
    """Switched accounts after the first retry failed too: a new retry."""
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records, cwd=str(target))
    first = _retry(client).json()["entry"]
    schedule._update(first["id"], state=schedule.SENT, turn="failed",
                     fired=_iso(-20), turn_at=_iso(-10), claude_session_id=SID)
    records += [_user("wire up the chart", -15), _limit(-10)]
    _write(projects_dir, records, cwd=str(target))
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["entry"]["id"] != first["id"]
    assert len(spawned) == 2


def test_d1707_a_press_while_the_chats_resend_runs_joins_it(
        client, projects_dir, target, spawned):
    """The chat's own "send it again" (an `immediate` message) went out a
    second ago and its prompt is already in the transcript: a Retry now is
    "already retrying", a 200 — never "not paused on the usage limit"."""
    records = [_user("wire up the chart", -900), _limit(-890),
               _user("wire up the chart", -2)]
    _write(projects_dir, records, cwd=str(target))
    resay = schedule.create(str(target), "wire up the chart",
                            datetime.fromtimestamp(time.time() + 1,
                                                   timezone.utc),
                            session_id=SID, immediate=True)
    schedule._update(resay["id"], state=schedule.SENT, fired=_iso(-3))
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["note"].startswith("already retrying")
    assert r.json()["entry"]["id"] == resay["id"]
    assert spawned == []


def test_d1707_an_idle_unlimited_chat_is_still_refused(client, projects_dir,
                                                        spawned):
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -890)])
    assert _retry(client).status_code == 409


class _FakeAgent:
    RUNS = "/runs"

    def __init__(self, turn="", host="", tasks=False, inbox="", lingers=False):
        self.turn, self.host, self.killed = turn, host, []
        self.tasks, self.inbox, self.lingers = tasks, inbox, lingers
        self.sent = []

    def _send(self, run_id, text, *rest):
        self.sent.append((run_id, text))
        return {"sent": True}

    def _turn_state(self, run_dir):
        return False, self.tasks

    def _inbox_dir(self, run_dir):
        return self.inbox or "/no/such/inbox"

    def _live_run(self, target, session):
        return {"run_id": self.turn}

    def _live_host(self, target, session):
        return {"run_id": self.host}

    def _kill_tree(self, run_dir):
        self.killed.append(run_dir)

    def _host_alive(self, run_dir):
        return self.lingers


def _fake_pq(monkeypatch, agent, enabled=True):
    class _PQ:
        @staticmethod
        def agent_module():
            return agent

        @staticmethod
        def enabled():
            return enabled

    monkeypatch.setattr(schedule, "_pq", lambda: _PQ)


def test_d1707_fresh_host_ends_an_idle_host_and_spawns(monkeypatch):
    fake = _FakeAgent(host="r-idle")
    _fake_pq(monkeypatch, fake)
    sent = []
    monkeypatch.setattr(schedule, "_host_send", lambda e: sent.append(e) or {})
    real = _REAL_FRESH_HOST
    assert real({"session_id": SID, "target": "/p"}) is None
    assert fake.killed == [os.path.join("/runs", "r-idle")]
    assert sent == []


@pytest.mark.parametrize("queue_on", [True, False])
def test_d1707_fresh_host_never_ends_a_host_mid_turn(monkeypatch, queue_on):
    """Into the running host, the project queue on OR off (off, `_host_send`
    is None and a spawn would put a second CLI beside it)."""
    fake = _FakeAgent(turn="r-busy", host="r-busy")
    _fake_pq(monkeypatch, fake, enabled=queue_on)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p",
                             "message": "hi"}) == {"run_id": "r-busy"}
    assert fake.killed == [] and [r for r, _ in fake.sent] == ["r-busy"]


def test_d1707_fresh_host_waits_when_the_busy_write_misses(monkeypatch):
    fake = _FakeAgent(turn="r-busy", host="r-busy")
    fake._send = lambda *a: {"error": "host gone"}
    _fake_pq(monkeypatch, fake, enabled=False)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) \
        is schedule._LEAVE_PENDING
    assert fake.killed == []


def test_d1707_fresh_host_waits_for_a_killed_host_still_exiting(monkeypatch):
    fake = _FakeAgent(host="r-idle", lingers=True)
    _fake_pq(monkeypatch, fake)
    monkeypatch.setattr(schedule, "_FRESH_HOST_WAIT_S", 0.05)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) \
        is schedule._LEAVE_PENDING
    assert fake.killed == [os.path.join("/runs", "r-idle")]


def _stripe():
    from fused_render import claude_remote
    return claude_remote._STRIPES[hash(SID) % len(claude_remote._STRIPES)]


def test_d1707_send_leaves_a_retry_pending_rather_than_spawn_beside(
        monkeypatch, target):
    """`_fresh_host` says neither sent nor safe to spawn: the entry goes back
    to pending for the next tick, and nothing is spawned."""
    monkeypatch.setattr(schedule, "_fresh_host",
                        lambda e: schedule._LEAVE_PENDING)
    spawned_kw = []
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda *a, **kw: spawned_kw.append(kw)
                        or {"run_id": "r-new"})
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat",
                            retry_of="", fresh_host=True)
    schedule._send(schedule._claim(entry["id"], schedule._now()))
    assert spawned_kw == []
    stored = next(e for e in schedule.list_entries() if e["id"] == entry["id"])
    assert stored["state"] == schedule.PENDING
    assert not _stripe()._is_owned()  # the send lock was let go


def test_d1707_send_holds_the_lock_across_the_spawn(monkeypatch, target):
    owned = []
    monkeypatch.setattr(schedule, "_fresh_host", lambda e: None)
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda *a, **kw: owned.append(_stripe()._is_owned())
                        or {"run_id": "r-new"})
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat",
                            retry_of="", fresh_host=True)
    schedule._send(schedule._claim(entry["id"], schedule._now()))
    assert owned == [True]
    assert not _stripe()._is_owned()


def test_d1707_a_retry_entry_never_goes_into_the_live_host(monkeypatch,
                                                           target):
    """`_send` asks `_fresh_host`, not `_host_send`, for a `fresh_host` entry,
    and spawns with the entry's model."""
    calls = []
    monkeypatch.setattr(schedule, "_host_send",
                        lambda e: calls.append("host") or {"run_id": "h"})
    monkeypatch.setattr(schedule, "_fresh_host",
                        lambda e: calls.append("fresh") or None)
    spawned_kw = []
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda *a, **kw: spawned_kw.append(kw)
                        or {"run_id": "r-new"})
    monkeypatch.setattr(schedule, "_watch_turn", lambda entry, run_id: None)
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat", model="fable",
                            retry_of="", fresh_host=True)
    claimed = schedule._claim(entry["id"], schedule._now())
    schedule._send(claimed)
    assert calls == ["fresh"]
    assert spawned_kw[0]["model"] == "fable"


def _ended(text, offset):
    """A reply that closed its turn, as the CLI writes it (`stop_reason`)."""
    row = _reply(text, offset)
    row["message"]["stop_reason"] = "end_turn"
    return row


def _working(offset):
    """A tool call mid-turn: Claude still at work (`stop_reason` tool_use)."""
    row = _tool_call(offset)
    row["message"]["stop_reason"] = "tool_use"
    return row


@pytest.mark.parametrize("busy", ["tasks", "inbox"])
def test_d1707_fresh_host_never_ends_a_busy_idle_host(monkeypatch, tmp_path,
                                                      busy):
    """No turn open, but background tasks still running (a server started with
    run_in_background) or a follow-up already in its inbox: the host is busy,
    the retry goes into it, and nothing is killed."""
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    if busy == "inbox":
        (inbox / "m1.json").write_text("{}")
    fake = _FakeAgent(host="r-idle", tasks=busy == "tasks", inbox=str(inbox))
    _fake_pq(monkeypatch, fake)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) == {
        "run_id": "r-idle"}
    assert fake.killed == [] and [r for r, _ in fake.sent] == ["r-idle"]


def test_d1707_fresh_host_holds_the_sessions_send_lock(monkeypatch):
    """The busy check and the kill run under `claude_remote._locked`, the
    stripe a page's send holds (`admit_call`)."""
    from fused_render import claude_remote

    held = []
    real_locked = claude_remote._locked

    class _Spy(_FakeAgent):
        def _kill_tree(self, run_dir):
            stripe = claude_remote._STRIPES[hash(SID) % len(
                claude_remote._STRIPES)]
            # An RLock held by this thread can be taken again without blocking;
            # its `_is_owned` says whether this thread holds it.
            held.append(stripe._is_owned())
            super()._kill_tree(run_dir)

    fake = _Spy(host="r-idle")
    _fake_pq(monkeypatch, fake)
    monkeypatch.setattr(claude_remote, "_locked", real_locked)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) is None
    assert held == [True]


def test_d1707_a_retry_that_failed_otherwise_is_not_joined(
        client, projects_dir, target, spawned):
    """The first retry died on "Please run /login" (an account switch half
    done): with the comeback still booked, a second press is a NEW retry, not
    "already retrying" with nothing sent."""
    records = [_user("wire up the chart", -900), _tool_call(-895),
               _limit(-890)]
    _write(projects_dir, records)
    _book_comeback(client, target)
    first = _retry(client).json()["entry"]
    schedule._update(first["id"], state=schedule.SENT, turn="failed",
                     error="Please run /login", fired=_iso(-20),
                     turn_at=_iso(-10), claude_session_id=SID)
    login = _reply("Please run /login · API Error: 401", -10)
    login["isApiErrorMessage"] = True
    records += [_user(schedule.COMEBACK_PROMPT, -15), login]
    _write(projects_dir, records)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["entry"]["id"] != first["id"]
    assert len(spawned) == 2


@pytest.mark.parametrize("turn", ["failed", "cancelled", "unknown"])
def test_d1707_a_dead_retry_is_never_in_flight(target, turn):
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat", retry_of="")
    schedule._update(entry["id"], state=schedule.SENT, turn=turn,
                     fired=_iso(-5), claude_session_id=SID)
    assert schedule.retry_in_flight(SID) is None


def test_d1707_a_running_retry_is_in_flight(target):
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat", retry_of="")
    schedule._update(entry["id"], state=schedule.SENT, turn="",
                     fired=_iso(-5), claude_session_id=SID)
    assert schedule.retry_in_flight(SID)["id"] == entry["id"]


def test_d1707_a_press_after_a_dead_retry_on_an_unlimited_chat_is_409(
        client, projects_dir, target, spawned):
    """No limit left to retry and the last retry is over: a 409, never a 200
    with nothing sent."""
    records = [_user("wire up the chart", -900), _limit(-890)]
    _write(projects_dir, records, cwd=str(target))
    first = _retry(client).json()["entry"]
    schedule._update(first["id"], state=schedule.SENT, turn="failed",
                     error="Please run /login", fired=_iso(-20),
                     turn_at=_iso(-10), claude_session_id=SID)
    login = _reply("Please run /login · API Error: 401", -10)
    login["isApiErrorMessage"] = True
    records += [_user("wire up the chart", -15), login]
    _write(projects_dir, records, cwd=str(target))
    assert _retry(client).status_code == 409
    assert len(spawned) == 1


def test_d1707_two_presses_in_one_instant_make_one_retry(
        projects_dir, target, spawned, monkeypatch):
    """The card's Retry now and the banner's, pressed together: one entry, one
    send, and the second press joins the first."""
    import threading

    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)], cwd=str(target))
    real_create = schedule.create

    def slow_create(*a, **kw):
        time.sleep(0.2)  # wide enough for the other press to look meanwhile
        return real_create(*a, **kw)

    monkeypatch.setattr(schedule, "create", slow_create)
    gate = threading.Barrier(2)
    out = []

    def press():
        gate.wait()
        out.append(schedule.retry_after_limit(SID, target=str(target),
                                              backend="claude"))

    threads = [threading.Thread(target=press) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert len(out) == 2 and all(r["ok"] for r in out)
    assert len(spawned) == 1
    assert out[0]["entry"]["id"] == out[1]["entry"]["id"]
    assert len([e for e in schedule.list_entries() if "retry_of" in e]) == 1


def test_d1707_a_steer_after_claude_worked_is_a_continue(
        client, projects_dir, target, spawned):
    """Claude was at work on the turn's first prompt when the reader steered,
    and the limit hit: resending the steer alone would drop the task."""
    _write(projects_dir, [_user("wire up the chart", -900), _working(-895),
                          _user("use blue bars", -893), _limit(-890)],
           cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == [schedule.COMEBACK_PROMPT]


def test_d1707_a_new_turn_after_a_finished_one_is_sent_again(
        client, projects_dir, target, spawned):
    _write(projects_dir, [_user("wire up the chart", -900),
                          _ended("Wired.", -895), _user("now colour it", -893),
                          _limit(-890)], cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == ["now colour it"]


def test_d1707_resent_words_limited_again_go_once(client, projects_dir,
                                                  target, spawned):
    """The reader's words, resent and limited again: the words once, not
    twice — an earlier attempt's limit row is the turn's start."""
    _write(projects_dir, [_user("yohoo", -900), _limit(-890),
                          _user("yohoo", -600), _limit(-590)],
           cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == ["yohoo"]


def test_d1707_an_empty_effort_the_press_sends_is_kept(
        client, projects_dir, target, spawned):
    """"Switch to <Model>" drops an effort the new model does not take: the
    press's "" wins over the comeback's effort."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)])
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": schedule.COMEBACK_PROMPT,
        "due": _iso(3600), "session_id": SID, "model": "fable",
        "effort": "max", "title": schedule.COMEBACK_TITLE})
    assert r.status_code == 200, r.text
    assert _retry_with(client, model="opus", effort="").status_code == 200
    assert (spawned[0]["model"], spawned[0]["effort"]) == ("opus", "")


# ------------------------------------------- D1707: a reload shows a resend once


def test_d1707_history_collapses_a_resend_the_limit_stopped(agent):
    limit = {"role": "error", "text": "You've hit your Fable limit"}
    turns = [{"role": "user", "text": "yohoo", "uuid": "u1"}, dict(limit),
             {"role": "user", "text": "yohoo", "uuid": "u2"}, dict(limit),
             {"role": "user", "text": " yohoo ", "uuid": "u3"},
             {"role": "assistant", "text": "Yohoo!"}]
    out = agent._collapse_limit_resends(turns)
    assert [t["role"] for t in out] == ["user", "assistant"]
    assert out[0]["uuid"] == "u3" and out[0]["aliases"] == ["u1", "u2"]


def test_d1707_history_keeps_a_repeat_that_got_an_answer(agent):
    turns = [{"role": "user", "text": "again", "uuid": "u1"},
             {"role": "assistant", "text": "ok"},
             {"role": "error", "text": "API Error: 529"},
             {"role": "user", "text": "again", "uuid": "u2"}]
    assert agent._collapse_limit_resends(turns) == turns


def test_d1712_history_collapses_a_retry_after_any_error(agent):
    """A Retry after a login or plan error says the words again: one bubble
    after a reload, as the live chat drew it."""
    broke = {"role": "error", "text": "Claude Code can't use your subscription"}
    turns = [{"role": "user", "text": "dont we have query sql?", "uuid": "u1"},
             dict(broke),
             {"role": "user", "text": "dont we have query sql?", "uuid": "u2"},
             {"role": "assistant", "text": "We do."}]
    out = agent._collapse_limit_resends(turns)
    assert [t["role"] for t in out] == ["user", "assistant"]
    assert out[0]["uuid"] == "u2" and out[0]["aliases"] == ["u1"]


def test_d1712_a_retry_after_an_error_collapses_on_the_exact_text(agent):
    """Past a failure that is not the limit, the copies must match exactly:
    `echo 'a  b'` then `echo 'a b'` are two commands (CodeRabbit #3062)."""
    broke = {"role": "error", "text": "API Error: 500 boom"}
    turns = [{"role": "user", "text": "Run `echo 'a  b'`", "uuid": "u1"},
             dict(broke),
             {"role": "user", "text": "Run `echo 'a b'`", "uuid": "u2"}]
    assert agent._collapse_limit_resends(turns) == turns


def test_d1707_history_never_collapses_a_send_with_no_words(agent):
    limit = {"role": "error", "text": "usage limit"}
    turns = [{"role": "user", "text": "", "uuid": "u1"}, limit,
             {"role": "user", "text": "", "uuid": "u2"}]
    assert agent._collapse_limit_resends(turns) == turns
    adjacent = [{"role": "user", "text": "hi", "uuid": "u1"},
                {"role": "user", "text": "hi", "uuid": "u2"}]
    assert agent._collapse_limit_resends(adjacent) == adjacent


def test_d1707_history_collapses_before_dropping_resolved_errors(agent):
    """A reply after the last resend resolves every limit row, and
    `_drop_resolved_errors` takes them out — leaving the copies back to back,
    where nothing could tell a resend from two messages. So `_history`
    collapses first."""
    limit = {"role": "error", "text": "You've hit your Fable limit"}
    turns = [{"role": "user", "text": "yohoo", "uuid": "u1"}, dict(limit),
             {"role": "user", "text": "yohoo", "uuid": "u2"},
             {"role": "assistant", "text": "Yohoo!"}]
    out = agent._drop_resolved_errors(agent._collapse_limit_resends(turns))
    assert [t.get("uuid") for t in out if t["role"] == "user"] == ["u2"]
    src = open(agent.__file__, encoding="utf-8").read()
    assert "_drop_resolved_errors(_collapse_limit_resends(turns))" in src


def test_d1707_a_retry_now_raises_no_scheduled_message_toast():
    """A Retry now that dies on the limit again must not toast "Scheduled
    message failed": the reader pressed it in their chat, which re-draws the
    limit card. Every other entry still narrates."""
    before = len(schedule.event_log())
    schedule._emit(schedule.EVENT_FAILED,
                   {"id": "r1", "message": "hi", "retry_of": ""}, "limit")
    assert len(schedule.event_log()) == before
    schedule._emit(schedule.EVENT_FAILED, {"id": "s1", "message": "hi"}, "x")
    assert schedule.event_log()[-1]["entry_id"] == "s1"


# --------------------------------------------- D1707: review round (PR #3032)


def test_d1707_a_busy_host_retry_runs_on_the_pressed_model(monkeypatch):
    """"Switch to <Model>" into a busy host: the model rides as a `set_model`
    (`agent._send`'s model), never an effort (that would respawn)."""
    fake = _FakeAgent(turn="r-busy", host="r-busy")
    got = []
    fake._send = lambda run_id, text, read_dirs, model, effort, mode: (
        got.append((model, effort)) or {"sent": True})
    _fake_pq(monkeypatch, fake)
    _REAL_FRESH_HOST({"session_id": SID, "target": "/p", "model": "opus",
                      "effort": "max"})
    assert got == [("opus", "")]


def test_d1707_an_unechoed_follow_up_makes_the_host_busy(monkeypatch, tmp_path):
    run = tmp_path / "runs" / "r-idle"
    run.mkdir(parents=True)
    (run / "pending_echo").write_text("1234\n")
    fake = _FakeAgent(host="r-idle")
    fake.RUNS = str(tmp_path / "runs")
    _fake_pq(monkeypatch, fake)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) == {
        "run_id": "r-idle"}
    assert fake.killed == []
    # Every send taken back: nothing is outstanding, the host may go.
    (run / "pending_echo").write_text("1234\nx\n")
    fake.sent.clear()
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) is None
    assert fake.killed == [str(run)]


def test_d1707_a_host_check_that_fails_past_the_lookup_waits(monkeypatch):
    fake = _FakeAgent(host="r-idle")

    def boom(run_dir):
        raise RuntimeError("ps failed")

    fake._turn_state = boom
    _fake_pq(monkeypatch, fake)
    assert _REAL_FRESH_HOST({"session_id": SID, "target": "/p"}) \
        is schedule._LEAVE_PENDING


def test_d1707_a_deferred_retry_reports_waiting(client, projects_dir, target,
                                                spawned, monkeypatch):
    """The old process still closing: the retry stays pending, and the press
    says so — never "" (which the banner reads as done)."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)],
           cwd=str(target))
    monkeypatch.setattr(schedule, "_fresh_host",
                        lambda e: schedule._LEAVE_PENDING)
    r = _retry(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["queued"] is True and body["note"] == schedule.RETRY_WAITING
    assert body["entry"]["state"] == schedule.PENDING
    assert spawned == []


def test_d1707_a_press_never_runs_a_waiting_immediate_message(target):
    """An `immediate` one-off the reader scheduled is not the chat's resend
    until it is going out: a press neither joins nor runs it."""
    entry = schedule.create(str(target), "ship it", schedule._now(),
                            session_id=SID, immediate=True)
    assert schedule.retry_in_flight(SID, resay=True) is None
    schedule._update(entry["id"], state=schedule.SENDING)
    assert schedule.retry_in_flight(SID, resay=True)["id"] == entry["id"]


def test_d1707_a_press_restates_only_a_retry_still_pending(target):
    entry = schedule.create(str(target), "hi", schedule._now(),
                            session_id=SID, origin="chat", retry_of="",
                            model="fable")
    assert schedule._set_if_pending(entry["id"], model="opus")
    schedule._update(entry["id"], state=schedule.SENDING)
    assert not schedule._set_if_pending(entry["id"], model="haiku")
    stored = next(e for e in schedule.list_entries() if e["id"] == entry["id"])
    assert stored["model"] == "opus"


def test_d1707_an_empty_row_model_falls_back_to_the_comeback(
        client, projects_dir, target, spawned):
    """No model on the press and none on the row: the comeback's, not ""."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)])
    r = client.post("/api/schedule", headers=WRITE, json={
        "target": str(target), "message": schedule.COMEBACK_PROMPT,
        "due": _iso(3600), "session_id": SID, "model": "fable",
        "effort": "high", "title": schedule.COMEBACK_TITLE})
    assert r.status_code == 200, r.text
    assert _retry(client).status_code == 200
    assert (spawned[0]["model"], spawned[0]["effort"]) == ("fable", "high")


def test_d1707_a_command_after_the_limit_is_a_continue(client, projects_dir,
                                                       target, spawned):
    """prompt → limit → /review → limit: the command replaced the prompt, so
    the retry continues rather than resend the older words."""
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890),
                          _user("<command-name>/review</command-name>\n"
                                "<command-message>review</command-message>\n"
                                "<command-args></command-args>", -600),
                          _limit(-590)], cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == [schedule.COMEBACK_PROMPT]


def test_d1707_a_tail_window_on_a_line_boundary_keeps_its_first_line(tmp_path):
    from fused_render.server.routers import tasks as router

    path = tmp_path / "t.jsonl"
    path.write_bytes(b"aaaa\nbbbb\ncccc\n")
    # The window opens exactly at "bbbb": a complete line, kept.
    lines, whole = router._tail_window(str(path), 10)
    assert not whole and lines == ["bbbb", "cccc"]
    # Opening mid-line drops only the partial piece.
    lines, _ = router._tail_window(str(path), 8)
    assert lines == ["cccc"]


def test_d1707_a_model_switch_above_the_prompt_still_resends_it(
        client, projects_dir, target, spawned):
    """The reported chat: a reply on Haiku, `/model fable`, then "yohoo",
    which the Fable limit stopped. The command ended the turn BEFORE the
    prompt; it did not replace it, so Retry now sends "yohoo" again — not
    "continue the task", which is answered "nothing to pick back up"."""
    _write(projects_dir, [_user("hello", -900), _reply("Hello!", -895),
                          _user("<command-name>/model</command-name>\n"
                                "<command-message>model</command-message>\n"
                                "<command-args>fable</command-args>", -893),
                          _user("yohoo", -892), _model_limit(-890)],
           cwd=str(target))
    assert _retry(client).status_code == 200
    assert [c["message"] for c in spawned] == ["yohoo"]


# ------------------------------------------- D1716: one Retry, same answer


def test_d1712_past_the_reset_a_transcript_still_on_the_limit_is_retried(
        client, projects_dir, target, spawned):
    """No comeback (cancelled, or never booked) and the reset already passed:
    the transcript still ends on the limit with no reply, so the press SENDS —
    never 409 "not paused on the usage limit"."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890, resets_in=-60)], cwd=str(target))
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert [c["message"] for c in spawned] == [schedule.COMEBACK_PROMPT]


def test_d1712_a_retry_whose_run_died_unstamped_is_not_already_retrying(
        client, projects_dir, target, spawned):
    """The last retry went out minutes ago and its run died without a
    verdict: nothing is in flight, so the press makes a NEW retry instead of
    answering "already retrying" with nothing sent."""
    _write(projects_dir, [_user("wire up the chart", -900), _tool_call(-895),
                          _limit(-890)], cwd=str(target))
    _book_comeback(client, target)
    dead = schedule.create(str(target), schedule.COMEBACK_PROMPT,
                           schedule._now(), session_id=SID, origin="chat",
                           retry_of="")
    schedule._update(dead["id"], state=schedule.SENT, fired=_iso(-300),
                     claude_session_id=SID)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert not r.json()["note"].startswith("already retrying")
    fresh = [e for e in schedule.list_entries()
             if "retry_of" in e and e["id"] != dead["id"]]
    assert len(fresh) == 1


def test_d1712_a_live_run_that_is_no_retry_is_not_already_retrying(
        client, projects_dir, target, spawned, monkeypatch):
    """Nothing to retry and the chat's own turn is running: a quiet 200 with
    nothing sent, not "already retrying"."""
    _write(projects_dir, [_user("wire up the chart", -900),
                          _reply("done", -890)], cwd=str(target))
    monkeypatch.setattr(schedule, "_run_live", lambda session, target: True)
    r = _retry(client)
    assert r.status_code == 200, r.text
    assert r.json()["note"] == "" and r.json()["entry"] is None
    assert spawned == []


# ----------------------------------------------- D1716: a retry after any error


def _queued_resay(target):
    """A typed message said again (the red chat's Retry): a pending one-off on
    the session, the entry run-now is asked to fire."""
    return schedule.create(str(target), "dont we have query sql?",
                           datetime.now(timezone.utc), session_id=SID)


def test_d1712_a_retry_seconds_after_an_api_error_goes_now(
        projects_dir, target, spawned, monkeypatch):
    """Retry pressed seconds after a turn the API refused: the transcript
    still reads live (its last write is the error row), but that turn is
    over — the retry goes NOW on a fresh process, not 45 s later behind
    "Retry did not go through" (Akshil's recording, 2026-12-17)."""
    _write(projects_dir, [_user("dont we have query sql?", -20), _broke(-10)],
           cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    entry = _queued_resay(target)
    out = schedule.run_now(entry["id"])
    assert out["ok"] is True, out
    assert len(spawned) == 1
    assert out["entry"].get("fresh_host") is True


def test_d1712_a_retry_still_waits_for_a_turn_opened_after_the_error(
        projects_dir, target, spawned, monkeypatch):
    """…but a turn somebody opened after the error (the reader typed again)
    is live: the error is no longer the last word, and the retry is held."""
    _write(projects_dir, [_user("dont we have query sql?", -60), _broke(-50),
                          _user("hello?", -5)], cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    entry = _queued_resay(target)
    out = schedule.run_now(entry["id"])
    assert out["ok"] is False and out.get("held") is True
    assert spawned == []


def test_d1712_a_retry_after_a_run_that_died_goes_now(
        projects_dir, target, spawned, monkeypatch):
    """The chat's process died mid-turn ("claude stopped unexpectedly…"): the
    transcript ends on the open turn and reads live, but the run is gone
    (`_dead_run_echo`) — the retry goes now, on a fresh process."""
    _write(projects_dir, [_user("dont we have query sql?", -20),
                          _tool_call(-10)], cwd=str(target))
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: True)
    entry = _queued_resay(target)
    held = schedule.run_now(entry["id"])
    assert held["ok"] is False and held.get("held") is True
    monkeypatch.setattr(schedule, "_dead_run_echo",
                        lambda session, target: True)
    out = schedule.run_now(entry["id"])
    assert out["ok"] is True, out
    assert len(spawned) == 1 and out["entry"].get("fresh_host") is True


def test_d1712_dead_run_echo_needs_the_runs_own_last_row(
        projects_dir, target, tmp_path, monkeypatch):
    """A dead run's echo is the transcript ending on a row the run's own log
    streamed; a row it never named (a terminal that resumed the chat inside
    the clock's slack) is somebody's live turn, never an echo (CodeRabbit
    #3062)."""
    from types import SimpleNamespace

    run = tmp_path / "run-dead"
    run.mkdir()
    out = run / "out.jsonl"
    out.write_text(json.dumps({"type": "assistant", "uuid": f"{SID}-1"}) + "\n")
    fake = SimpleNamespace(
        _session_task_registry=lambda file, sid: ({}, "", str(run)),
        _died_mid_turn=lambda run_dir: "claude stopped unexpectedly")
    monkeypatch.setattr(schedule._pq(), "agent_module", lambda: fake)
    path = _write(projects_dir, [_user("dont we have query sql?", -20),
                                 _tool_call(-10)], cwd=str(target))
    now = time.time()
    os.utime(path, (now, now))
    os.utime(out, (now, now))
    assert schedule._dead_run_echo(SID, str(target)) is True
    _write(projects_dir, [_user("dont we have query sql?", -20),
                          _tool_call(-10), _user("from the terminal", -1)],
           cwd=str(target))
    os.utime(path, (now + 1, now + 1))
    assert schedule._dead_run_echo(SID, str(target)) is False


def test_d1712_no_run_on_file_is_no_dead_run_echo(projects_dir, target):
    """Nothing the agent ran for this session: never an echo."""
    _write(projects_dir, [_user("hello", -20)], cwd=str(target))
    assert schedule._dead_run_echo(SID, str(target)) is False
    assert schedule._dead_run_echo("", str(target)) is False
