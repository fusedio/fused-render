"""The browser-tab tools end to end over MCP: a task session through the per-run permission server
(claude_agent/permission_server.py -> /api/browser-tabs/agent/tool) and an expert session through its
`expert_browser` server (bots/botmcp.py -> /api/experts/<id>/expert_browser/*), both against a real server
with a FakeHost engine. Also how agent.py and experts/launch.py switch them on."""
from _experts_conftest import *  # noqa: F401,F403 — app_home, client, make_expert
import json
import os
import sys
import time

import pytest

from _mcp_stdio import MCPServer
from fused_render.browser_tabs import host, profiles, tabs, tools
from fused_render.experts import launch, store
from fused_render.shell import prefs
from test_browser_tabs_page import Page
from tests._browser_tabs_fake import FakeHost

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PERMISSION_SERVER = os.path.join(ROOT, "fused_render", "claude_agent", "permission_server.py")
BOTMCP = os.path.join(ROOT, "fused_render", "bots", "botmcp.py")
SESSION = "sess-mcp-1"


@pytest.fixture(autouse=True)
def _idle(monkeypatch):
    monkeypatch.setattr(store, "live_runs", lambda home: [])


@pytest.fixture
def world(client, tmp_path, monkeypatch):
    """A real server with the flag on, a FakeHost page, a profile and a temp RUNS root."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True, raising=False)
    profiles.reset_for_tests()
    tabs.reset_for_tests()
    tools.reset_for_tests()
    fake = FakeHost()
    fake.threaded = True
    Page(fake)
    host.set_host(fake)
    work = profiles.create("Work")
    yield agent, client, fake, work
    tabs.reset_for_tests()
    tools.reset_for_tests()
    profiles.reset_for_tests()
    host.set_host(None)


def _run_dir(agent, run_id, meta, expert=False):
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(os.path.join(run_dir, "perm"), exist_ok=True)
    with open(os.path.join(run_dir, "meta.json"), "w") as f:
        json.dump(meta, f)
    if expert:
        with open(os.path.join(run_dir, "expert.json"), "w") as f:
            json.dump({"kind": "main"}, f)
    return run_dir


def _answer_card(perm, decision, timeout=20.0):
    """Wait for the one unanswered card in `perm`, answer it the way `agent._decide` does (atomically), and
    return the request."""
    deadline = time.monotonic() + timeout
    while True:
        names = os.listdir(perm) if os.path.isdir(perm) else []
        open_ = [n[:-9] for n in names if n.endswith(".req.json") and n[:-9] + ".res.json" not in names]
        req = None
        if open_:
            req_id = open_[0]
            try:  # experts/launch.py writes the request in place: half-written reads as "not yet"
                with open(os.path.join(perm, req_id + ".req.json")) as f:
                    req = json.load(f)
            except ValueError:
                req = None
        if req is not None:
            tmp = os.path.join(perm, req_id + ".tmp")
            with open(tmp, "w") as f:
                json.dump({"decision": decision, "scope": "once"}, f)
            os.replace(tmp, os.path.join(perm, req_id + ".res.json"))
            return req
        assert time.monotonic() < deadline, "no card was raised"
        time.sleep(0.02)


def _text(res):
    return "\n".join(c["text"] for c in res["content"] if c["type"] == "text")


def _mouse(fake):
    return [p["type"] for _, _, p in fake.sent("Input.dispatchMouseEvent")]


# ----------------------------------------------------------- task sessions ---
def _perm_server(agent, client, run_dir, token):
    s = MCPServer([sys.executable, PERMISSION_SERVER, os.path.join(run_dir, "perm")], env={
        "FUSED_RENDER_BROWSER_ORIGIN": client.base, "FUSED_RENDER_BROWSER_TOKEN": token,
        "FUSED_RENDER_ORIGIN": "", "FUSED_RENDER_PERMISSION_TIMEOUT": "60"})
    s.initialize()
    return s


def test_write_mcp_config_stamps_the_switch_only_with_the_flag(world, tmp_path, monkeypatch):
    agent, client, fake, work = world
    monkeypatch.setattr(agent, "_home_dir", lambda: str(tmp_path / "apphome"))
    os.makedirs(tmp_path / "apphome")
    run_dir = _run_dir(agent, "20261215-111111-aaaaaa", {"session_id": SESSION})

    def env(**kw):
        with open(agent._write_mcp_config(run_dir, **kw)) as f:
            return json.load(f)["mcpServers"][agent.PERMISSION_SERVER]["env"]

    assert "FUSED_RENDER_BROWSER_ORIGIN" not in env()
    with open(tmp_path / "apphome" / "prefs.json", "w") as f:
        json.dump({"browser_tabs_enabled": True}, f)
    e = env()
    assert e["FUSED_RENDER_BROWSER_ORIGIN"] == client.base
    with open(os.path.join(run_dir, agent._BROWSER_TOKEN_FILE)) as f:
        assert e["FUSED_RENDER_BROWSER_TOKEN"] == json.load(f)["token"]
    assert oct(os.stat(os.path.join(run_dir, agent._BROWSER_TOKEN_FILE)).st_mode & 0o777) == "0o600"
    # Not for a breakout, an expert's own session (it has expert_browser) or an unattended run.
    assert "FUSED_RENDER_BROWSER_ORIGIN" not in env(handoff_dir=str(tmp_path))
    assert "FUSED_RENDER_BROWSER_ORIGIN" not in env(extra_servers={"expert_services": {"command": "x"}})
    assert "FUSED_RENDER_BROWSER_ORIGIN" not in env(extra_env={"FUSED_EXPERT_UNATTENDED": "1"})


def test_tools_list_has_the_browser_tools_only_with_the_switch(world, tmp_path):
    agent, client, fake, work = world
    run_dir = _run_dir(agent, "20261215-111111-bbbbbb", {"session_id": SESSION})
    for env, want in (({}, False), ({"FUSED_RENDER_BROWSER_ORIGIN": client.base}, True)):
        s = MCPServer([sys.executable, PERMISSION_SERVER, os.path.join(run_dir, "perm")],
                      env={"FUSED_RENDER_BROWSER_ORIGIN": "", **env})
        try:
            s.initialize()
            names = [t["name"] for t in s.call("tools/list")["result"]["tools"]]
            assert (set(tools.TOOLS) <= set(names)) is want and (not set(tools.TOOLS) & set(names)) is not want
            if not want:
                err = s.call("tools/call", {"name": "browser_tabs", "arguments": {}})
                assert "error" in err
        finally:
            s.close()


def test_a_task_drives_a_tab_and_its_risky_click_takes_the_chat_s_card(world):
    agent, client, fake, work = world
    profiles.set_grants(work["id"], [{"kind": "task", "id": "*"}])
    run_dir = _run_dir(agent, "20261215-121212-cccccc", {"session_id": SESSION})
    s = _perm_server(agent, client, run_dir, agent._browser_token(run_dir))
    try:
        def call(name, timeout=30, **args):
            return s.call("tools/call", {"name": name, "arguments": args}, timeout=timeout)["result"]

        listing = json.loads(_text(call("browser_tabs")))
        assert listing["profiles"] == [{"id": work["id"], "name": "Work"}]
        out = _text(call("browser_open", profile="Work", url="a.test"))
        tid = out.split()[3]
        assert tabs.get(tid)["opener"] == {"kind": "task", "id": SESSION}  # the run's session, from its secret
        assert "url: https://a.test/" in _text(call("browser_observe", tab=tid))

        perm = os.path.join(run_dir, "perm")
        pending = s.send_async("tools/call", {"name": "browser_click", "arguments": {"tab": tid, "ref": "sb2"}})
        req = _answer_card(perm, "deny")
        assert req["tool"] == "mcp__fused_render__browser_click"
        assert req["input"]["site"] == "a.test" and req["input"]["action"] == 'click "Send"' and req["input"]["tab"] == tid
        res = pending.result(30)["result"]
        assert res["isError"] and _text(res).startswith('DENIED by the user: click "Send"') and _mouse(fake) == []

        pending = s.send_async("tools/call", {"name": "browser_click", "arguments": {"tab": tid, "ref": "sb2"}})
        _answer_card(perm, "allow")
        res = pending.result(30)["result"]
        assert not res["isError"], _text(res)
        assert _mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
        assert _text(res).startswith("ok, now at https://a.test/next")
    finally:
        s.close()


def test_a_task_with_a_wrong_secret_gets_nothing(world):
    agent, client, fake, work = world
    profiles.set_grants(work["id"], [{"kind": "task", "id": "*"}])
    run_dir = _run_dir(agent, "20261215-131313-dddddd", {"session_id": SESSION})
    agent._browser_token(run_dir)
    s = _perm_server(agent, client, run_dir, "f" * 48)
    try:
        res = s.call("tools/call", {"name": "browser_tabs", "arguments": {}})["result"]
        assert res["isError"] and "HTTP 403" in _text(res) and "Work" not in _text(res)
    finally:
        s.close()


# --------------------------------------------------------- expert sessions ---
def test_session_servers_offer_expert_browser_only_with_the_flag_and_never_to_a_learning_run(world, monkeypatch):
    s = make_expert()
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: False, raising=False)
    assert "expert_browser" not in launch.spec(f"{s.id}:main", s.home)["mcp_servers"]
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True, raising=False)
    for kind in ("main", "breakout"):
        entry = launch.spec(f"{s.id}:{kind}", s.home)["mcp_servers"]["expert_browser"]
        assert entry["args"][4:] == [f"api/experts/{s.id}/expert_browser", "expert_browser"]
    assert "expert_browser" not in launch.spec(f"{s.id}:update", s.home)["mcp_servers"]


def _botmcp(client, spec_id, token, run_id=""):
    s = MCPServer([sys.executable, BOTMCP, client.base, spec_id, token, f"api/experts/{spec_id}/expert_browser",
                   "expert_browser"], env={"FUSED_RENDER_RUN_ID": run_id})
    s.initialize()
    return s


def test_an_expert_drives_a_tab_through_its_server_and_the_card_is_asked_on_claude_too(world):
    agent, client, fake, work = world
    s = make_expert()
    profiles.set_grants(work["id"], [{"kind": "expert", "id": s.id}])
    run_id = "20261215-141414-eeeeee"
    run_dir = _run_dir(agent, run_id, {"file": s.home, "backend": "claude"}, expert=True)
    token = launch.new_token(s.id)
    mcp = _botmcp(client, s.id, token, run_id)
    try:
        def call(name, timeout=30, **args):
            return mcp.call("tools/call", {"name": name, "arguments": args}, timeout=timeout)["result"]

        names = [t["name"] for t in mcp.call("tools/list")["result"]["tools"]]
        assert names == list(tools.TOOLS)
        out = _text(call("browser_open", profile=work["id"], url="https://a.test/"))
        tid = out.split()[3]
        assert tabs.get(tid)["opener"] == {"kind": "expert", "id": s.id}
        call("browser_observe", tab=tid)
        pending = mcp.send_async("tools/call", {"name": "browser_click", "arguments": {"tab": tid, "ref": "sb2"}})
        req = _answer_card(os.path.join(run_dir, "perm"), "allow")
        assert req["tool"] == "mcp__expert_browser__browser_click" and req["input"]["action"] == 'click "Send"'
        res = pending.result(30)["result"]
        assert not res["isError"], _text(res)
        assert _mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
    finally:
        mcp.close()
    # No run id: nobody can be asked, so the risky click is refused, not run.
    mcp = _botmcp(client, s.id, token)
    try:
        mcp.call("tools/call", {"name": "browser_observe", "arguments": {"tab": tid}}, timeout=30)
        res = mcp.call("tools/call", {"name": "browser_click", "arguments": {"tab": tid, "ref": "sb2"}},
                       timeout=30)["result"]
        assert res["isError"] and "cannot be asked" in _text(res) and len(_mouse(fake)) == 3
    finally:
        mcp.close()


def test_the_expert_door_needs_the_expert_s_token_and_its_grant(world):
    agent, client, fake, work = world
    s, other = make_expert(), make_expert("Other", "x")
    profiles.set_grants(work["id"], [{"kind": "expert", "id": other.id}])
    path = f"/api/experts/{s.id}/expert_browser"
    assert client.get(path + "/tools")[0] == 403
    assert client.get(path + "/tools?token=" + launch.new_token(other.id))[0] == 403
    token = launch.new_token(s.id)
    st, _, body = client.post(path + "/tool", {"name": "browser_tabs", "args": {}, "token": launch.new_token(other.id)})
    assert st == 403
    st, _, body = client.post(path + "/tool", {"name": "browser_tabs", "args": {}, "token": token})
    listing = json.loads(json.loads(body)["content"][0]["text"])
    assert st == 200 and listing["profiles"] == [] and "Work" not in body.decode()  # granted to Other, not to s
