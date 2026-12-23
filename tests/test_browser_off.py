"""BROWSER OFF MEANS ABSENT (D1803): with the Experimental "Browser" switch off
nothing of the browser and call family is served, offered to the model, running
or written — also in a workspace left over from when it was on. No model, no
engine, no audio."""
import json
import os
import re
import threading
import time

import pytest
from fastapi.testclient import TestClient
from test_browser_drive import _agent
from test_claude_terminal_tools import _server

from fused_render import browser_call_record as record
from fused_render import browser_listen, browser_pills, browser_voices, launcher
from fused_render.experts import home as hm
from fused_render.experts import paths, store
from fused_render.server import browser_gate, create_app
from fused_render.server import templates as server_templates
from fused_render.shell import browser_profiles as bp
from fused_render.shell import prefs, recently_closed

H = {"X-Fused": "1"}
PID = "bp_0123456789ab"
#: The threads of the family, by the names they are started under.
THREADS = re.compile(r"^(listen-|call-|browser-pills|browser-history|expert-update)")


@pytest.fixture
def left_over(monkeypatch, tmp_path):
    """A workspace used with Browser on, then switched off; per-feature keys
    of older builds and "Remember voices" still on in the preferences."""
    _BEFORE.clear()
    _BEFORE.update(t.ident for t in threading.enumerate())
    ws = tmp_path / "ws"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_DIR", str(ws))
    monkeypatch.setattr(bp, "browser_dir", lambda: str(ws / "browser"))
    bp._LIST_MEMO.update(key=None, rows=[])
    prof = ws / "browser" / "Personal"
    (prof / ".fused").mkdir(parents=True)
    (prof / "calls").mkdir()
    (prof / ".fused" / "profile.json").write_text(json.dumps({"id": PID, "colour": "blue"}))
    (prof / "github.com.fusedsite").write_text(json.dumps({"v": 1, "site": "github.com"}))
    call = prof / "calls" / "2026-12-22-meet.google.com.md"
    call.write_text("# Call\n\n- 10:00:00 **Ada:** private words\n")
    (prof / "calls" / "voices.json").write_text(json.dumps({"v": 1, "voices": {"Ada": {"vector": [1], "last": 1}}}))
    (ws / "browser" / record.STORE_NAME).write_text(json.dumps({"sessions": {"chat-one": {"rev": 1, "calls": [
        {"id": "c1", "site": "meet.google.com", "file": str(call), "notes": str(call)[:-3] + "-notes.md",
         "started": 1.8e9, "ended": 1.8e9 + 600, "state": "saved", "answered": 2,
         "breakouts": [{"session": "b" * 12, "file": str(ws)}]}]}}}))
    for key in prefs.BROWSER_LEGACY_KEYS + ("browser_listen_voices_enabled",):
        prefs.write_pref(key, True)
    prefs.write_pref(prefs.BROWSER_KEY, False)
    return ws


def _tree(root):
    return {os.path.join(d, f): os.stat(os.path.join(d, f)).st_mtime_ns for d, _s, fs in os.walk(root) for f in fs}


#: What other tests of this process left running before this one began.
_BEFORE: set = set()


def _running():
    return [t.name for t in threading.enumerate() if THREADS.match(t.name) and t.ident not in _BEFORE]


def _browser_routes(app):
    return sorted((m.upper(), path) for path, ops in app.openapi()["paths"].items()
                  if path.startswith("/api/browser/") for m in ops)


def test_every_browser_route_refuses_the_same_way_and_a_session_writes_nothing(left_over, tmp_path):
    app = create_app(start_dir=str(left_over))
    routes = _browser_routes(app)
    assert len(routes) >= 30
    before = _tree(left_over / "browser")
    with TestClient(app) as client:
        for method, path in routes:
            url = path.replace("{profile_id}", PID)
            kw = {} if method in ("GET", "DELETE") else {"json": {"url": "https://a.example/", "name": "x"}}
            r = client.request(method, url, headers=H, **kw)
            assert (r.status_code, r.json()) == (409, {"error": browser_gate.OFF}), (method, path)
        assert client.get("/api/config").json()["browser_tabs_enabled"] is False
        assert client.get("/api/experts").status_code == 200
        client.get("/api/tasks")
        assert _running() == []
    assert _tree(left_over / "browser") == before
    assert not os.path.exists(os.path.join(prefs.storage.home_dir(), "browser-history.json"))


