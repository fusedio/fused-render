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
    _BEFORE.update(threading.enumerate())   # the threads themselves: an ident is reused once its thread ends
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
    for key in prefs.BROWSER_LEGACY_KEYS + ("browser_listen_voices_enabled", prefs.BROWSER_ASSIST_KEY):
        prefs.write_pref(key, True)
    prefs.write_pref(prefs.BROWSER_KEY, False)
    return ws


def _tree(root):
    return {os.path.join(d, f): os.stat(os.path.join(d, f)).st_mtime_ns for d, _s, fs in os.walk(root) for f in fs}


#: What other tests of this process left running before this one began.
_BEFORE: set = set()


def _running():
    return [t.name for t in threading.enumerate() if THREADS.match(t.name) and t not in _BEFORE]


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


# ---- "Assisted calls and suggested actions" off while Browser stays on (D1815) ------------------------

#: The parked family's own routes; every other browser route is the tabs'.
PARKED = re.compile(r"^/api/browser/(listen(?!/voices)|calls$|actions$|pills|call-)")


@pytest.fixture
def parked(left_over):
    prefs.write_pref(prefs.BROWSER_KEY, True)
    prefs.write_pref(prefs.BROWSER_ASSIST_KEY, False)
    return left_over


def test_parked_routes_refuse_and_the_tabs_own_answer(parked):
    app = create_app(start_dir=str(parked))
    held = [r for r in _browser_routes(app) if PARKED.match(r[1])]
    assert len(held) == 10
    with TestClient(app) as client:
        for method, path in held:
            r = client.request(method, path, headers=H, **({} if method == "GET" else {"json": {}}))
            assert (r.status_code, r.json()) == (409, {"error": browser_gate.ASSIST_OFF}), (method, path)
        assert client.get("/api/browser/history").status_code == 200
        assert client.get("/api/browser/profiles").status_code == 200
        r = client.post("/api/browser/drive", headers=H, json={"op": "nonsense"})
        assert r.status_code != 409 or r.json()["error"] not in (browser_gate.OFF, browser_gate.ASSIST_OFF)
        assert client.get("/api/config").json()["browser_assist_enabled"] is False
        prefs.write_pref(prefs.BROWSER_ASSIST_KEY, True)
        assert client.get("/api/browser/calls", headers=H).status_code == 200


def _mac_app(agent, monkeypatch, ws):
    monkeypatch.setattr(agent, "_workspace_dir", lambda: str(ws))
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:9")
    monkeypatch.setattr(agent.sys, "platform", "darwin")
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", "desktop-v1")


@pytest.mark.parametrize("on", [False, True])
def test_a_chat_keeps_the_driving_tools_and_gets_the_call_tools_only_with_the_switch(parked, tmp_path, monkeypatch, on):
    from test_claude_app_state import _spawn

    prefs.write_pref(prefs.BROWSER_ASSIST_KEY, on)
    agent = _agent()
    _mac_app(agent, monkeypatch, parked)
    run = tmp_path / "run"
    run.mkdir()
    env = json.load(open(agent._write_mcp_config(str(run), pane=False, chat_id="chat-one")))[
        "mcpServers"][agent.PERMISSION_SERVER]["env"]
    server = _server(tmp_path, env)
    try:
        names = {t["name"] for t in server.call("tools/list")["result"]["tools"]}
    finally:
        server.close()
    assert {"browser_open", "browser_read", "browser_click", "browser_screenshot", "browser_show"} <= names
    calls = {"browser_listen", "browser_transcript", "calls_list"}
    assert names & calls == (calls if on else set())
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))     # never the app's real run tree
    argv, _ = _spawn(agent, monkeypatch, str(tmp_path))
    text = argv[argv.index("--append-system-prompt") + 1]
    assert "USE THE BROWSER" in text and "Never join a video" in text
    allowed = [a for a in argv if "browser_transcript" in a or "calls_list" in a]
    browser = text[text.index(" BROWSER:"):]
    said = re.search(r"CALLS:|browser_listen|browser_transcript|calls_list|video call|listen to a call|meeting notes", browser)
    assert bool(said) is on and bool(allowed) is on


def test_an_old_call_line_keeps_its_files_and_loses_open(parked):
    text = record.history_lines("chat-one", [])[0][0]["text"]
    assert "[Transcript](" in text and "[Notes](" in text and "fused:call-breakouts" not in text
    assert browser_voices.listing() == [] and browser_pills.answer("https://a.example/")["pills"] == []


def test_switched_off_alone_a_listening_tab_stops_and_pills_ask_no_more(parked, monkeypatch):
    asked = []
    monkeypatch.setattr(browser_pills, "call_model", lambda *a, **k: asked.append(1) or "[]")
    with TestClient(create_app(start_dir=str(parked))) as client:
        put = lambda on: client.put("/api/prefs", json={prefs.BROWSER_ASSIST_KEY: on}, headers=H)  # noqa: E731
        assert put(True).status_code == 200
        closed = []
        monkeypatch.setitem(browser_listen._SESSIONS, (1, "w1"), type("S", (), {
            "close": lambda self, why, hard=False: closed.append((why, hard))})())
        assert put(False).status_code == 200
        assert closed == [("preference off", True)] and not browser_listen._SESSIONS
        browser_pills.queue_refine(str(parked / "browser" / "Personal"), "a.example", "", {"site": "a.example"})
        browser_pills.wait_idle()
        assert asked == []
        assert client.get("/api/browser/history").status_code == 200    # the tabs are untouched


def test_an_off_overtaken_by_another_windows_on_still_ends_the_listening_there_was(parked, monkeypatch):
    prefs.write_pref(prefs.BROWSER_ASSIST_KEY, True)
    order, closed = [], []
    monkeypatch.setattr(browser_listen, "unprime_all", lambda: order.append("unprime"))
    monkeypatch.setattr(browser_listen, "prime_all", lambda: order.append("prime"))
    monkeypatch.setitem(browser_listen._SESSIONS, (1, "w1"), type("S", (), {
        "close": lambda self, why, hard=False: closed.append((why, hard))})())
    # The other window's "on" lands between this write and its clean-up.
    monkeypatch.setattr(browser_voices, "opted_out", lambda: prefs.write_pref(prefs.BROWSER_ASSIST_KEY, True))
    with TestClient(create_app(start_dir=str(parked))) as client:
        assert client.put("/api/prefs", json={prefs.BROWSER_ASSIST_KEY: False}, headers=H).status_code == 200
    assert closed == [("preference off", True)] and not browser_listen._SESSIONS
    assert order == ["unprime", "prime"]          # the tabs of the newer "on" keep the registry


def test_a_breakout_follow_up_still_running_is_stopped_with_the_switch(parked, monkeypatch):
    from fused_render import browser_call_answers, project_queue

    prefs.write_pref(prefs.BROWSER_ASSIST_KEY, True)
    folder = browser_call_answers.breakout_cwd("w1")
    stopped = []
    agent = type("A", (), {
        "_live_runs_in": staticmethod(lambda f: iter([{"run_id": "r1"}] if f == folder else [])),
        "_cancel": staticmethod(lambda run: stopped.append(run))})
    monkeypatch.setattr(project_queue, "agent_module", lambda: agent)
    with TestClient(create_app(start_dir=str(parked))) as client:
        put = lambda on: client.put("/api/prefs", json={prefs.BROWSER_ASSIST_KEY: on}, headers=H)  # noqa: E731
        assert put(True).status_code == 200 and stopped == []
        assert put(False).status_code == 200
        end = time.time() + 5
        while not stopped and time.time() < end:
            time.sleep(0.02)
    assert stopped == ["r1"]
