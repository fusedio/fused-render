"""A tool call the CLI's auto-mode classifier refused, approved after the fact:
detection on the segment, the `allow_denied` action, the one-shot PreToolUse
hook that honours it, and the `--settings` composition that wires the hook in.
"""
import importlib.util
import json
import os
import shlex
import subprocess
import sys
import time

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")
SERVER = os.path.join(AGENT_DIR, "permission_server.py")

DENIAL = ("Permission for this action was denied by the Claude Code auto mode "
          "classifier. Reason: %s. If you have other tasks that don't depend "
          "on this action, continue working on those.")


def _load(name):
    spec = importlib.util.spec_from_file_location(
        "claude_allow_" + name, os.path.join(AGENT_DIR, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def agent(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    # No fused CLI unless a test says so: a run from inside a fused-render
    # session inherits the variable, and with it the fused CLI hook.
    monkeypatch.delenv("FUSED_RENDER_FUSED_CLI_DIR", raising=False)
    mod = _load("agent")
    mod.MODEL_WINDOWS = str(tmp_path / "model-windows.json")
    monkeypatch.setattr(mod, "_claude_bin", lambda: "/bin/claude")
    return mod


@pytest.fixture
def srv():
    return _load("permission_server")


def _call(tool_id, name, tool_input):
    return {"type": "assistant", "message": {"id": "m" + tool_id, "content": [
        {"type": "tool_use", "id": tool_id, "name": name, "input": tool_input}]}}


def _result(tool_id, text, error=True):
    return {"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": tool_id, "content": text,
         "is_error": error}]}}


def _write_run(agent, tmp_path, rows, run_id="run", chat="chat1", resumed=True, file=""):
    """A run of chat `chat` (resumed from it, or its own first run)."""
    run_dir = tmp_path / "runs" / run_id
    os.makedirs(run_dir / "perm", exist_ok=True)
    meta = {"resumed_from": chat} if resumed else {"session_id": chat}
    if file:
        meta["file"] = file
    (run_dir / "meta.json").write_text(json.dumps(meta))
    with open(run_dir / "out.jsonl", "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
    agent.RUNS = str(tmp_path / "runs")
    return run_dir


# ------------------------------------------------------------------ detection

@pytest.mark.parametrize("reason,expected", [
    ("[Production Deploy]", "Production Deploy"),
    ("The server-side auto mode classifier judged this action dangerous "
     "(it gave no explanation)", "The server-side auto mode classifier judged "
     "this action dangerous (it gave no explanation)"),
    ("", ""),
])
def test_classifier_denial_reason(agent, reason, expected):
    assert agent._classifier_denial(DENIAL % reason) == expected


def test_classifier_denial_without_the_tail_reads_to_the_end(agent):
    text = ("Permission for this action was denied by the Claude Code auto mode "
            "classifier. Reason: [Git Destructive]")
    assert agent._classifier_denial(text) == "Git Destructive"


@pytest.mark.parametrize("text", [
    "", None, "Exit code 1\nboom",
    "The user doesn't want to proceed with this tool use.",
    "Note: Permission for this action was denied by the Claude Code auto mode "
    "classifier. Reason: [X].",
])
def test_classifier_denial_ignores_every_other_text(agent, text):
    assert agent._classifier_denial(text) is None


def test_segment_carries_the_denial(agent):
    rows = [_call("t1", "Bash", {"command": "git push --force"}),
            _result("t1", DENIAL % "[Git Destructive]")]
    (seg,) = agent._segments_from_rows(rows)
    assert seg["status"] == "error"
    assert seg["denied"] == {"reason": "Git Destructive"}


def test_segment_without_a_denial_has_no_denied_field(agent):
    rows = [_call("t1", "Bash", {"command": "ls"}), _result("t1", "boom"),
            _call("t2", "Bash", {"command": "ls"}),
            _result("t2", DENIAL % "[X]", error=False)]
    segs = agent._segments_from_rows(rows)
    assert all("denied" not in s for s in segs)


def test_poll_carries_the_denial(agent, tmp_path):
    rows = [{"type": "user", "message": {"role": "user", "content": "go"}},
            _call("t1", "Bash", {"command": "git push --force"}),
            _result("t1", DENIAL % "[Git Destructive]")]
    _write_run(agent, tmp_path, rows)
    agent._alive = lambda _run_dir: True
    polled = agent._poll("run")
    assert [s["denied"] for s in polled["segments"] if s["kind"] == "tool"] == [
        {"reason": "Git Destructive"}]
    # The persisted-transcript reader goes through the same builder.
    (seg,) = agent._segments_from_rows(rows[1:])
    assert seg["denied"] == {"reason": "Git Destructive"}


def test_allowed_ids_mark_the_segment(agent, tmp_path):
    path = agent._chat_allowed_denied_path("chat1")
    os.makedirs(os.path.dirname(path))
    with open(path, "w") as fh:
        json.dump(["t1"], fh)
    segs = [{"kind": "tool", "id": "t1", "denied": {"reason": "x"}},
            {"kind": "tool", "id": "t2", "denied": {"reason": "y"}}]
    agent._annotate_allowed(segs, "chat1")
    assert segs[0]["denied"].get("allowed") is True
    assert "allowed" not in segs[1]["denied"]


# -------------------------------------------------------------- allow action

def _store(agent, kind, chat="chat1"):
    import pathlib
    return pathlib.Path(agent._state_file("claude-sessions", kind, chat + ".json"))


def test_allow_denied_reads_the_call_server_side_and_answers_the_message(
        agent, tmp_path):
    run_dir = _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "git push --force origin main",
                             "description": "push", "timeout": 5}),
        _result("t1", DENIAL % "[Git Destructive]")])
    res = agent._allow_denied("chat1", "t1")
    assert res["allowed"] == "t1"
    (entry,) = json.loads(_store(agent, 'allow-once').read_text())
    assert entry["tool_name"] == "Bash" and entry["tool_use_id"] == "t1"
    assert entry["match_input"] == {"command": "git push --force origin main"}
    assert abs(entry["created"] - time.time()) < 60
    assert json.loads(_store(agent, 'allowed-denied').read_text()) == ["t1"]
    msg = res["message"]
    assert "Bash" in msg and "git push --force origin main" in msg
    assert "exactly the same input" in msg


