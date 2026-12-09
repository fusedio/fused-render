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


def _load_host():
    path = os.path.join(AGENT_DIR, "session_host.py")
    spec = importlib.util.spec_from_file_location("claude_session_host_unq", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Stdin:
    def __init__(self, on_write=None):
        self.data = b""
        self.on_write = on_write

    def write(self, data):
        if self.on_write:
            self.on_write()
        self.data += data

    def flush(self):
        pass


def test_a_line_taken_back_before_the_drain_never_reaches_the_cli(agent):
    host = _load_host()
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "later", "line-uuid-1")

    assert agent._unqueue(run_id, "line-uuid-1")["cancelled"] is True
    stdin = _Stdin()
    host._drain_inbox(agent, run_dir, stdin)
    assert stdin.data == b""


def test_a_drain_mid_write_owns_the_line_so_unqueue_asks_the_cli(
        agent, monkeypatch):
    """The host claims the entry (renames it into `done/`) before writing it,
    so an unqueue that lands while the bytes are going out finds it drained
    and asks the CLI instead of reporting a line the CLI is about to read as
    taken back."""
    host = _load_host()
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "later", "line-uuid-1")
    sent = _live_claude(agent, monkeypatch, {"cancelled": False})
    seen = []
    stdin = _Stdin(on_write=lambda: seen.append(
        agent._unqueue(run_id, "line-uuid-1")))

    host._drain_inbox(agent, run_dir, stdin)
    assert b"later" in stdin.data
    assert seen == [{"cancelled": False}]
    assert [s["subtype"] for s in sent] == ["cancel_async_message"]


def test_a_taken_back_line_stops_holding_the_echo_gate(agent):
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "one", "line-uuid-1")
    agent._write_inbox_entry(run_dir, "two", "line-uuid-2")
    gate = os.path.join(run_dir, "pending_echo")
    with open(gate, "w", encoding="utf-8") as fh:
        fh.write("10\n20\n")

    agent._unqueue(run_id, "line-uuid-2")
    # A send landing meanwhile appends; the take-back never rewrites the file.
    with open(gate, "a", encoding="utf-8") as fh:
        fh.write("30\n")
    agent._unqueue(run_id, "line-uuid-1")
    with open(gate, encoding="utf-8") as fh:
        assert fh.read().split() == ["10", "20", "x", "30", "x"]


@pytest.mark.parametrize("backend", ["codex", "copilot", "gemini", "cursor",
                                     "opencode"])
def test_other_hosts_claim_an_entry_before_sending_it(agent, backend):
    """Every host renames an entry into `done/` before sending it, so an
    unqueue that removes it from `inbox/` first means it is never sent, and
    one that lands mid-send finds it drained (not cancelled)."""
    import threading
    path = os.path.join(AGENT_DIR, f"{backend}_host.py")
    spec = importlib.util.spec_from_file_location(f"unq_{backend}_host", path)
    host_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host_mod)
    run_id, run_dir = _run(agent)
    agent._write_inbox_entry(run_dir, "gone", "line-uuid-1")
    agent._write_inbox_entry(run_dir, "kept", "line-uuid-2")
    assert agent._unqueue(run_id, "line-uuid-1")["cancelled"] is True

    sent, seen = [], []

    class Fake:
        lock = threading.Lock()
        turn_open = False
        _user_text = staticmethod(host_mod._Host._user_text)

        def send_prompt(self, text, uuid):
            seen.append(agent._unqueue(run_id, uuid))
            sent.append(text)

    fake = Fake()
    fake.run_dir = run_dir
    host_mod._Host.drain_inbox(fake)
    assert sent == ["kept"]
    assert seen == [{"cancelled": False}]
