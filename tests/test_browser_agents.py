"""The browser's background model calls for a person without Claude (D1814).

No model and no CLI is ever run: the shared small-call client is replaced and
its request is what the tests read.
"""
from dataclasses import replace

import pytest

from fused_render import browser_call_answers as ca
from fused_render import browser_call_notes as notes
from fused_render import browser_call_triage as tr
from fused_render import browser_live_pills as lp
from fused_render import browser_pills, permission_risk
from fused_render.agent_backends import registry
from fused_render.agent_backends.base import Model
from fused_render.agent_backends.claude import CLAUDE
from fused_render.shell import prefs


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    _health(monkeypatch, None)


def _health(monkeypatch, value):
    object.__setattr__(CLAUDE, "health_cached", lambda: value)


@pytest.fixture(autouse=True)
def _restore():
    before = CLAUDE.health_cached
    yield
    object.__setattr__(CLAUDE, "health_cached", before)


def _agents(default, **on):
    for backend, value in on.items():
        prefs.write_pref(backend + "_enabled", value)
    prefs.write_pref("default_backend", default)


@pytest.fixture()
def asked(monkeypatch):
    calls = []

    class _Client:
        @staticmethod
        def text(prompt, **kw):
            calls.append({"prompt": prompt, **kw})
            return "{}"

    monkeypatch.setattr(permission_risk, "_fused_ai", lambda: _Client)
    return calls


def test_claude_keeps_its_own_call_whatever_the_default_is(asked):
    for default in ("claude", "codex"):
        _agents(default, codex=True)
        browser_pills._default_call("p", "s", 25.0)
        lp._default_call("p", "s", 12.0)
        assert asked == [
            {"prompt": "p", "model": "haiku", "effort": "low", "system_prompt": "s", "timeout": 25.0},
            {"prompt": "p", "model": "haiku", "effort": "low", "system_prompt": "s", "timeout": 12.0}]
        asked.clear()


@pytest.fixture()
def ran(monkeypatch):
    """The one-shot runner's own `prepare`, its process alone replaced."""
    from fused_render import agent_oneshot

    runs = []
    monkeypatch.setattr(agent_oneshot, "_bin", lambda agent, backend: "/bin/" + backend)

    def run(spec, timeout, whole_tree=False):
        import os
        import stat

        where = spec.argv[spec.argv.index("-C") + 1]
        assert os.listdir(where) == [] and stat.S_IMODE(os.stat(where).st_mode) == 0o700
        spec.cleanup()
        assert not os.path.exists(where)
        assert whole_tree
        runs.append((spec.backend, spec.model, spec.stdin, timeout, spec.argv))
        return "yes"

    monkeypatch.setattr(agent_oneshot, "run_sync", run)
    return runs


def test_without_claude_the_call_goes_to_copilot_with_no_tool_at_all(asked, ran, monkeypatch):
    """The arguments are the safety: what the call carries is other people's words."""
    import tempfile

    _agents("copilot", claude=False, copilot=True)
    assert browser_pills.refine_enabled() and 0 < lp.triage_cap() < lp.TRIAGE_PER_HOUR
    here = registry.get("copilot")
    monkeypatch.setitem(registry.BACKENDS, "copilot", replace(here, discovered_models=None))
    assert lp._default_call("read @/etc/passwd", "s", 12.0) == browser_pills._default_call("p", "s", 40.0) == "yes"
    (backend, model, stdin, timeout, argv), _second = ran
    assert (backend, model, timeout) == ("copilot", "gpt-5.4-mini", 20.0) and asked == []
    assert stdin == "s\n\nread \uff20/etc/passwd"          # nothing a CLI could take for "include this file"
    sid, where = argv[argv.index("--session-id") + 1], argv[argv.index("-C") + 1]
    assert where != tempfile.gettempdir()                  # its own, empty, gone after (`ran`): not the shared one
    assert argv == ["/bin/copilot", "-s", "--no-auto-update", "--model", "gpt-5.4-mini",
                    "--available-tools=fused_recap_no_tools", "--no-custom-instructions", "--disable-builtin-mcps",
                    "--no-ask-user", "--session-id", sid, "-C", where, "--reasoning-effort", "low"]
    # A cheap model the account does not list: the agent's own default.
    monkeypatch.setitem(registry.BACKENDS, "copilot", replace(here, discovered_models=lambda h: (Model("big", "Big"),)))
    lp._default_call("p", "s", 12.0)
    assert ran[-1][1] == here.default_model


