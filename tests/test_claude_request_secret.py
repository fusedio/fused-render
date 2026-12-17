"""`request_secret`: the agent asks the user for a sudo password (or another
secret only they can give) on a private card instead of in chat.

Three halves, each pinned here:

* the MCP tool in `permission_server.py` parks a `request_secret` card and turns
  whatever answer lands in `<id>.res.json` into a sentence for the model;
* `agent._decide` takes the value off the click, writes it to a 0600 file in a
  private directory and latches only the PATH;
* the files are deleted when the run ends and after a TTL.

The value must reach exactly one place on disk (that file): never the request,
the decision, the chat state, the log or an exception message.
"""
import importlib.util
import json
import os
import stat
import sys
import time

import pytest

from _mcp_stdio import MCPServer

AGENT_DIR = os.path.join("fused_render", "claude_agent")
SERVER = os.path.join(AGENT_DIR, "permission_server.py")
SECRET = "hunter2 with spaces & $pecials"


def _load(name):
    spec = importlib.util.spec_from_file_location(
        "claude_secret_" + name, os.path.join(AGENT_DIR, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def agent(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path / "xdg"))
    os.makedirs(tmp_path / "xdg", mode=0o700)
    mod = _load("agent")
    mod.RUNS = str(tmp_path / "runs")
    mod._alive = lambda _run_dir: True
    return mod


def _run(agent, tmp_path, run_id="run"):
    run_dir = tmp_path / "runs" / run_id
    os.makedirs(run_dir / "perm", exist_ok=True)
    return str(run_dir)


def _park(run_dir, req_id="req-s", **over):
    req = {"id": req_id, "tool": "request_secret", "kind": "secret",
           "input": {"label": "sudo password", "reason": "Needed for apt."},
           "tool_use_id": "", "created_at": time.time()}
    req.update(over)
    with open(os.path.join(run_dir, "perm", req_id + ".req.json"), "w") as fh:
        json.dump(req, fh)
    return req_id


# ------------------------------------------------------------ the answer path

def test_saving_writes_a_private_file_and_latches_only_its_path(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    out = agent._decide("run", "req-s", "secret_save", "once", secret=SECRET)
    assert out["decision"] == "secret_save" and "error" not in out
    res = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))
    assert set(res) == {"decision", "path"}
    path = res["path"]
    assert os.path.dirname(path) == agent._secrets_dir()
    assert open(path).read() == SECRET + "\n"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(agent._secrets_dir()).st_mode) == 0o700
    # the value is not in the reply to the page, the latch, or the request
    assert SECRET not in json.dumps(out)
    for name in os.listdir(os.path.join(run_dir, "perm")):
        assert SECRET not in open(os.path.join(run_dir, "perm", name)).read()


