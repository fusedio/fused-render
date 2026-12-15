"""A `result` followed only by the CLI's bookkeeping rows is a finished turn.

Seen live on Claude Code 2.1.296: a turn that ran background work ends as
`post_turn_summary`, `result`, `task_summary`, and a backgrounded monitor's
`task_updated` / `background_tasks_changed` rows keep landing after the
reply. `_poll` used to read anything after `result` as the run waking for
another turn, so such a run never reported `done`; `_turn_state` had the same
rule and kept the host's reap loop thinking the turn was open.
"""
import json
import os

import pytest

from fused_render.claude_agent import agent


def _rows(*rows):
    return "".join(json.dumps(r) + "\n" for r in rows)


RESULT = {"type": "result", "subtype": "success", "session_id": "s1",
          "result": "all done", "duration_ms": 10}


@pytest.mark.parametrize("trailer", [
    {"type": "system", "subtype": "task_summary", "detail": None},
    {"type": "system", "subtype": "task_updated", "task_id": "t1",
     "patch": {"status": "completed"}},
    {"type": "system", "subtype": "background_tasks_changed", "tasks": []},
    {"type": "system", "subtype": "commands_changed", "commands": []},
    {"type": "system", "subtype": "task_progress", "task_id": "t1",
     "description": "x", "usage": {"total_tokens": 1, "tool_uses": 0,
                                   "duration_ms": 5}},
    # The CLI's receipt for a stdin line that carried a uuid (PR #1778): its
    # `completed` frame lands right after the `result` that answered the line.
    {"type": "command_lifecycle", "command_uuid": "u-1", "state": "completed",
     "uuid": "row-1", "session_id": "s1"},
    # A background subagent's permission ping (CLI 2.1.3xx, 2026-12-04).
    {"type": "system", "subtype": "permission_check_status",
     "tool_use_id": "toolu_x", "agent_id": "a1", "status": "checking"},
])
def test_turn_state_closes_on_bookkeeping_after_result(tmp_path, trailer):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "out.jsonl").write_text(_rows(
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "hi"}]}},
        RESULT, trailer))
    turn_open, _pending = agent._turn_state(str(run_dir))
    assert turn_open is False


def test_turn_state_still_opens_on_a_real_wake(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "out.jsonl").write_text(_rows(
        RESULT, {"type": "system", "subtype": "init", "session_id": "s1"}))
    turn_open, _pending = agent._turn_state(str(run_dir))
    assert turn_open is True


def test_background_tasks_changed_after_result_still_counts_pending(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "out.jsonl").write_text(_rows(
        RESULT, {"type": "system", "subtype": "background_tasks_changed",
                 "tasks": [{"task_id": "m1", "description": "monitor"}]}))
    turn_open, pending = agent._turn_state(str(run_dir))
    assert turn_open is False
    assert pending is True


def test_poll_reports_done_with_task_summary_after_result(tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "RUNS", str(tmp_path))
    run_id = "20261013-000000-abcdef"
    run_dir = tmp_path / run_id
    run_dir.mkdir()
    (run_dir / "meta.json").write_text(json.dumps(
        {"file": str(tmp_path), "message": "hi", "resumed_from": "",
         "mode": "prompt", "session_id": "s1"}))
    (run_dir / "out.jsonl").write_text(_rows(
        {"type": "system", "subtype": "init", "session_id": "s1"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "all done"}]}},
        {"type": "system", "subtype": "post_turn_summary"},
        RESULT,
        {"type": "system", "subtype": "task_summary", "detail": None}))
    # Keep the process "alive" so `done` depends on the turn-state rule and
    # not on liveness (a missing pid file would force it either way).
    monkeypatch.setattr(agent, "_alive", lambda _run_dir: True)
    out = agent._poll(run_id, str(tmp_path))
    assert out["done"] is True
    assert out["error"] == ""
    assert os.path.exists(run_dir / "out.jsonl")


@pytest.mark.parametrize("notification_status", ["stopped", "killed"])
def test_turn_state_closes_on_a_stopped_jobs_notification(
        tmp_path, notification_status):
    """Stop job on an idle run: the CLI writes the note and never wakes the
    model (seen live 2026-10-18). The turn is over, and the host may reap."""
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "out.jsonl").write_text(_rows(
        RESULT,
        {"type": "system", "subtype": "task_updated", "task_id": "t1",
         "patch": {"status": "killed"}},
        {"type": "system", "subtype": "task_notification", "task_id": "t1",
         "status": notification_status, "summary": "Sleep for 10 minutes"},
        {"type": "system", "subtype": "background_tasks_changed", "tasks": []},
        {"type": "control_response", "response": {"subtype": "success"}},
        {"type": "system", "subtype": "commands_changed", "commands": []}))
    turn_open, pending = agent._turn_state(str(run_dir))
    assert (turn_open, pending) == (False, False)


