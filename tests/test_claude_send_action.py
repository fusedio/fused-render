"""action=send: hand a follow-up to a live session's own inbox.

`_live_host` and `_send` are the pair Task 6's page will call before ever
falling back to `action=start` — this drives them against the same real
process tree `test_claude_session_host.py` does (a genuine `_start`, a real
session host, a stub `claude` binary), because the whole point of `_send` is
that the message it writes reaches an ALREADY-RUNNING process, not a mock.
"""
import importlib.util
import json
import os
import sys
import time

import pytest

from _claude_stub_cli import write_stub_cli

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


_STUB = '''#!{python}
import json
import sys


def send(row):
    sys.stdout.write(json.dumps(row) + "\\n")
    sys.stdout.flush()

# The real CLI answers with the id it was STARTED with (`--session-id`), and
# `_run_own_session` reads that answer off the head of out.jsonl ahead of
# meta.json. A stub that invents its own id makes the two disagree by a race.
sid = "sess-stub"
for flag in ("--session-id", "--resume"):
    if flag in sys.argv:
        sid = sys.argv[sys.argv.index(flag) + 1]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    row = json.loads(line)
    text = row["message"]["content"][0]["text"]
    send({{"type": "echo", "text": text}})
    send({{"type": "result", "session_id": sid, "result": "ok"}})
'''


@pytest.fixture()
def stub_cli(tmp_path):
    return write_stub_cli(tmp_path / "bin", _STUB.format(python=sys.executable))


@pytest.fixture()
def target(tmp_path):
    f = tmp_path / "notes.txt"
    f.write_text("hello")
    return str(f)


def _out_rows(run_dir):
    path = os.path.join(run_dir, "out.jsonl")
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return []
    rows = []
    for line in lines:
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def _wait_for(predicate, timeout=10.0, interval=0.05):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def _host_alive(agent, run_dir):
    """What `_send`'s own guard reads: a parsable host.json whose pid lives."""
    try:
        with open(os.path.join(run_dir, "host.json"), encoding="utf-8") as fh:
            host = json.load(fh)
    except (OSError, ValueError):
        return False
    return isinstance(host, dict) and agent._pid_alive(str(host.get("pid") or ""))


def _start(agent, monkeypatch, stub_cli, target, message="m1", read_dirs=None,
           **extra_env):
    monkeypatch.setenv("FUSED_RENDER_CLAUDE_BIN", stub_cli)
    for k, v in extra_env.items():
        monkeypatch.setenv(k, v)
    res = agent._start(target, message, "", "", "", has_pane=False,
                       extra_read_dirs=read_dirs or [])
    assert "run_id" in res, res
    return res["run_id"], os.path.join(agent.RUNS, res["run_id"])


def test_live_host_matches_a_running_session(agent, monkeypatch, stub_cli, target):
    run_id, run_dir = _start(agent, monkeypatch, stub_cli, target)
    assert _wait_for(lambda: agent._host_alive(run_dir))
    assert agent._live_host(target) == {"run_id": run_id}