def test_a_value_ending_in_a_newline_gets_no_second_one(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_save", "once", secret="pw\n")
    path = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    assert open(path).read() == "pw\n"


def test_whitespace_is_kept_but_empty_is_refused(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    out = agent._decide("run", "req-s", "secret_save", "once", secret="")
    assert "error" in out
    assert not os.path.exists(os.path.join(run_dir, "perm", "req-s.res.json")), (
        "a refused empty value must leave the card answerable")
    out = agent._decide("run", "req-s", "secret_save", "once", secret="  ")
    assert out["decision"] == "secret_save"
    path = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    assert open(path).read() == "  \n"


def test_declining_latches_a_deny_and_writes_no_file(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    out = agent._decide("run", "req-s", "secret_decline", "once", secret=SECRET)
    assert out["decision"] == "deny"
    assert not os.path.isdir(agent._secrets_dir()) or not os.listdir(agent._secrets_dir())


def test_a_plain_allow_cannot_answer_a_secret_card(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    out = agent._decide("run", "req-s", "allow", "once")
    assert out["decision"] == "deny"


def test_a_secret_save_on_another_card_is_a_deny(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir, tool="Bash", input={"command": "ls"})
    out = agent._decide("run", "req-s", "secret_save", "once", secret=SECRET)
    assert out["decision"] == "deny"
    assert not os.path.isdir(agent._secrets_dir()) or not os.listdir(agent._secrets_dir())


def test_answering_twice_returns_the_receipt_and_leaves_one_file(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_save", "once", secret="first")
    again = agent._decide("run", "req-s", "secret_save", "once", secret="second")
    assert again["decision"] == "secret_save"
    assert len(os.listdir(agent._secrets_dir())) == 1


def test_a_late_save_after_a_timeout_carries_the_latched_reason(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    with open(os.path.join(run_dir, "perm", "req-s.res.json"), "w") as fh:
        json.dump({"decision": "deny", "scope": "once", "reason": "timeout"}, fh)
    late = agent._decide("run", "req-s", "secret_save", "once", secret="late")
    assert late["decision"] == "deny" and late["reason"] == "timeout"
    assert not os.path.isdir(agent._secrets_dir()) or not os.listdir(agent._secrets_dir())


def test_a_finished_run_cannot_be_answered(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._alive = lambda _run_dir: False
    out = agent._decide("run", "req-s", "secret_save", "once", secret=SECRET)
    assert "error" not in out and out["decision"] == "expired", (
        "the card shows a receipt for the run having ended, not an error")
    assert not os.path.isdir(agent._secrets_dir()) or not os.listdir(agent._secrets_dir())


def test_answering_an_answered_card_reports_the_latched_decision(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_decline", "once")
    again = agent._decide("run", "req-s", "secret_save", "once", secret="late")
    assert again["decided"] == "req-s" and again["decision"] == "deny"
    assert not os.path.isdir(agent._secrets_dir()) or not os.listdir(agent._secrets_dir())


def test_the_value_reaches_no_chat_state_log_or_error(agent, tmp_path, capsys):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    out = agent._decide("run", "req-s", "secret_save", "once", secret=SECRET)
    rows = agent._permissions(run_dir)
    assert SECRET not in json.dumps(rows) and SECRET not in json.dumps(out)
    err = agent._decide("run", "req-s", "secret_save", "once", secret=SECRET)
    assert SECRET not in json.dumps(err)
    err = agent._decide("run", "req-s", "secret_save", "once", secret="")
    assert SECRET not in json.dumps(err)
    seen = capsys.readouterr()
    assert SECRET not in seen.out + seen.err
    # nothing under the run dir (request, latch, list) holds it either
    for root, _dirs, files in os.walk(run_dir):
        for name in files:
            assert SECRET not in open(os.path.join(root, name), errors="ignore").read()


def test_the_secrets_dir_falls_back_under_the_private_temp_root(agent, monkeypatch):
    monkeypatch.delenv("XDG_RUNTIME_DIR")
    path = agent._secrets_dir()
    assert path.startswith(os.path.dirname(agent.RUNS))
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o700


# -------------------------------------------------------------------- cleanup

def test_the_runs_secrets_are_deleted_when_it_ends(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    other = _run(agent, tmp_path, "other")
    _park(run_dir)
    _park(other)
    agent._decide("run", "req-s", "secret_save", "once", secret="a")
    agent._decide("other", "req-s", "secret_save", "once", secret="b")
    mine = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    theirs = json.load(open(os.path.join(other, "perm", "req-s.res.json")))["path"]
    agent._sweep_secrets(run_dir)
    assert not os.path.exists(mine) and os.path.exists(theirs)


def test_a_save_landing_during_a_sweep_keeps_its_file_listed(agent, tmp_path, monkeypatch):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_save", "once", secret="a")
    first = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    late = {}
    real_unlink = agent._unlink_quiet

    def unlink_then_save(path):
        real_unlink(path)
        if path == first and not late:
            late["path"] = agent._save_secret(run_dir, "b")

    monkeypatch.setattr(agent, "_unlink_quiet", unlink_then_save)
    agent._sweep_secrets(run_dir)
    monkeypatch.setattr(agent, "_unlink_quiet", real_unlink)
    assert os.path.exists(late["path"])
    listed = open(agent._secrets_list(run_dir)).read().split()
    assert late["path"] in listed, "a save during the sweep must stay swept-later"
    agent._sweep_secrets(run_dir)
    assert not os.path.exists(late["path"])


def test_a_secret_older_than_the_ttl_is_swept(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_save", "once", secret="a")
    path = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    agent._sweep_secrets(None)
    assert os.path.exists(path), "a fresh secret survives a sweep"
    old = time.time() - agent.SECRET_TTL_S - 5
    os.utime(path, (old, old))
    agent._sweep_secrets(None)
    assert not os.path.exists(path)


def test_the_run_ending_deletes_its_secrets_through_a_poll(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    _park(run_dir)
    agent._decide("run", "req-s", "secret_save", "once", secret="a")
    path = json.load(open(os.path.join(run_dir, "perm", "req-s.res.json")))["path"]
    agent._alive = lambda _run_dir: False
    agent._sweep_secrets_if_ended(run_dir)
    assert not os.path.exists(path)


def test_the_sweeper_deletes_the_secrets_of_every_ended_run(agent, tmp_path):
    ended = _run(agent, tmp_path, "ended")
    live = _run(agent, tmp_path, "live")
    _park(ended)
    _park(live)
    agent._decide("ended", "req-s", "secret_save", "once", secret="a")
    agent._decide("live", "req-s", "secret_save", "once", secret="b")
    gone = json.load(open(os.path.join(ended, "perm", "req-s.res.json")))["path"]
    kept = json.load(open(os.path.join(live, "perm", "req-s.res.json")))["path"]
    agent._alive = lambda run_dir: run_dir == live
    agent.sweep_secrets_everywhere()
    assert not os.path.exists(gone) and os.path.exists(kept)


def test_the_sweeper_runs_at_start_and_then_on_a_timer(agent, tmp_path):
    import threading
    ran = threading.Semaphore(0)
    agent.sweep_secrets_everywhere = ran.release
    agent.start_secret_sweeper(interval_s=0.01)
    try:
        assert ran.acquire(timeout=10) and ran.acquire(timeout=10)
    finally:
        agent.stop_secret_sweeper()


# ---------------------------------------------------------------- the MCP tool

def _server(perm_dir):
    s = MCPServer([sys.executable, os.path.abspath(SERVER), str(perm_dir)])
    s.call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}})
    return s


def _wait_req(perm_dir, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for n in os.listdir(perm_dir):
            if n.endswith(".req.json"):
                try:
                    with open(os.path.join(perm_dir, n), encoding="utf-8") as fh:
                        return json.load(fh)
                except ValueError:
                    pass
        time.sleep(0.05)
    raise AssertionError("no request parked")


def _text(response):
    content = response["result"]["content"]
    assert len(content) == 1 and content[0]["type"] == "text"
    return content[0]["text"]


def _ask(s, **over):
    args = {"label": "sudo password", "reason": "Needed to run `sudo apt update`."}
    args.update(over)
    return s.send_async("tools/call", {"name": "request_secret", "arguments": args})


def _answer(perm_dir, req_id, payload):
    with open(os.path.join(perm_dir, req_id + ".res.json"), "w") as fh:
        json.dump(payload, fh)


def test_the_tool_is_offered_and_needs_a_label_and_a_reason(tmp_path):
    s = _server(tmp_path / "perm")
    try:
        tools = {t["name"]: t for t in s.call("tools/list", {})["result"]["tools"]}
        schema = tools["request_secret"]["inputSchema"]
        assert set(schema["required"]) == {"label", "reason"}
        assert "timeout_s" in schema["properties"]
        assert schema["properties"]["timeout_s"]["maximum"] == 600
        out = _ask(s, label="")
        assert out.result(10)["result"]["isError"] is True
    finally:
        s.close()


def test_a_saved_answer_hands_the_model_the_path_and_the_recipe(tmp_path):
    perm_dir = tmp_path / "perm"
    s = _server(perm_dir)
    try:
        pending = _ask(s)
        req = _wait_req(perm_dir)
        assert req["tool"] == "request_secret" and req["kind"] == "secret"
        assert req["input"] == {"label": "sudo password",
                                "reason": "Needed to run `sudo apt update`."}
        _answer(perm_dir, req["id"], {"decision": "secret_save",
                                      "path": "/run/user/1/fused-render/secrets/ab"})
        text = _text(pending.result(10))
        assert "/run/user/1/fused-render/secrets/ab" in text
        assert "sudo -S -p ''" in text and "0600" in text
        assert "15 minutes" in text and "not a pipe" in text
    finally:
        s.close()


def test_a_declined_answer_says_not_to_ask_in_chat(tmp_path):
    perm_dir = tmp_path / "perm"
    s = _server(perm_dir)
    try:
        pending = _ask(s)
        req = _wait_req(perm_dir)
        _answer(perm_dir, req["id"], {"decision": "deny", "scope": "once"})
        text = _text(pending.result(10))
        assert "declined" in text and "chat" in text
    finally:
        s.close()


def test_no_answer_in_time_is_a_timeout_that_is_recorded(tmp_path):
    perm_dir = tmp_path / "perm"
    s = _server(perm_dir)
    try:
        pending = _ask(s, timeout_s=1)
        req = _wait_req(perm_dir)
        text = _text(pending.result(20))
        assert "No answer in time" in text
        recorded = json.loads((perm_dir / (req["id"] + ".res.json")).read_text())
        assert recorded == {"decision": "deny", "reason": "timeout"}
    finally:
        s.close()


@pytest.mark.parametrize("reason", ["cancelled", "abandoned", "expired"])
def test_a_stopped_run_reads_as_cancelled(tmp_path, reason):
    perm_dir = tmp_path / "perm"
    s = _server(perm_dir)
    try:
        pending = _ask(s)
        req = _wait_req(perm_dir)
        _answer(perm_dir, req["id"], {"decision": "deny", "reason": reason})
        assert _text(pending.result(10)) == (
            "The request was cancelled. Don't ask for it in chat.")
    finally:
        s.close()


def test_the_request_file_never_holds_a_value(tmp_path):
    perm_dir = tmp_path / "perm"
    s = _server(perm_dir)
    try:
        pending = _ask(s)
        req = _wait_req(perm_dir)
        assert set(req) == {"id", "tool", "kind", "input", "tool_use_id", "created_at"}
        _answer(perm_dir, req["id"], {"decision": "deny"})
        pending.result(10)
    finally:
        s.close()


def test_a_secret_ask_never_hands_the_folder_to_another_task(tmp_path, monkeypatch):
    """No `card_raised`/`card_cleared`: the task keeps its folder while the card
    is up, so Save resumes it beside no other task."""
    ps = _load("permission_server")
    posts = []
    monkeypatch.setattr(ps, "_post_card", lambda kind, req_id: posts.append(kind))
    perm_dir = tmp_path / "perm"
    os.makedirs(perm_dir)
    monkeypatch.setattr(ps, "PERM_DIR", str(perm_dir))
    out = {}
    import threading
    t = threading.Thread(target=lambda: out.update(
        r=ps._handle_request_secret({"label": "pw", "reason": "because"})))
    t.start()
    req = _wait_req(perm_dir)
    _answer(perm_dir, req["id"], {"decision": "deny"})
    t.join(10)
    assert "r" in out and posts == []


# ------------------------------------------------- the prompt and the allowlist

def _argv(agent, tmp_path, monkeypatch, breakout=False):
    monkeypatch.setattr(agent, "_claude_bin", lambda: "/bin/claude")
    run_dir = _run(agent, tmp_path)
    target = tmp_path / "proj"
    target.mkdir(exist_ok=True)
    return agent._claude_argv(run_dir, False, None, "sid", "", "", [],
                              str(target), breakout=breakout)


def test_claude_is_told_to_use_the_tool_and_may_call_it_without_a_card(
        agent, tmp_path, monkeypatch):
    cmd = _argv(agent, tmp_path, monkeypatch)
    prompt = cmd[cmd.index("--append-system-prompt") + 1]
    assert "request_secret" in prompt and "sudo -n" in prompt
    assert "sudo -S -p ''" in prompt and "not a pipe" in prompt
    allowed = cmd[cmd.index("--allowed-tools") + 1].split(",")
    assert "mcp__%s__request_secret" % agent.PERMISSION_SERVER in allowed


def test_a_breakout_is_neither_told_about_it_nor_allowed_it(
        agent, tmp_path, monkeypatch):
    cmd = _argv(agent, tmp_path, monkeypatch, breakout=True)
    prompt = cmd[cmd.index("--append-system-prompt") + 1]
    assert "request_secret" not in prompt
    allowed = cmd[cmd.index("--allowed-tools") + 1].split(",")
    assert "mcp__%s__request_secret" % agent.PERMISSION_SERVER not in allowed


def test_other_backends_prompts_do_not_mention_it(agent, tmp_path):
    target = tmp_path / "proj"
    target.mkdir()
    for backend in ("gemini", "codex", "copilot"):
        assert "request_secret" not in agent._appended_prompt(
            str(target), False, backend)


def test_a_pending_secret_ask_reads_as_a_blocked_task(agent):
    from fused_render.server.routers import tasks
    news = tasks._attention_of(agent, {
        "tool": agent.SECRET_TOOL,
        "input": {"label": "sudo password", "reason": "to install"}})
    assert news == {"tool": "", "summary": "Needs sudo password"}


# ------------------------------------------------------------ the saved file

def test_the_file_is_written_as_bytes_and_opened_in_binary_mode(agent, tmp_path, monkeypatch):
    # Windows text mode would turn the trailing "\n" into "\r\n"; the file is
    # opened with O_BINARY there and written as bytes.
    monkeypatch.setattr(os, "O_BINARY", 0x8000, raising=False)
    real_open, flags_seen = os.open, []

    def spy(path, flags, *a, **kw):
        flags_seen.append(flags)
        return real_open(path, flags & ~0x8000, *a, **kw)

    monkeypatch.setattr(agent.os, "open", spy)
    run_dir = _run(agent, tmp_path)
    path = agent._save_secret(run_dir, "pw")
    assert open(path, "rb").read() == b"pw\n"
    assert flags_seen[0] & 0x8000


def test_a_failed_list_append_leaves_no_secret_file(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    os.makedirs(agent._secrets_list(run_dir))  # the append cannot open a directory
    with pytest.raises(OSError):
        agent._save_secret(run_dir, SECRET)
    assert os.listdir(agent._secrets_dir()) == []


# ------------------------------------------------ names, quoting, ceilings, sweeper

def test_the_status_line_names_the_namespaced_secret_tool(agent):
    detail = agent._tool_detail("mcp__fused_render__request_secret", {"label": "sudo password"})
    assert detail == "Needs sudo password"
    assert agent._tool_detail("request_secret", {"label": "x"}) == "Needs x"


def test_the_redirect_operand_in_the_instruction_is_shell_quoted():
    import shlex

    server = _load("permission_server")
    path = "/tmp/dir with space/it's"
    text = server._secret_sentence({"decision": "secret_save", "path": path})
    assert "< " + shlex.quote(path) in text
    assert "< " + path not in text


def _mcp_timeout(agent, tmp_path, **kw):
    run_dir = str(tmp_path / "mcp-run")
    os.makedirs(run_dir, exist_ok=True)
    path = agent._write_mcp_config(run_dir, False, **kw)
    return json.load(open(path))["mcpServers"][agent.PERMISSION_SERVER]["timeout"]


def test_the_mcp_ceiling_covers_the_longest_secret_wait(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "PERMISSION_WAIT", 30)
    assert _mcp_timeout(agent, tmp_path, approve=True) == (600 + 60) * 1000
    # a server without the secret tool keeps the permission wait's ceiling
    assert _mcp_timeout(agent, tmp_path, approve=False) == (30 + 60) * 1000


def test_the_sweeper_starts_on_the_first_save_and_only_once(agent, tmp_path):
    run_dir = _run(agent, tmp_path)
    assert agent._SECRET_SWEEPER["thread"] is None
    try:
        agent._save_secret(run_dir, "one")
        thread = agent._SECRET_SWEEPER["thread"]
        assert thread is not None and thread.is_alive()
        agent._save_secret(run_dir, "two")
        assert agent._SECRET_SWEEPER["thread"] is thread
    finally:
        agent.stop_secret_sweeper()
