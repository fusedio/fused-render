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
    sessions_mod._HEAD_CACHE.clear()
    schedule._events.clear()
    schedule._watched.clear()
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)
    # No session reads as mid-turn: every transcript here is minutes old.
    monkeypatch.setattr(schedule, "_session_live",
                        lambda session, now, seen=None: False)
    # …and the agent's live-run registry holds no run of it.
    monkeypatch.setattr(schedule, "_run_live", lambda session, target: False)
    yield
    tasks_mod.reset_cache()
    sessions_mod._HEAD_CACHE.clear()
    schedule._events.clear()
    schedule._watched.clear()


@pytest.fixture()
def spawned(monkeypatch):
    calls = []

    def fake_spawn(target, prompt, permission_mode, session_id="", **kw):
        calls.append({"message": prompt, "session_id": session_id,
                      "target": target})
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
    records = [_user("wire up the chart", -900), _limit(-890)]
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
    schedule._update(body["entry"]["id"], state=schedule.SENT, turn="failed",
                     turn_at=_iso(-60), claude_session_id=SID)
    records += [_user(schedule.COMEBACK_PROMPT, -120), _limit(-110)]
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
    _write(projects_dir, [_user("wire up the chart", -900), _limit(-890)],
           cwd=str(target))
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
    records = [_user("wire up the chart", -900), _limit_far(-890)]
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