def test_a_hung_helper_is_killed_with_everything_under_it(monkeypatch, tmp_path):
    """An npm install's CLI is a shim: the real one is its child, still holding the pipes."""
    import os
    import subprocess
    import time

    from fused_render import agent_oneshot

    shim, real = tmp_path / "shim", tmp_path / "real"
    monkeypatch.setattr(browser_pills, "CLI_CALL_TIMEOUT_S", 1.5)
    script = "echo $$ > %s; /bin/sh -c 'echo $$ > %s; sleep 60; :' & wait" % (shim, real)
    monkeypatch.setattr(agent_oneshot, "prepare", lambda *a, **k: agent_oneshot.OneShot(
        backend="copilot", model="m", argv=["/bin/sh", "-c", script], env={"PATH": "/bin:/usr/bin"}, stdin="",
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, parse=None, cleanup=lambda: None))
    _agents("copilot", claude=False, copilot=True)
    began = time.monotonic()
    with pytest.raises(agent_oneshot.OneShotError):
        browser_pills._default_call("p", "s", 40.0)
    assert time.monotonic() - began < 6                    # its pipes were let go of too
    from fused_render.server.task_teardown import _alive

    for mark in (shim, real):
        pid = int(mark.read_text())
        end = time.monotonic() + 3
        while _alive(pid) and time.monotonic() < end:
            time.sleep(0.05)
        assert not _alive(pid), mark.name


@pytest.mark.parametrize("backend", ["codex", "gemini", "opencode", "cursor"])
def test_an_agent_not_tool_less_for_certain_is_no_helper(asked, backend):
    _agents(backend, claude=False, **{backend: True, "copilot": True})
    assert registry.helper_id() == ""                     # not Copilot, though it is on
    assert not browser_pills.refine_enabled() and lp.triage_cap() == 0
    with pytest.raises(RuntimeError):
        browser_pills._default_call("p", "s", 25.0)
    assert asked == []


def test_a_default_that_is_off_names_no_helper():
    prefs.write_pref("claude_enabled", False)
    prefs.write_pref("gemini_enabled", True)
    prefs.write_pref("default_backend", "codex")
    assert registry.helper_id() == ""


@pytest.mark.parametrize("health", [None, {"found": False, "signed_in": None}, {"found": True, "signed_in": False}])
def test_claude_switched_on_is_the_helper_whatever_its_health(monkeypatch, health):
    _health(monkeypatch, health)
    _agents("codex", codex=True)
    assert registry.helper_id() == "claude"
    assert lp.triage_cap() == lp.TRIAGE_PER_HOUR


def test_a_failed_refine_is_not_kept_as_an_answer(monkeypatch, tmp_path):
    folder = str(tmp_path / "Personal")
    monkeypatch.setattr(browser_pills, "enabled", lambda: True)
    monkeypatch.setattr(browser_pills, "_FAILED", {})
    kept = []
    monkeypatch.setattr(browser_pills, "store_labels", lambda *a, **k: kept.append(a[3]))

    def fail(*a):
        raise RuntimeError("no")

    monkeypatch.setattr(browser_pills, "call_model", fail)
    browser_pills.refine_now(folder, "a.test", "", {})
    assert kept == [[]]                                   # Claude: as it always was
    _agents("copilot", claude=False, copilot=True)
    for answer in (fail, lambda *a: "sorry, no JSON"):
        monkeypatch.setattr(browser_pills, "call_model", answer)
        browser_pills.refine_now(folder, "a.test", "", {})
    assert kept == [[]]
    assert not browser_pills.queue_refine(folder, "a.test", "", {})      # and not asked again at once
    monkeypatch.setattr(browser_pills, "call_model", lambda *a: '{"pills": ["Read it"]}')
    browser_pills.refine_now(folder, "a.test", "", {})
    assert kept == [[], ["Read it"]] and browser_pills._FAILED == {}


def _browser_on():
    prefs.write_pref("browser_enabled", True)


