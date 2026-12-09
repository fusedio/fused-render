"""`unqueue`: ↑ on a queued line takes it back before the run reads it.

An entry the host has not drained is removed from `inbox/`; one already on the
CLI's stdin is dropped with a `cancel_async_message` control request, and its
`inbox/done/` entry goes only when the CLI says it was still queued.
"""
import importlib.util
import json
import os

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")


def _load_agent():
    path = os.path.join(AGENT_DIR, "agent.py")
    spec = importlib.util.spec_from_file_location("claude_agent", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def agent(tmp_path, monkeypatch):
    mod = _load_agent()
    runs = tmp_path / "runs"
    runs.mkdir()
    monkeypatch.setattr(mod, "RUNS", str(runs))
    return mod


def _run(agent, run_id="run-1"):
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(run_dir)
    return run_id, run_dir


def _drain(run_dir):
    """What `session_host._drain_inbox` does to every entry it ships."""
    inbox = os.path.join(run_dir, "inbox")
    done = os.path.join(inbox, "done")
    os.makedirs(done, exist_ok=True)
    for name in os.listdir(inbox):
        if name.endswith(".json"):
            os.replace(os.path.join(inbox, name), os.path.join(done, name))


def _json_names(folder):
    try:
        return sorted(n for n in os.listdir(folder) if n.endswith(".json"))
    except FileNotFoundError:
        return []


def _live_claude(agent, monkeypatch, answer):
    sent = []
    monkeypatch.setattr(agent, "_host_alive", lambda run_dir: True)
    monkeypatch.setattr(agent, "_run_backend", lambda run_dir: "claude")

    def fake_write(run_dir, subtype, **fields):
        sent.append(dict(fields, subtype=subtype))
        return "req-1"

    monkeypatch.setattr(agent, "_write_control_request", fake_write)
    monkeypatch.setattr(agent, "_await_control_response",
                        lambda *a, **k: answer)
    return sent


def test_an_undrained_line_is_removed_and_its_typed_words_come_back(agent):
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "fix it\n\n<hint/>", "line-uuid-1",
                             typed="fix it")
    agent._write_inbox_entry(run_dir, "and this", "line-uuid-2")

    assert agent.main(action="unqueue", run_id=run_id,
                      client_uuid="line-uuid-1") == {
        "cancelled": True, "text": "fix it"}
    left = [agent._inbox_entry(os.path.join(run_dir, "inbox", n), n)["uuid"]
            for n in _json_names(os.path.join(run_dir, "inbox"))]
    assert left == ["line-uuid-2"]


def test_a_drained_line_is_cancelled_in_the_cli_and_leaves_done(
        agent, monkeypatch):
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "later", "line-uuid-1")
    _drain(run_dir)
    sent = _live_claude(agent, monkeypatch, {"cancelled": True})

    assert agent._unqueue(run_id, "line-uuid-1") == {
        "cancelled": True, "text": "later"}
    assert sent == [{"subtype": "cancel_async_message",
                     "message_uuid": "line-uuid-1"}]
    assert _json_names(os.path.join(run_dir, "inbox", "done")) == []


def test_a_line_the_cli_already_took_stays_listed(agent, monkeypatch):
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "later", "line-uuid-1")
    _drain(run_dir)
    _live_claude(agent, monkeypatch, {"cancelled": False})

    assert agent._unqueue(run_id, "line-uuid-1") == {"cancelled": False}
    assert len(_json_names(os.path.join(run_dir, "inbox", "done"))) == 1


def test_a_drained_line_without_a_live_claude_host_is_not_cancelled(
        agent, monkeypatch):
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "later", "line-uuid-1")
    _drain(run_dir)
    monkeypatch.setattr(agent, "_host_alive", lambda run_dir: False)

    assert agent._unqueue(run_id, "line-uuid-1") == {"cancelled": False}
    assert len(_json_names(os.path.join(run_dir, "inbox", "done"))) == 1


def test_an_unknown_uuid_or_run_is_refused(agent):
    run_id, _run_dir = _run(agent)
    assert agent._unqueue(run_id, "nobody-uuid-1") == {"cancelled": False}
    assert agent._unqueue(run_id, "") == {"error": "missing message uuid"}
    assert agent._unqueue("no-such-run", "line-uuid-1") == {
        "error": "no such run"}