def test_allow_denied_twice_keeps_one_grant(agent, tmp_path):
    run_dir = _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "ls"}), _result("t1", DENIAL % "[X]")])
    agent._allow_denied("chat1", "t1")
    agent._allow_denied("chat1", "t1")
    assert len(json.loads(_store(agent, 'allow-once').read_text())) == 1
    assert json.loads(_store(agent, 'allowed-denied').read_text()) == ["t1"]


def test_allow_denied_non_bash_matches_the_whole_input_minus_description(
        agent, tmp_path):
    run_dir = _write_run(agent, tmp_path, [
        _call("t1", "WebFetch", {"url": "http://x", "prompt": "p", "description": "d"}),
        _result("t1", DENIAL % "[Exfil]")])
    agent._allow_denied("chat1", "t1")
    (entry,) = json.loads(_store(agent, 'allow-once').read_text())
    assert entry["match_input"] == {"url": "http://x", "prompt": "p"}


@pytest.mark.parametrize("rows", [
    [_call("t1", "Bash", {"command": "ls"}), _result("t1", "Exit code 1")],
    [_call("t1", "Bash", {"command": "ls"}),
     _result("t1", DENIAL % "[X]", error=False)],
    [_call("t1", "Bash", {"command": "ls"})],
    [],
])
def test_allow_denied_refuses_what_the_classifier_did_not_refuse(
        agent, tmp_path, rows):
    run_dir = _write_run(agent, tmp_path, rows)
    assert "error" in agent._allow_denied("chat1", "t1")
    assert "error" in agent._allow_denied("chat1", "nope")
    assert not _store(agent, 'allow-once').exists()


