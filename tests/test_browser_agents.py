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


@pytest.mark.parametrize("backend,model", [("copilot", "gpt-5.4-mini"), ("codex", "gpt-6-luna"),
                                           ("gemini", "gemini-2.5-flash-lite")])
def test_without_claude_the_call_goes_to_the_persons_own_agent(asked, monkeypatch, backend, model):
    from fused_render.server.common import AI_AGENT_PROVIDERS, AI_PROVIDERS

    assert backend in AI_PROVIDERS and backend in AI_AGENT_PROVIDERS      # `/api/ai` answers 400 to any other
    _agents(backend, claude=False, **{backend: True})
    assert browser_pills.refine_enabled() and 0 < lp.triage_cap() < lp.TRIAGE_PER_HOUR
    here = registry.get(backend)
    monkeypatch.setitem(registry.BACKENDS, backend, replace(here, discovered_models=None))
    lp._default_call("p", "s", 12.0)
    assert asked.pop() == {"prompt": "p", "provider": backend, "model": model, "effort": "low",
                           "system_prompt": "s", "timeout": browser_pills.CLI_CALL_TIMEOUT_S}
    # A cheap model the account does not list: the agent's own default.
    monkeypatch.setitem(registry.BACKENDS, backend, replace(here, discovered_models=lambda h: (Model("big", "Big"),)))
    lp._default_call("p", "s", 12.0)
    assert asked.pop()["model"] is None


def test_the_real_route_takes_every_helper_the_registry_can_name(tmp_path, monkeypatch):
    """Through `/api/ai` itself, the CLI run alone replaced."""
    from fastapi.testclient import TestClient

    from fused_render import agent_oneshot
    from fused_render.server import create_app

    client = TestClient(create_app(start_dir=str(tmp_path)))
    ran = []

    async def run(spec, timeout, on_spawn=None):
        ran.append((spec.backend, spec.model))
        return "yes"

    monkeypatch.setattr(agent_oneshot, "prepare", lambda backend, model, *a, **k: agent_oneshot.OneShot(
        backend=backend, model=model, argv=[], env={}, stdin="", stdout=None, stderr=None, parse=None,
        cleanup=lambda: None))
    monkeypatch.setattr(agent_oneshot, "run_async", run)

    class _Client:
        @staticmethod
        def text(prompt, model=None, provider=None, effort=None, system_prompt=None, timeout=0):
            body = {"prompt": prompt, "provider": provider, "effort": effort, "systemPrompt": system_prompt}
            r = client.post("/api/ai", headers={"X-Fused": "1"}, json={**body, **({"model": model} if model else {})})
            assert r.status_code == 200, r.text
            return r.json()["result"]["text"]

    monkeypatch.setattr(permission_risk, "_fused_ai", lambda: _Client)
    for backend in registry.ORDER[1:]:
        _agents(backend, claude=False, **{backend: True})
        if registry.helper_id():
            assert browser_pills._default_call("p", "s", 25.0) == "yes"
    assert [b for b, _m in ran] == ["copilot", "codex", "gemini"]


@pytest.mark.parametrize("backend", ["opencode", "cursor"])
def test_an_agent_the_route_cannot_run_is_no_helper(asked, backend):
    _agents(backend, claude=False, **{backend: True, "codex": True})
    assert registry.helper_id() == ""                     # not Codex, though it is on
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
    assert registry.helper_id() == "claude" and prefs._call_lookups_available()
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
    _agents("codex", claude=False, codex=True)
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


def test_the_lookup_setting_says_whether_a_lookup_can_run():
    assert prefs._call_lookups_available()
    _agents("codex", claude=False, codex=True)
    assert not prefs._call_lookups_available()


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


# ---- starting to listen needs a card of its own (Codex, Gemini, OpenCode) -------------------------


def _server_of(tmp_path, monkeypatch, backend, mode, stub):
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
    getattr(agent, "_%s_argv" % backend)(str(run_dir), False, mode, "sess-1", "", "", [], str(target))
    spec = json.load(open(run_dir / "mcp.json"))["mcpServers"][agent.PERMISSION_SERVER]
    s = MCPServer([sys.executable, os.path.abspath(SERVER), str(run_dir / "perm"), "--no-approve"],
                  env={"FUSED_EXPERT_UNATTENDED": "", **spec["env"]})
    s.initialize()
    return s, run_dir / "perm"


def _card(perm, name, decision="allow", on=True, tool="browser_listen", age=0.0, **extra):
    import json
    import os
    import time

    (perm / (name + ".req.json")).write_text(json.dumps(
        {"id": name, "tool": "mcp__fused_render__" + tool, "input": {"on": on}}))
    res = perm / (name + ".res.json")
    res.write_text(json.dumps({"decision": decision, **extra}))
    os.utime(res, (time.time() - age,) * 2)


@pytest.mark.parametrize("mode", ["default", "acceptEdits", "auto"])
@pytest.mark.parametrize("backend", ["codex", "gemini", "opencode"])
def test_listening_starts_only_on_a_card_the_person_just_allowed(tmp_path, monkeypatch, backend, mode):
    from test_browser_drive import _Stub

    stub = _Stub(body={"listening": True, "lines": []})
    s, perm = _server_of(tmp_path, monkeypatch, backend, mode, stub)

    def call(name="browser_listen", **args):
        return s.call("tools/call", {"name": name, "arguments": args})["result"]

    def refused():
        res = call(on=True)
        return res.get("isError") and "press the ear" in res["content"][0]["text"] and stub.requests == []

    try:
        assert refused()                                    # Auto, or any call no card was shown for
        _card(perm, "a1", decision="deny")
        _card(perm, "a2", tool="browser_click")
        _card(perm, "a3", on=False)                         # allowed to STOP
        _card(perm, "a4", on="false")                       # Gemini's card carries the title's bare text
        _card(perm, "a5", age=600.0)                        # an old Allow
        assert refused()
        # Reading and stopping are as they were.
        assert not call("browser_transcript").get("isError") and not call(on=False).get("isError")
        assert [r[2]["op"] for r in stub.requests] == ["transcript", "off"]
        stub.requests.clear()
        _card(perm, "b1", scope="session")
        if backend == "gemini":                             # its card names the tool alone
            (perm / "b1.req.json").write_text('{"tool": "browser_listen(on: true)", "input": {"on": "true"}}')
        assert not call(on=True).get("isError")
        assert [r[2] for r in stub.requests] == [{"op": "on", "chat": "sess-1"}]
        stub.requests.clear()
        assert refused()                                    # one Allow, one start; an "always" is not a card
    finally:
        s.close()
        stub.close()


@pytest.mark.parametrize("backend", ["copilot", "cursor"])
def test_copilot_and_cursor_listen_as_before(tmp_path, monkeypatch, backend):
    from test_browser_drive import _Stub

    stub = _Stub(body={"listening": True, "lines": []})
    s, _perm = _server_of(tmp_path, monkeypatch, backend, "auto", stub)
    try:
        assert not s.call("tools/call", {"name": "browser_listen", "arguments": {"on": True}})["result"].get("isError")
        assert [r[2] for r in stub.requests] == [{"op": "on", "chat": "sess-1"}]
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
        want = {"fused_render_" + t: "ask" for t in agent.BROWSER_ROSTER} if on and asks else {}
        assert rows == {**cfg.PERMISSIONS[mode], **want}