def test_live_host_ignores_a_dead_session(agent, tmp_path):
    target = tmp_path / "orphan.txt"
    target.write_text("x")
    run_dir = os.path.join(agent.RUNS, "20260901-120000-aaa")
    os.makedirs(run_dir)
    with open(os.path.join(run_dir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump({"file": str(target), "message": "hi", "mode": "prompt"}, f)
    # No host.json at all: nothing here ever spawned a host, or one already
    # reaped and removed it — either way, nothing to send into.
    assert agent._live_host(str(target)) == {"run_id": ""}


def test_send_writes_an_inbox_entry_the_stub_echoes(agent, monkeypatch, stub_cli,
                                                      target):
    run_id, run_dir = _start(agent, monkeypatch, stub_cli, target, message="first")
    assert _wait_for(lambda: agent._host_alive(run_dir))

    result = agent._send(run_id, "second", "")
    assert result == {"sent": True}

    def both_echoed():
        texts = [r["text"] for r in _out_rows(run_dir) if r.get("type") == "echo"]
        return texts == ["first", "second"]

    assert _wait_for(both_echoed), _out_rows(run_dir)


def test_send_with_an_ungranted_dir_ends_the_session_and_asks_for_a_respawn(
        agent, monkeypatch, stub_cli, target, tmp_path):
    run_id, run_dir = _start(agent, monkeypatch, stub_cli, target, message="first")
    assert _wait_for(lambda: agent._host_alive(run_dir))

    new_dir = tmp_path / "attachment"
    new_dir.mkdir()
    result = agent._send(run_id, "second", json.dumps([str(new_dir)]))
    assert result == {"respawn": True}
    # `_cancel`'s own marker — this IS the same tree-kill `action=cancel` uses.
    assert os.path.exists(os.path.join(run_dir, "cancelled"))
    assert _wait_for(lambda: not agent._alive(run_dir))


def test_send_against_a_dead_run_id_errors_instead_of_writing(agent, tmp_path):
    run_dir = os.path.join(agent.RUNS, "20260901-130000-bbb")
    os.makedirs(run_dir)
    result = agent._send("20260901-130000-bbb", "hello", "")
    assert "error" in result
    assert not os.path.isdir(os.path.join(run_dir, "inbox"))


# ---- what the run was launched with, recorded (Akshil, 2026-09-18) ----------
#
# Every surface asks "which model is this chat on?" and the only complete answer
# is the one the app writes down itself: Claude Code's transcript records the
# model on every assistant row but the effort only sometimes, and neither exists
# in the seconds between a chat getting an id and its first row landing. So the
# two places that KNOW — the spawn and the send — record it
# (`tasks_store.session_settings`, read back by `_defaults`).


@pytest.fixture()
def home(tmp_path, monkeypatch):
    """This test's own `~/.fused-render`, so the record written below is this
    test's and not the suite's shared one."""
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    return tmp_path / "home"


def test_a_spawn_records_what_it_launched_with(agent, monkeypatch, stub_cli,
                                               target, home):
    """Keyed on the session `_start` MINTED, which is the conversation the turn
    happens in — and which exists before the CLI has written a byte."""
    monkeypatch.setenv("FUSED_RENDER_CLAUDE_BIN", stub_cli)
    res = agent._start(target, "first", "", "haiku", "low", has_pane=False)
    assert agent._session_settings(res["session_id"]) == ("haiku", "low")


def test_a_spawn_that_never_happens_records_nothing(agent, monkeypatch,
                                                     stub_cli, target, home):
    """The record is written AFTER the host is up. A Popen that raises leaves
    no conversation to have a record about — and a record left behind would
    answer the next chat handed the same id."""
    monkeypatch.setenv("FUSED_RENDER_CLAUDE_BIN", stub_cli)

    def boom(*a, **k):
        raise OSError("no host for you")
    monkeypatch.setattr(agent.subprocess, "Popen", boom)
    with pytest.raises(OSError):
        agent._start(target, "first", "", "haiku", "low", has_pane=False)
    state_path = agent._state_file(*agent.SESSION_SETTINGS)
    if os.path.exists(state_path):
        with open(state_path, encoding="utf-8") as fh:
            assert json.load(fh) == {}, "a chat that never ran has no record"


def test_a_resume_records_against_the_conversation_it_resumed(
        agent, monkeypatch, stub_cli, target, home):
    """A resume names the chat instead of minting one; the record belongs to
    that same chat."""
    monkeypatch.setenv("FUSED_RENDER_CLAUDE_BIN", stub_cli)
    agent._start(target, "again", "sess-old", "opus", "max", has_pane=False)
    assert agent._session_settings("sess-old") == ("opus", "max")


def test_a_pill_moved_mid_session_is_recorded_by_the_send(
        agent, monkeypatch, stub_cli, target, home):
    """The model the CLI accepts CHANGED mid-session (a `set_model` control
    request), so the turn never passes through `_start` — and without this write
    the change would reach the CLI and leave no trace any surface could read
    back."""
    run_id, run_dir = _start(agent, monkeypatch, stub_cli, target, message="first")
    assert _wait_for(lambda: agent._host_alive(run_dir))

    assert agent._send(run_id, "second", "", "opus", "") == {"sent": True}
    # THE CONVERSATION THE RUN IS IN, resolved the way `_send` resolves it —
    # and the stub echoes the id it was started with, as the real CLI does, so
    # every reader of this run agrees on it whatever is at the head of
    # out.jsonl when they look.
    with open(os.path.join(run_dir, "meta.json"), encoding="utf-8") as fh:
        meta = json.load(fh)
    own = agent._run_own_session(run_dir, meta)
    assert own, "the run must know which conversation it is in"
    assert agent._session_settings(own) == ("opus", "")


def test_a_send_that_asks_for_a_respawn_records_nothing_yet(
        agent, monkeypatch, stub_cli, target, home):
    """An effort change cannot be applied to a live host — there is no control
    request for it — so the session ends and the CALLER re-sends through
    `_start`, which is what records the new value. Recording it here would claim
    a run that has not happened."""
    monkeypatch.setenv("FUSED_RENDER_CLAUDE_BIN", stub_cli)
    res = agent._start(target, "first", "", "haiku", "low", has_pane=False)
    run_dir = os.path.join(agent.RUNS, res["run_id"])
    # `_send` wants a LIVE host — host.json parsed and its pid alive — not
    # merely the file: a half-written one answered "no live session" once.
    assert _wait_for(lambda: _host_alive(agent, run_dir))

    assert agent._send(res["run_id"], "second", "", "haiku", "max") \
        == {"respawn": True}
    assert agent._session_settings(res["session_id"]) == ("haiku", "low")

    # …and the respawn the caller makes is what moves it.
    again = agent._start(target, "second", res["session_id"], "haiku", "max",
                         has_pane=False)
    assert again["session_id"] == res["session_id"]
    assert agent._session_settings(res["session_id"]) == ("haiku", "max")


def test_a_send_into_a_run_still_starting_waits_for_its_host(agent, tmp_path):
    """queue-drops, 2026-12-04: `_start` answers before the host has written
    `host.json`, and a follow-up typed in that gap was refused "no live
    session". While the run is still STARTING (no host.json, nothing in
    out.jsonl, the recorded process alive) `_send` waits for the host."""
    import threading

    run_id = "20261204-000000-abcdef"
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(os.path.join(run_dir, "inbox"))
    # No out.jsonl yet: the host has not even opened it (the gap measured live).
    with open(os.path.join(run_dir, "pid"), "w") as fh:
        fh.write(str(os.getpid()))
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"backend": "claude"}, fh)

    def host_arrives():
        time.sleep(0.4)
        with open(os.path.join(run_dir, "host.json"), "w") as fh:
            json.dump({"pid": os.getpid(), "session_id": "s", "model": "", "effort": "",
                       "read_dirs": [], "mode": "default"}, fh)

    t = threading.Thread(target=host_arrives)
    t.start()
    try:
        res = agent._send(run_id, "typed right after the first message")
    finally:
        t.join()
    assert res.get("sent") is True, res