def test_allow_denied_unknown_run_and_empty_id(agent, tmp_path):
    agent.RUNS = str(tmp_path)
    assert "error" in agent._allow_denied("missing", "t1")
    assert "error" in agent._allow_denied("../x", "t1")
    assert "error" in agent._allow_denied("", "t1")


def test_allow_denied_refuses_a_non_claude_run(agent, tmp_path):
    run_dir = _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "ls"}), _result("t1", DENIAL % "[X]")])
    (run_dir / "meta.json").write_text(json.dumps({"backend": "codex", "resumed_from": "chat1"}))
    assert "error" in agent._allow_denied("chat1", "t1")
    assert not _store(agent, 'allow-once').exists()


def test_allow_denied_finds_a_refusal_in_an_earlier_run_of_the_chat(
        agent, tmp_path):
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "rm -rf build"}),
        _result("t1", DENIAL % "[X]")], run_id="a-first", resumed=False)
    _write_run(agent, tmp_path, [_call("t2", "Bash", {"command": "ls"})],
               run_id="b-second")
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "other chat"}),
        _result("t1", DENIAL % "[X]")], run_id="c-other", chat="chat2")
    res = agent._allow_denied("chat1", "t1")
    assert res["allowed"] == "t1" and "rm -rf build" in res["message"]
    (entry,) = json.loads(_store(agent, "allow-once").read_text())
    assert entry["match_input"] == {"command": "rm -rf build"}
    assert "error" in agent._allow_denied("chat1", "t9")


# ---------------------------------------------------------------------- hook

def _run_hook(grants, payload):
    return subprocess.run(
        [sys.executable, "-I", SERVER, "--allow-once-hook=" + str(grants)],
        input=payload if isinstance(payload, str) else json.dumps(payload),
        capture_output=True, text=True, timeout=30)


def _grant(tmp_path, *entries):
    (tmp_path / "allow-once.json").write_text(json.dumps(list(entries)))
    return tmp_path / "allow-once.json"


def _entry(name="Bash", match=None, tid="t1", created=None):
    return {"tool_name": name, "match_input": match or {"command": "make deploy"},
            "tool_use_id": tid, "created": time.time() if created is None else created}


def test_hook_allows_the_matching_call_once_and_consumes_it(tmp_path):
    _grant(tmp_path, _entry(), _entry(match={"command": "other"}, tid="t2"))
    call = {"tool_name": "Bash", "tool_input": {
        "command": "make deploy", "description": "reworded", "timeout": 9}}
    r = _run_hook(tmp_path / "allow-once.json", call)
    assert r.returncode == 0
    out = json.loads(r.stdout)["hookSpecificOutput"]
    assert out["hookEventName"] == "PreToolUse"
    assert out["permissionDecision"] == "allow"
    left = json.loads((tmp_path / "allow-once.json").read_text())
    assert [e["tool_use_id"] for e in left] == ["t2"]
    again = _run_hook(tmp_path / "allow-once.json", call)
    assert again.returncode == 0 and again.stdout == ""


def test_hook_removes_the_file_with_its_last_grant(tmp_path):
    _grant(tmp_path, _entry())
    _run_hook(tmp_path / "allow-once.json", {"tool_name": "Bash", "tool_input": {"command": "make deploy"}})
    assert not (tmp_path / "allow-once.json").exists()


def test_hook_other_tool_matches_the_whole_input_minus_description(tmp_path):
    _grant(tmp_path, _entry("WebFetch", {"url": "http://x", "prompt": "p"}))
    miss = _run_hook(tmp_path / "allow-once.json", {"tool_name": "WebFetch",
                                "tool_input": {"url": "http://y", "prompt": "p"}})
    assert miss.stdout == ""
    wrong_tool = _run_hook(tmp_path / "allow-once.json", {"tool_name": "Bash",
                                      "tool_input": {"url": "http://x", "prompt": "p"}})
    assert wrong_tool.stdout == ""
    hit = _run_hook(tmp_path / "allow-once.json", {"tool_name": "WebFetch", "tool_input": {
        "url": "http://x", "prompt": "p", "description": "d"}})
    assert json.loads(hit.stdout)["hookSpecificOutput"]["permissionDecision"] == "allow"