def test_the_model_is_offered_nothing(left_over, tmp_path, monkeypatch):
    agent = _agent()
    monkeypatch.setattr(agent, "_workspace_dir", lambda: str(left_over))
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:9")
    monkeypatch.setattr(agent.sys, "platform", "darwin")
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", "desktop-v1")
    # The chat the calls were heard in: RESUMED, it gets no more than any other.
    assert agent._calls_note("chat-one") == "" and not agent._browser_tools_supported()
    run = tmp_path / "run"
    run.mkdir()
    path = agent._write_mcp_config(str(run), pane=False, chat_id="chat-one")
    env = json.load(open(path))["mcpServers"][agent.PERMISSION_SERVER]["env"]
    assert [k for k in env if "BROWSER" in k or "CALLS" in k] == []
    server = _server(tmp_path, env)
    try:
        names = [t["name"] for t in server.call("tools/list")["result"]["tools"]]
        # A tool the chat used before is an ordinary "unknown tool" answer.
        gone = server.call("tools/call", {"name": "browser_snapshot", "arguments": {}})
    finally:
        server.close()
    assert "approve" in names and not [n for n in names if n.startswith(("browser_", "calls_"))]
    assert "error" in gone or gone["result"].get("isError")


def test_the_spawned_prompt_says_nothing_of_it(left_over, monkeypatch, tmp_path):
    from test_claude_app_state import _spawn

    agent = _agent()
    monkeypatch.setattr(agent, "_workspace_dir", lambda: str(left_over))
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:9")
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", "desktop-v1")
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))     # never the app's real run tree
    argv, _ = _spawn(agent, monkeypatch, str(tmp_path))
    text = argv[argv.index("--append-system-prompt") + 1]
    assert not re.search(r"BROWSER|CALLS:|browser_|calls_list", text)
    assert not [a for a in argv if "browser_" in a or "calls_list" in a]


def test_the_shipped_browser_expert_is_nowhere_until_the_switch_is_back(left_over):
    os.makedirs(paths.state_root(), exist_ok=True)
    prefs.write_pref(prefs.BROWSER_KEY, True)
    mine = store.create("Browser notes", "My own", "", None)
    shipped = store.create("Browser", "Sites", "", None)
    hm.write_json(os.path.join(paths.state_root(), "shipped.json"), {"browser": {"id": shipped.id, "hashes": {}}})
    assert {s.id for s in store.all()} == {mine.id, shipped.id}
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert [s.id for s in store.all()] == [mine.id] and store.find("Browser") is None
    assert os.path.isdir(shipped.home)
    prefs.write_pref(prefs.BROWSER_KEY, True)
    assert store.find("Browser").id == shipped.id


def test_what_is_left_behind_reads_as_plain_files(left_over):
    site = str(left_over / "browser" / "Personal" / "github.com.fusedsite")
    modes = lambda: [e["mode"] for e in server_templates._templates_for(site, False)[0]]  # noqa: E731
    assert "fusedsite" not in modes() and modes() == ["code"]
    assert launcher._file_row(site, False)["name"] == "github.com.fusedsite"
    assert browser_voices.listing() == []
    # An old chat's call line: the files still open, nothing on it is dead.
    turns, _ = record.history_lines("chat-one", [])
    assert "[Transcript](" in turns[0]["text"] and "[Notes](" in turns[0]["text"]
    assert "2 questions answered" in turns[0]["text"] and "fused:call-breakouts" not in turns[0]["text"]
    # Never shared, whatever the switch says.
    assert bp.is_private(site)
    prefs.write_pref(prefs.BROWSER_KEY, True)
    assert modes()[0] == "fusedsite" and launcher._file_row(site, False)["name"] == "github.com"
    assert "fused:call-breakouts" in record.history_lines("chat-one", [])[0][0]["text"]