def test_a_send_into_a_host_that_already_ran_and_left_is_refused_at_once(agent):
    run_id = "20261204-000001-abcdef"
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(os.path.join(run_dir, "inbox"))
    with open(os.path.join(run_dir, "out.jsonl"), "w") as fh:
        fh.write('{"type": "result"}\n')
    with open(os.path.join(run_dir, "pid"), "w") as fh:
        fh.write(str(os.getpid()))
    started = time.monotonic()
    res = agent._send(run_id, "after the reap")
    assert res == {"error": "no live session"}
    assert time.monotonic() - started < 2.0


def test_a_send_waits_for_host_json_after_the_cli_already_wrote_rows(agent):
    """The CLI writes its first rows at spawn, before the host writes
    `host.json`: rows in out.jsonl alone must not read as "ran and left"."""
    import threading

    run_id = "20261204-000002-abcdef"
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(os.path.join(run_dir, "inbox"))
    with open(os.path.join(run_dir, "out.jsonl"), "w") as fh:
        fh.write('{"type": "system", "subtype": "init"}\n')
    with open(os.path.join(run_dir, "pid"), "w") as fh:
        fh.write(str(os.getpid()))
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"backend": "claude"}, fh)

    def host_arrives():
        time.sleep(0.3)
        with open(os.path.join(run_dir, "host.json"), "w") as fh:
            json.dump({"pid": os.getpid(), "session_id": "s", "model": "", "effort": "",
                       "read_dirs": [], "mode": "default"}, fh)

    t = threading.Thread(target=host_arrives)
    t.start()
    try:
        res = agent._send(run_id, "typed while the CLI is already talking")
    finally:
        t.join()
    assert res.get("sent") is True, res