def test_hook_ignores_an_expired_grant(tmp_path):
    _grant(tmp_path, _entry(created=time.time() - 31 * 60))
    r = _run_hook(tmp_path / "allow-once.json", {"tool_name": "Bash", "tool_input": {"command": "make deploy"}})
    assert r.returncode == 0 and r.stdout == ""


@pytest.mark.parametrize("stdin", ["", "not json", "[]", '{"tool_name": 3}',
                                   '{"tool_input": {}}', "null"])
def test_hook_fails_open_on_malformed_input(tmp_path, stdin):
    _grant(tmp_path, _entry())
    r = _run_hook(tmp_path / "allow-once.json", stdin)
    assert r.returncode == 0 and r.stdout == ""
    assert (tmp_path / "allow-once.json").exists()


@pytest.mark.parametrize("content", ["", "{", '{"a": 1}', "[1, 2]"])
def test_hook_fails_open_on_a_bad_grant_file(tmp_path, content):
    (tmp_path / "allow-once.json").write_text(content)
    r = _run_hook(tmp_path / "allow-once.json", {"tool_name": "Bash", "tool_input": {"command": "x"}})
    assert r.returncode == 0 and r.stdout == ""


def test_hook_without_a_grant_file_is_silent(tmp_path):
    r = _run_hook(tmp_path / "allow-once.json", {"tool_name": "Bash", "tool_input": {"command": "x"}})
    assert r.returncode == 0 and r.stdout == ""


@pytest.mark.skipif(os.name == "nt", reason="POSIX shell guard")
def test_hook_command_skips_python_when_nothing_is_pending(agent, tmp_path):
    cmd = agent._allow_once_hook_cmd(str(tmp_path / "allow-once.json"))
    assert cmd.startswith("[ -s ") and "|| exit 0;" in cmd
    # No grant file: the guard exits before python is looked at.
    r = subprocess.run(["sh", "-c", cmd.replace(shlex.split(cmd.split(";", 1)[1])[0],
                                                "/nonexistent-python")],
                       input="{}", capture_output=True, text=True)
    assert r.returncode == 0 and r.stdout == "" and r.stderr == ""


@pytest.mark.skipif(os.name == "nt", reason="POSIX shell guard")
def test_hook_command_runs_the_hook_when_a_grant_is_pending(agent, tmp_path):
    _grant(tmp_path, _entry())
    r = subprocess.run(["sh", "-c", agent._allow_once_hook_cmd(
        str(tmp_path / "allow-once.json"))],
                       input=json.dumps({"tool_name": "Bash",
                                         "tool_input": {"command": "make deploy"}}),
                       capture_output=True, text=True, timeout=30)
    assert json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"] == "allow"


def test_hook_rewrites_its_store_private(tmp_path):
    path = _grant(tmp_path, _entry(), _entry(match={"command": "other"}, tid="t2"))
    _run_hook(path, {"tool_name": "Bash", "tool_input": {"command": "make deploy"}})
    assert (path.stat().st_mode & 0o777) == 0o600 or os.name == "nt"


def test_hook_leaves_the_store_alone_on_a_miss(tmp_path):
    path = _grant(tmp_path, _entry())
    before = path.read_text()
    _run_hook(path, {"tool_name": "Bash", "tool_input": {"command": "nope"}})
    assert path.read_text() == before


# ------------------------------------------------------------ settings wiring

def _argv(agent, tmp_path, **kw):
    (tmp_path / "rd" / "perm").mkdir(parents=True, exist_ok=True)
    args = dict(run_dir=str(tmp_path / "rd"), pane=False, cli_mode=None,
                session_id="chat1", model="", effort="", extra_read_dirs=[],
                file="/tmp/f")
    args.update(kw)
    return agent._claude_argv(**args)


def _hooks(argv):
    assert argv.count("--settings") == 1
    return json.loads(argv[argv.index("--settings") + 1])["hooks"]["PreToolUse"]