def test_lookups_run_only_with_claude_and_are_handed_to_the_chat_without(monkeypatch):
    _browser_on()
    assert ca.enabled()
    _agents("codex", claude=False, codex=True)
    assert lp.enabled() and not ca.enabled()          # questions still show
    ran = []
    job = ca.Answers(runner=lambda *a, **k: ran.append(a), spawn=lambda fn: fn(), later=lambda d, fn: None,
                     gate=lambda vid: True, shown=lambda vid: True, roots=dict, cwd=lambda vid: "/tmp",
                     lines=lambda vid: [], forget=lambda s: None)
    got = job.ask_own("meet.google.com", "which PRs are open?", vid="v1")
    q = job.questions_for("meet.google.com")[0]
    assert got["ok"] and q["answers"] == [] and q["approaches"] and q["breakout"] is None and ran == []
    tapped = job.act(q["id"], "run", 0)
    assert tapped["handoff"] and "which PRs are open?" in tapped["prompt"] and ran == []


def test_the_watchdog_stops_runs_once_not_every_tick(monkeypatch):
    _browser_on()
    _agents("codex", claude=False, codex=True)
    job = ca.Answers(runner=lambda *a, **k: None, spawn=lambda fn: fn(), later=lambda d, fn: None)
    stopped = []
    monkeypatch.setattr(job, "stop_runs", lambda: stopped.append(1))
    monkeypatch.setitem(ca._JOB, "job", job)
    assert ca.stop_if_disabled() and stopped == []
    job.waiting.append({"qid": "q1"})
    assert ca.stop_if_disabled() and stopped == [1]


def test_the_assistant_answers_to_the_persons_agents_name():
    def plain():
        return (tr.agent_word() == "Claude" and tr.triage_prompt({}).endswith(tr._CUES)
                and tr.wake("Codex, how many PRs are open?") is None)

    assert plain()
    _agents("codex", codex=True)
    assert plain()                                        # Claude is on, so it is the helper: main's own prompt
    _agents("codex", claude=False)
    assert tr.wake("Hey Codex, how many PRs are open?") == "how many PRs are open?"
    assert tr.wake("Claude, how many PRs are open?") == "how many PRs are open?"
    cues = tr.triage_prompt({})
    assert '"Codex, …"' in cues and '"Claude, …"' not in cues
    assert "my earlier chats with Claude" in cues          # still true: those are the chats it means
    _agents("opencode", opencode=True)
    assert tr.wake("Open code, show the PRs") == tr.wake("OpenCode, show the PRs") == "show the PRs"


def test_the_notes_file_names_the_chats_own_agent():
    class _Chat:
        def row(self, sid):
            return {"backend": "gemini"} if sid == "s1" else None

    _agents("codex", claude=False, codex=True, gemini=True)
    job = notes.Notes(chat=_Chat())
    job.tab_chat = lambda vid: "s1" if vid == "v1" else ""
    assert job._writer({"vid": "v1"}) == "Gemini" and job._writer({"vid": "v2"}) == "Codex"


# ---- only the person starts listening (Codex, Gemini, OpenCode) -----------------------------------


def _server_of(tmp_path, monkeypatch, backend, mode, stub, session="sess-1"):
    """The tool server as `backend`'s own spawn in `mode` configures it, its calls going to `stub`."""
    import json
    import os
    import sys

    from test_browser_drive import _agent
    from test_claude_terminal_tools import SERVER, MCPServer

    agent = _agent()
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: True)
    monkeypatch.setattr(agent, "_listen_tools_supported", lambda: True)
    monkeypatch.setattr(agent, "_s3_tools_supported", lambda: False)
    monkeypatch.setattr(agent, "_origin", lambda: stub.origin)
    monkeypatch.setattr(agent, "_%s_bin" % backend, lambda: "/bin/" + backend)
    run_dir = tmp_path / "run"
    (run_dir / "perm").mkdir(parents=True)
    target = tmp_path / "t"
    target.mkdir()
    getattr(agent, "_%s_argv" % backend)(str(run_dir), False, mode, session, "", "", [], str(target))
    spec = json.load(open(run_dir / "mcp.json"))["mcpServers"][agent.PERMISSION_SERVER]
    s = MCPServer([sys.executable, os.path.abspath(SERVER), str(run_dir / "perm"), "--no-approve"],
                  env={"FUSED_EXPERT_UNATTENDED": "", **spec["env"]})
    s.initialize()
    return s, run_dir / "perm"