def test_a_closed_web_tab_is_not_reopened(left_over):
    prefs.write_pref(prefs.BROWSER_KEY, True)
    recently_closed.push({"kind": "tab", "url": "/tasks", "index": 1})
    recently_closed.push({"kind": "tab", "url": "/browser?url=https%3A%2F%2Fa.example", "index": 2})
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert recently_closed.pop()["url"] == "/tasks"
    assert not recently_closed.has() and recently_closed.pop() is None
    prefs.write_pref(prefs.BROWSER_KEY, True)
    assert recently_closed.has()


def test_switched_off_in_a_session_everything_stops_at_once(left_over, monkeypatch):
    asked, gate = [], threading.Event()

    def slow(*a, **k):
        asked.append(1)
        gate.wait(5)
        return '["One", "Two", "Three"]'

    monkeypatch.setattr(browser_pills, "call_model", slow)
    with TestClient(create_app(start_dir=str(left_over))) as client:
        assert client.put("/api/prefs", json={prefs.BROWSER_KEY: True}, headers=H).status_code == 200
        assert client.get("/api/browser/history").status_code == 200
        closed = []
        monkeypatch.setitem(browser_listen._SESSIONS, (1, "w1"), type("S", (), {
            "close": lambda self, why, hard=False: closed.append((why, hard))})())
        folder = str(left_over / "browser" / "Personal")
        for site in ("a.example", "b.example", "c.example"):
            browser_pills.queue_refine(folder, site, "", {"site": site})
        while not asked:
            time.sleep(0.01)
        assert _running()
        before = _tree(left_over / "browser")
        assert client.put("/api/prefs", json={prefs.BROWSER_KEY: False}, headers=H).status_code == 200
        gate.set()
        assert closed == [("preference off", True)] and not browser_listen._SESSIONS
        browser_pills.wait_idle()
        end = time.time() + 5
        while _running() and time.time() < end:
            time.sleep(0.02)
        assert _running() == [] and len(asked) == 1        # the queued ones never went out
        assert _tree(left_over / "browser") == before      # …and the late answer was not kept
        assert client.get("/api/browser/history").status_code == 409


@pytest.mark.parametrize("mode", ["default", "acceptEdits", "auto"])
@pytest.mark.parametrize("backend", ["codex", "gemini", "opencode"])
def test_the_other_agents_are_launched_as_before_it_existed(left_over, monkeypatch, tmp_path, backend, mode):
    """D1814: arguments, tool server env, prompt and injected config carry nothing of the browser or a call."""
    agent = _agent()
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", "test")
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:1")
    monkeypatch.setattr(agent.sys, "platform", "darwin")
    monkeypatch.setattr(agent, "_s3_tools_supported", lambda: False)
    monkeypatch.setattr(agent, "_shots_dir", lambda: {"error": "none"})
    monkeypatch.setattr(agent, "_%s_bin" % backend, lambda: "/bin/" + backend)
    monkeypatch.setattr(agent._opencode_config(), "local_models", lambda: [])
    run, target = tmp_path / "run", tmp_path / "target"
    run.mkdir()
    target.mkdir()
    argv = getattr(agent, "_%s_argv" % backend)(str(run), False, mode, "sess-1", "", "", [], str(target))
    env = json.loads((run / "mcp.json").read_text())["mcpServers"][agent.PERMISSION_SERVER]["env"]
    assert set(env) == {"FUSED_RENDER_PERMISSION_TIMEOUT", "PYTHONUTF8", "FUSED_RENDER_CANVAS_SHOT_TIMEOUT",
                        "FUSED_RENDER_TERMINAL_ORIGIN"}
    written = "".join(p.read_text() for p in run.rglob("*") if p.is_file()) + " ".join(argv)
    assert not re.search(r"browser_|BROWSER|LISTEN|calls_list|ask_tools|approval_mode", written)
    if backend == "codex":
        assert [a.split("=")[0] for a in argv[3::2]] == ["mcp_servers.fused_render." + k
                                                         for k in ("command", "args", "env")]
        assert agent._stamped_browser_note(str(run), "codex") == ""
    if backend == "opencode":
        spawn = {}
        agent._opencode_env(spawn, str(run))
        cfg = agent._opencode_config()
        assert json.loads(spawn[cfg.CONTENT_ENV])["permission"] == cfg.PERMISSIONS[mode]