def test_every_chat_gets_the_allow_once_hook(agent, tmp_path):
    (entry,) = _hooks(_argv(agent, tmp_path))
    assert entry["matcher"] == "*"
    (hook,) = entry["hooks"]
    assert hook["type"] == "command"
    assert ("--allow-once-hook=" + agent._chat_allow_once_path("chat1")
            in hook["command"])


def test_a_chat_with_the_fused_cli_gets_its_bash_hook(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_fused_cli_dir", lambda: "/x/fused-bin")
    fused, allow_once = _hooks(_argv(agent, tmp_path))
    assert fused["matcher"] == "Bash"
    assert "--fused-cli-hook" in fused["hooks"][0]["command"]
    assert "--allow-once-hook=" in allow_once["hooks"][0]["command"]
    # A breakout refuses every Bash call, so it gets no fused hook either.
    assert not any("--fused-cli-hook" in h["command"]
                   for e in _hooks(_argv(agent, tmp_path, breakout=True))
                   for h in e["hooks"])


@pytest.mark.parametrize("command", [
    "fused workbench canvas push /a/b --canvas x",
    "fused workbench --env unstable canvas push ~/F/x --canvas x 2>&1 | tail -20",
    "S=/private/tmp/x; fused workbench canvas push $S/iso --canvas iso",
    "cd /a/b && fused workbench canvas validate .",
    "FUSED_ENV=unstable fused workbench canvas list | grep -i hex | head -n 5",
    'fused a; echo "exit=$?"',
    "fused a 2>/dev/null || echo failed",
    'D="/a b/c"; cd "$D" && fused x 2>&1 | tail -n 30;',
])
def test_the_fused_hook_allows_the_shapes_an_agent_writes(srv, command):
    assert srv._fused_command_ok(command)


@pytest.mark.parametrize("command", [
    "fused a; rm -rf b", "fused a\nrm b", "fused $(rm b)", "fused `rm b`",
    "fused a > out.txt", "PATH=/evil fused a", "PATH=/evil; fused a",
    "path=/evil; fused a", "HTTPS_PROXY=evil; fused a", "X=1 fused a",
    "fused a#b; rm x", "fused $'a\\''; rm -rf x #'", "fused a & rm b",
    "fused a | sh", "fused a | tee f", "fused a | grep -r KEY",
    "fused a | grep x /etc/passwd", "fused a | head -n 5 file",
    "fused a | cat /etc/passwd", "fused a |& tail", "(fused a)", "echo hi",
    "cd /x", "python -m fused a", "~/.fused-render/fused-bin/fused a",
    "fused ${X:-$(rm)}", "fused $X[1]", "timeout 5 fused a",
    "for c in a b; do fused $c; done", 'fused "a\\" ; rm x', "",
])
def test_the_fused_hook_has_no_opinion_on_anything_else(srv, command):
    assert not srv._fused_command_ok(command)


def test_a_chat_without_a_session_id_gets_no_hook(agent, tmp_path):
    argv = _argv(agent, tmp_path, session_id="")
    settings = json.loads(argv[argv.index("--settings") + 1])
    assert "PreToolUse" not in settings.get("hooks", {})


def test_breakout_keeps_its_hook_and_gains_the_allow_once_one(agent, tmp_path):
    argv = _argv(agent, tmp_path, breakout=True)
    breakout, allow_once = _hooks(argv)
    assert breakout["matcher"] == "Write|Edit|MultiEdit|NotebookEdit|mcp__.*"
    assert "--breakout-hook=" in breakout["hooks"][0]["command"]
    assert breakout["hooks"][0]["timeout"] == 10
    assert "--allow-once-hook=" in allow_once["hooks"][0]["command"]
    assert "Bash" in json.loads(argv[argv.index("--settings") + 1])["permissions"]["deny"]


def test_canvas_clone_keeps_its_hooks_and_gains_the_allow_once_one(
        agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_in_synced_clone", lambda f: True)
    argv = _argv(agent, tmp_path)
    settings = json.loads(argv[argv.index("--settings") + 1])["hooks"]
    assert len(settings["PreToolUse"]) == 2 and "PostToolUse" in settings
    assert "--allow-once-hook=" in settings["PreToolUse"][-1]["hooks"][0]["command"]


def test_a_grant_from_before_the_server_rename_still_matches(tmp_path):
    """A chat running across the update that renamed fused-render's MCP server
    (`fused_approvals` -> `fused_render`): the refused call, and so the grant,
    carry the old name, and the retry after the CLI respawned the new one.
    Another server's tool of the same name is still a different tool."""
    old = "mcp__fused_approvals__terminal_send"
    new = "mcp__fused_render__terminal_send"
    match = {"id": "t", "text": "make deploy\n"}
    _grant(tmp_path, _entry(name=old, match=match))
    foreign = {"tool_name": "mcp__other__terminal_send", "tool_input": match}
    assert _run_hook(tmp_path / "allow-once.json", foreign).stdout == ""
    r = _run_hook(tmp_path / "allow-once.json", {"tool_name": new, "tool_input": match})
    assert json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"] == "allow"
    assert not (tmp_path / "allow-once.json").exists()


def _hook_in_process(tmp_path, monkeypatch, capsys, patches):
    """Run the hook in this process (so os.* can be broken) and return stdout."""
    import io
    path = _grant(tmp_path, _entry(), *patches.get("extra", []))
    monkeypatch.setattr(sys, "argv", ["permission_server.py"])
    mod = _load("permission_server")
    call = {"tool_name": "Bash", "tool_input": {"command": "make deploy"}}
    monkeypatch.setattr(sys, "stdin", type("S", (), {"buffer": io.BytesIO(json.dumps(call).encode())})())
    for name, fn in patches.get("os", {}).items():
        monkeypatch.setattr(mod.os, name, fn)
    rc = mod._allow_once_hook(str(path))
    return rc, capsys.readouterr().out, path


def test_hook_emits_no_allow_when_the_last_grant_cannot_be_deleted(tmp_path, monkeypatch, capsys):
    def boom(_p):
        raise PermissionError("locked")
    rc, out, path = _hook_in_process(tmp_path, monkeypatch, capsys, {"os": {"unlink": boom}})
    assert rc == 0 and out == ""
    assert path.exists()


def test_hook_emits_no_allow_when_the_reduced_store_cannot_be_written(tmp_path, monkeypatch, capsys):
    def boom(*_a, **_k):
        raise OSError("disk full")
    extra = [_entry(match={"command": "other"}, tid="t2")]
    rc, out, path = _hook_in_process(
        tmp_path, monkeypatch, capsys, {"extra": extra, "os": {"replace": boom}})
    assert rc == 0 and out == ""
    assert [e["tool_use_id"] for e in json.loads(path.read_text())] == ["t1", "t2"]


# -------------------------------------------------------------- risk read

def _risk_stub(agent, monkeypatch, calls):
    class Risk:
        @staticmethod
        def severity(tool, tool_input, **_kw):
            calls.append(("severity", tool))
            return "high"

        @staticmethod
        def summary(tool, tool_input, **_kw):
            calls.append(("summary", tool))
            return "Overwrites the remote branch."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._DENIED_RISK.clear()


def _await_risk(agent, chat, tid, state="ready"):
    for _ in range(100):
        got = agent._denied_risk(chat, tid)
        if got["state"] == state:
            return got
        time.sleep(0.02)
    return got


def test_denied_risk_reads_severity_then_summary_once(agent, tmp_path, monkeypatch):
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "git push --force origin main"}),
        _result("t1", DENIAL % "[Git Destructive]")])
    calls = []
    _risk_stub(agent, monkeypatch, calls)
    got = _await_risk(agent, "chat1", "t1")
    assert got == {"state": "ready", "severity": "high", "summary": "Overwrites the remote branch."}
    agent._denied_risk("chat1", "t1")
    assert calls == [("severity", "Bash"), ("summary", "Bash")]


