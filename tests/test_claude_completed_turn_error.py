"""A finished turn flagged `is_error` reports its `errors`, not its reply.

Claude Code marks a turn the model completed normally as `is_error: true` when
auto mode could not check some tool calls (`errors` carries
`... [auto_mode_unchecked]`). The row's `result` is then the whole reply, which
the chat already draws, so `_poll` must not hand it back as the failure.
"""
import importlib.util
import json
import os

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")
UNCHECKED = ("Auto mode could not check some actions Claude tried, so they "
             "did not run: Bash (2 calls). To run them, try again or use "
             "another permission mode. [auto_mode_unchecked]")


@pytest.fixture
def agent():
    path = os.path.join(AGENT_DIR, "agent.py")
    spec = importlib.util.spec_from_file_location("completed_turn_agent", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def run_dir(tmp_path):
    d = tmp_path / "runs" / "run"
    (d / "perm").mkdir(parents=True)
    (d / "appstate").mkdir(parents=True)
    return d


def _poll(agent, run_dir, rows):
    agent.RUNS = str(run_dir.parent)
    agent._alive = lambda _run_dir: False
    body = "".join(json.dumps(r) + "\n" for r in rows)
    (run_dir / "out.jsonl").write_text(body, encoding="utf-8")
    return agent._poll("run")


def _reply(text):
    return {"type": "assistant", "session_id": "s", "message": {
        "role": "assistant", "content": [{"type": "text", "text": text}]}}


def test_completed_turn_reports_its_errors_not_its_reply(agent, run_dir):
    reply = "The 502s come from the reader."
    data = _poll(agent, run_dir, [
        _reply(reply),
        {"type": "result", "subtype": "success", "is_error": True,
         "terminal_reason": "completed", "stop_reason": "end_turn",
         "result": reply, "errors": [UNCHECKED], "session_id": "s"},
    ])
    assert data["error"] == UNCHECKED.removesuffix(" [auto_mode_unchecked]")
    assert reply not in data["error"]


def test_limit_hit_still_reports_its_result(agent, run_dir):
    text = "You've hit your session limit · resets 1pm"
    data = _poll(agent, run_dir, [
        {"type": "result", "subtype": "success", "is_error": True,
         "terminal_reason": "api_error", "stop_reason": "stop_sequence",
         "result": text, "errors": [], "session_id": "s"},
    ])
    assert text in data["error"]


UNCHECKED_ROW = {"type": "result", "subtype": "success", "is_error": True,
                 "terminal_reason": "completed", "result": "Done: the whole reply.",
                 "errors": [UNCHECKED]}


def test_bot_engine_error_text_is_errors_for_completed_turn():
    from fused_render.bots import agent_engine
    said = agent_engine._result_error(UNCHECKED_ROW)
    assert "Auto mode could not check" in said
    assert "[auto_mode_unchecked]" not in said
    assert "whole reply" not in said
    limit = {"type": "result", "subtype": "success", "is_error": True,
             "terminal_reason": "api_error", "result": "You've hit your session limit",
             "errors": []}
    assert agent_engine._result_error(limit) == "You've hit your session limit"


def test_oneshot_error_text_is_errors_for_completed_turn():
    from fused_render.server import ai
    payload, err = ai._ai_result_payload(dict(UNCHECKED_ROW), "sonnet")
    assert payload is None
    assert "Auto mode could not check" in err
    assert "whole reply" not in err