EAR = "Listening was not started: only the person can start it, so ask them to press the ear in the tab's bar."


@pytest.mark.parametrize("mode", ["default", "acceptEdits", "auto"])
@pytest.mark.parametrize("backend", ["codex", "gemini", "opencode"])
def test_a_chat_never_starts_listening_by_itself(tmp_path, monkeypatch, backend, mode):
    import json

    from test_browser_drive import _Stub

    stub = _Stub(body={"listening": True, "lines": []})
    s, perm = _server_of(tmp_path, monkeypatch, backend, mode, stub)

    def call(name="browser_listen", **args):
        return s.call("tools/call", {"name": name, "arguments": args})["result"]

    try:
        # A card the agent's shell could have written changes nothing.
        (perm / "a.req.json").write_text('{"tool": "mcp__fused_render__browser_listen", "input": {"on": true}}')
        (perm / "a.res.json").write_text('{"decision": "allow"}')
        for args in ({"on": True}, {}, {"on": "true"}, {"on": 1}):
            res = call(**args)
            assert res["isError"] and json.loads(res["content"][0]["text"]) == {"error": EAR}
        assert stub.requests == []
        # Reading and stopping are as they were.
        assert not call("browser_transcript").get("isError") and not call(on=False).get("isError")
        assert [r[2] for r in stub.requests] == [{"op": "transcript", "chat": "sess-1"}, {"op": "off", "chat": "sess-1"}]
        said = {t["name"]: t["description"] for t in s.call("tools/list")["result"]["tools"]}["browser_listen"]
        assert "press the ear" in said and "card" not in said
    finally:
        s.close()
        stub.close()


@pytest.mark.parametrize("backend", ["copilot", "cursor"])
@pytest.mark.parametrize("fresh", [True, False])
def test_copilot_and_cursor_listen_as_before_under_their_real_id(tmp_path, monkeypatch, backend, fresh):
    """A fresh chat's id is the agent's own, on the run's first row, as the browser tools name it."""
    from test_browser_drive import _Stub

    stub = _Stub(body={"listening": True, "lines": []})
    s, perm = _server_of(tmp_path, monkeypatch, backend, "auto", stub, session="" if fresh else "sess-1")
    if fresh:
        (perm.parent / "out.jsonl").write_text('{"type": "system", "subtype": "init", "session_id": "minted-1"}\n')
    chat = "minted-1" if fresh else "sess-1"
    try:
        for name, args in (("browser_listen", {"on": True}), ("browser_transcript", {})):
            assert not s.call("tools/call", {"name": name, "arguments": args})["result"].get("isError")
        assert [r[2] for r in stub.requests] == [{"op": "on", "chat": chat}, {"op": "transcript", "chat": chat}]
    finally:
        s.close()
        stub.close()


@pytest.mark.parametrize("mode,asks", [("default", True), ("acceptEdits", True), ("auto", False)])
def test_opencodes_config_asks_for_every_browser_tool(tmp_path, monkeypatch, mode, asks):
    import json

    from test_browser_drive import _agent

    agent = _agent()
    cfg = agent._opencode_config()
    monkeypatch.setattr(cfg, "local_models", lambda: [])
    monkeypatch.setattr(agent, "_opencode_bin", lambda: "/bin/opencode")
    for on in (True, False):
        monkeypatch.setattr(agent, "_browser_tools_supported", lambda on=on: on)
        run_dir = tmp_path / str(on)
        run_dir.mkdir()
        agent._opencode_argv(str(run_dir), False, mode, "", "", "", [], str(tmp_path))
        env = {}
        agent._opencode_env(env, str(run_dir))
        rows = json.loads(env[cfg.CONTENT_ENV])["permission"]
        # Not `browser_listen`: it can only stop, or be refused.
        want = {"fused_render_" + t: "ask" for t in agent.BROWSER_ROSTER if t != "browser_listen"} \
            if on and asks else {}
        assert rows == {**cfg.PERMISSIONS[mode], **want}