def test_denied_risk_without_a_score_is_failed(agent, tmp_path, monkeypatch):
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "ls"}), _result("t1", DENIAL % "[X]")])

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **_kw):
            return None

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._DENIED_RISK.clear()
    assert _await_risk(agent, "chat1", "t1", "failed")["state"] == "failed"


def test_denied_risk_refuses_a_call_the_classifier_did_not_refuse(agent, tmp_path):
    _write_run(agent, tmp_path, [_call("t1", "Bash", {"command": "ls"})])
    assert "error" in agent._denied_risk("chat1", "t1")


def test_a_failed_denied_risk_read_is_tried_again_later(agent, tmp_path, monkeypatch):
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "ls"}), _result("t1", DENIAL % "[X]")])
    answers = [None, "high"]

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **_kw):
            return answers.pop(0)

        @staticmethod
        def summary(tool, tool_input, **_kw):
            return "Does a thing."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._DENIED_RISK.clear()
    assert _await_risk(agent, "chat1", "t1", "failed")["state"] == "failed"
    # still inside the retry window: the failure stands
    assert agent._denied_risk("chat1", "t1")["state"] == "failed"
    agent._DENIED_RISK[("chat1", "t1")]["failed_at"] = 0
    assert _await_risk(agent, "chat1", "t1")["severity"] == "high"