def test_turn_state_still_opens_on_a_completed_jobs_notification(tmp_path):
    """A finished job's note is the start of the wake that follows it."""
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "out.jsonl").write_text(_rows(
        RESULT,
        {"type": "system", "subtype": "task_notification", "task_id": "t1",
         "status": "completed", "summary": "Build finished"}))
    turn_open, _pending = agent._turn_state(str(run_dir))
    assert turn_open is True


def test_poll_reports_done_with_command_lifecycle_after_result(tmp_path, monkeypatch):
    """Seen 2026-10-20, the day `_write_inbox_entry` started stamping a uuid:
    a reload of a finished chat re-attached to a turn the poll still called
    live and drew the prompt a second time, because the three
    `command_lifecycle` frames after `result` read as the run waking up."""
    monkeypatch.setattr(agent, "RUNS", str(tmp_path))
    run_id = "20261020-000000-abcdef"
    run_dir = tmp_path / run_id
    run_dir.mkdir()
    (run_dir / "meta.json").write_text(json.dumps(
        {"file": str(tmp_path), "message": "hi", "resumed_from": "",
         "mode": "prompt", "session_id": "s1"}))
    (run_dir / "out.jsonl").write_text(_rows(
        {"type": "system", "subtype": "init", "session_id": "s1"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "DONE"}]}},
        RESULT,
        {"type": "command_lifecycle", "command_uuid": "u-1", "state": "completed"},
        {"type": "command_lifecycle", "command_uuid": "u-2", "state": "completed"}))
    monkeypatch.setattr(agent, "_alive", lambda _run_dir: True)
    out = agent._poll(run_id, str(tmp_path))
    assert out["done"] is True
    assert out["error"] == ""
    turn_open, _pending = agent._turn_state(str(run_dir))
    assert turn_open is False


# A BACKGROUND AGENT STARTED IN AN EARLIER RUN keeps talking after this run's
# `result` (Akshil, 2026-12-04, T771: a Retry-now turn continued an agent over
# SendMessage; its rows carry `parent_tool_use_id` and its permission pings
# `agent_id`). None of that is the main thread opening a turn, so the poll
# must say `done` — or the scheduled entry never gets its verdict and the
# task reads In Progress for good.
SUBAGENT_AFTER_RESULT = (
    {"type": "assistant", "parent_tool_use_id": "toolu_bg",
     "message": {"content": [{"type": "thinking", "thinking": ""}]}},
    {"type": "system", "subtype": "permission_check_status",
     "tool_use_id": "toolu_y", "agent_id": "a1", "status": "checking"},
    {"type": "user", "parent_tool_use_id": "toolu_bg",
     "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_y",
                              "content": "ok"}]}},
)


def test_poll_reports_done_while_a_background_agent_writes_after_result(
        tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "RUNS", str(tmp_path))
    run_id = "20261204-000000-abcdef"
    run_dir = tmp_path / run_id
    run_dir.mkdir()
    (run_dir / "meta.json").write_text(json.dumps(
        {"file": str(tmp_path), "message": "hi", "resumed_from": "",
         "mode": "prompt", "session_id": "s1"}))
    (run_dir / "out.jsonl").write_text(_rows(
        {"type": "system", "subtype": "init", "session_id": "s1"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "all done"}]}},
        RESULT, *SUBAGENT_AFTER_RESULT))
    monkeypatch.setattr(agent, "_alive", lambda _run_dir: True)
    out = agent._poll(run_id, str(tmp_path))
    assert out["done"] is True
    assert out["error"] == ""
    turn_open, _pending = agent._turn_state(str(run_dir))
    assert turn_open is False


def test_poll_still_reopens_when_the_main_thread_wakes_after_a_subagent(
        tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "RUNS", str(tmp_path))
    run_id = "20261204-000001-abcdef"
    run_dir = tmp_path / run_id
    run_dir.mkdir()
    (run_dir / "meta.json").write_text(json.dumps(
        {"file": str(tmp_path), "message": "hi", "resumed_from": "",
         "mode": "prompt", "session_id": "s1"}))
    (run_dir / "out.jsonl").write_text(_rows(
        {"type": "system", "subtype": "init", "session_id": "s1"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "all done"}]}},
        RESULT, *SUBAGENT_AFTER_RESULT,
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "the agent finished"}]}}))
    monkeypatch.setattr(agent, "_alive", lambda _run_dir: True)
    assert agent._poll(run_id, str(tmp_path))["done"] is False