def test_an_evicted_denied_risk_entry_does_not_kill_the_worker(agent, monkeypatch):
    agent._DENIED_RISK.clear()
    key = ("chat1", "t1")

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **_kw):
            agent._DENIED_RISK.clear()      # evicted while the model call was out
            return "low"

        @staticmethod
        def summary(tool, tool_input, **_kw):
            return "x"

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    got = {"state": "pending", "severity": "", "summary": ""}
    agent._DENIED_RISK[key] = got
    agent._denied_risk_worker(got, "Bash", {"command": "ls"})
    assert got["state"] == "ready"


def test_denied_risk_reads_the_code_the_command_runs(agent, tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "wipe.py").write_text("print('wiping')\n")
    _write_run(agent, tmp_path, [
        _call("t1", "Bash", {"command": "python wipe.py"}), _result("t1", DENIAL % "[X]")],
        file=str(proj))
    seen = []

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **kw):
            seen.append(("severity", kw))
            return "high"

        @staticmethod
        def summary(tool, tool_input, **kw):
            seen.append(("summary", kw))
            return "Wipes things."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._DENIED_RISK.clear()
    assert _await_risk(agent, "chat1", "t1")["state"] == "ready"
    (_, sev_kw), (_, sum_kw) = seen
    assert sev_kw == sum_kw
    assert "print('wiping')" in sev_kw["code"]
    assert sev_kw["context"] == "working directory: %s" % proj


def test_a_card_risk_read_gets_the_same_code_and_leaves_it_out_when_unreadable(agent, tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "wipe.py").write_text("print('wiping')\n")
    run_dir = _write_run(agent, tmp_path, [], file=str(proj))
    seen = []

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **kw):
            seen.append(kw)
            return "medium"

        @staticmethod
        def summary(tool, tool_input, **kw):
            seen.append(kw)
            return "Runs a script."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    perm_dir = str(run_dir / "perm")
    agent._risk_worker(perm_dir, "p1", "Bash", {"command": "python wipe.py"})
    agent._risk_worker(perm_dir, "p2", "Bash", {"command": "python missing.py"})
    assert "print('wiping')" in seen[0]["code"] and seen[0] == seen[1]
    assert "code" not in seen[2] and seen[2] == seen[3]
    assert seen[2]["context"] == "working directory: %s" % proj


def test_a_card_decided_by_a_rule_still_gets_the_script_body_and_the_rule(agent, tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "wipe.sh").write_text('rm -rf "$HOME/does-not-exist-xyz"\n')
    run_dir = _write_run(agent, tmp_path, [], file=str(proj))
    seen = []

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **kw):
            seen.append(kw)
            return "high"

        @staticmethod
        def summary(tool, tool_input, **kw):
            seen.append(kw)
            return "Wipes."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._risk_worker(str(run_dir / "perm"), "p1", "Bash", {"command": "bash wipe.sh"})
    assert "does-not-exist-xyz" in seen[0]["code"] and seen[0] == seen[1]
    assert "recursive delete" in seen[0]["context"]


def test_a_host_call_folder_is_where_the_card_code_is_read(agent, tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    (proj / "sub").mkdir(parents=True)
    (proj / "package.json").write_text('{"scripts": {"clean": "echo ROOT-CLEAN"}}')
    (proj / "sub" / "package.json").write_text('{"scripts": {"clean": "echo SUB-CLEAN"}}')
    run_dir = _write_run(agent, tmp_path, [], file=str(proj))
    got = agent._risk_kwargs(str(run_dir), "Bash", {"command": "npm run clean", "_cwd": str(proj / "sub")})
    assert "SUB-CLEAN" in got["code"] and "ROOT-CLEAN" not in got["code"]
    assert got["context"].startswith("working directory: %s" % (proj / "sub"))
    got = agent._risk_kwargs(str(run_dir), "Bash", {"command": "npm run clean"})
    assert "ROOT-CLEAN" in got["code"]
    # a folder outside the run's folder is not read from
    got = agent._risk_kwargs(str(run_dir), "Bash", {"command": "npm run clean", "_cwd": str(tmp_path)})
    assert "code" not in got


def test_an_ask_reason_skips_the_severity_call_and_still_gets_a_summary(agent, tmp_path, monkeypatch):
    perm_dir = tmp_path / "run" / "perm"
    perm_dir.mkdir(parents=True)
    (perm_dir / "p1.risk.json").write_text(json.dumps({"asked_because": "bunx runs a package that is not read"}))
    calls = []

    class Risk:
        @staticmethod
        def severity(tool, tool_input, **kw):
            calls.append("severity")
            return "low"

        @staticmethod
        def summary(tool, tool_input, **kw):
            calls.append("summary")
            return "Type-checks the project."

    monkeypatch.setattr(agent, "_risk_module", lambda: Risk)
    agent._risk_worker(str(perm_dir), "p1", "Bash", {"command": "bunx tsc"})
    assert calls == ["summary"]
    got = json.loads((perm_dir / "p1.risk.json").read_text())
    assert got == {"asked_because": "bunx runs a package that is not read", "summary": "Type-checks the project."}
    fields = agent._risk_fields(str(perm_dir), "p1", "Bash", {"command": "bunx tsc"}, False)
    assert fields == {"severity": "", "risk_summary": "Type-checks the project.", "risk_state": "ready",
                      "ask_reason": "bunx runs a package that is not read"}


def test_risk_fields_for_an_ask_reason_is_never_failed_and_other_rows_carry_an_empty_reason(agent, tmp_path, monkeypatch):
    perm_dir = tmp_path / "perm"
    perm_dir.mkdir()
    monkeypatch.setattr(agent, "_risk_worker", lambda *a, **k: None)
    monkeypatch.delenv("FUSED_RENDER_PERMISSION_RISK", raising=False)
    (perm_dir / "a.risk.json").write_text(json.dumps({"asked_because": "why"}))
    f = agent._risk_fields(str(perm_dir), "a", "Bash", {}, False)
    assert f["risk_state"] == "pending" and f["severity"] == "" and f["ask_reason"] == "why"
    assert agent._risk_fields(str(perm_dir), "a", "Bash", {}, True)["risk_state"] == "ready"
    (perm_dir / "b.risk.json").write_text(json.dumps({"asked_because": "why", "summary_failed": True}))
    assert agent._risk_fields(str(perm_dir), "b", "Bash", {}, False)["risk_state"] == "ready"
    (perm_dir / "c.risk.json").write_text(json.dumps({"severity": "low", "summary": "x"}))
    assert agent._risk_fields(str(perm_dir), "c", "Bash", {}, False) == {
        "severity": "low", "risk_summary": "x", "risk_state": "ready", "ask_reason": ""}
    (perm_dir / "d.risk.json").write_text(json.dumps({"failed": True}))
    assert agent._risk_fields(str(perm_dir), "d", "Bash", {}, False)["risk_state"] == "failed"
