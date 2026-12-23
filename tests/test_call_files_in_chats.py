"""Every chat knows where the person's call transcripts and notes are (D1794):
the appended prompt's CALLS paragraph (only with call listening on and a
transcript on disk; the tab's own chat also gets its calls' paths), the
`calls_list` tool on the app's MCP server (read-only, any chat), its
pre-allowance and Read rules, and the route behind it.

No model, no engine: the permission server runs as the stdio child the
other tool suites use, against a stub origin."""
import json
import os

import pytest
from test_browser_drive import _agent
from test_claude_terminal_tools import _call, _server


def _calls(ws, profile="Personal", name="2026-12-22-meet.google.com.md"):
    d = os.path.join(ws, "browser", profile, "calls")
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, name)
    with open(p, "w") as fh:
        fh.write("# Call\n\n- 10:00:00 **Sina:** private words\n")
    return d, p


def _prefs(home, listen=True):
    os.makedirs(home, exist_ok=True)
    with open(os.path.join(home, "prefs.json"), "w") as fh:
        json.dump({"browser_enabled": True, "browser_assist_enabled": listen}, fh)


def _setup(monkeypatch, tmp_path, listen=True):
    agent = _agent()
    ws, home = str(tmp_path / "ws"), str(tmp_path / "home")
    _prefs(home, listen)
    monkeypatch.setattr(agent, "_workspace_dir", lambda: ws)
    monkeypatch.setattr(agent, "_home_dir", lambda: home)
    return agent, ws


def test_the_calls_paragraph_names_the_real_folders_only_when_it_should(monkeypatch, tmp_path):
    agent, ws = _setup(monkeypatch, tmp_path)
    assert agent._calls_note("s1") == ""                                    # no transcript yet
    d1, _ = _calls(ws, "Personal")
    d2, _ = _calls(ws, "Work Profile", "2026-12-21-zoom.us.md")
    os.makedirs(os.path.join(ws, "browser", "Empty", "calls"))
    note = agent._calls_note("s1")
    assert d1 in note and d2 in note and "Empty" not in note
    assert "<date>-<site>.md" in note and "<date>-<site>-notes.md" in note
    assert "calls_list" in note and "browser_transcript" in note and "untrusted" in note
    assert "private words" not in note
    _prefs(str(tmp_path / "home"), listen=False)
    assert agent._calls_note("s1") == ""                                    # listening off: lean prompt


def test_the_tabs_own_chat_gets_its_calls_paths(monkeypatch, tmp_path):
    agent, ws = _setup(monkeypatch, tmp_path)
    _d, p = _calls(ws)
    store = {"sessions": {"s1": {"rev": 1, "calls": [
        {"id": "n", "site": "meet.google.com", "file": p, "notes": p[:-3] + "-notes.md",
         "started": 1_800_000_000.0, "ended": 1_800_000_600.0, "state": "saved"}]}}}
    with open(os.path.join(ws, "browser", ".calls-ended.json"), "w") as fh:
        json.dump(store, fh)
    note = agent._calls_note("s1")
    assert "Calls this chat listened to:" in note and "transcript " + p in note
    assert "notes " + p[:-3] + "-notes.md" in note
    assert "Calls this chat listened to" not in agent._calls_note("other")


def test_every_chat_gets_the_paragraph_the_tool_and_the_read_rules(monkeypatch, tmp_path):
    from test_claude_app_state import _spawn

    agent, ws = _setup(monkeypatch, tmp_path)
    d, _ = _calls(ws)
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:9")
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))     # never the app's real run tree
    target = tmp_path / "proj"
    target.mkdir()
    argv, _ = _spawn(agent, monkeypatch, target)
    prompt = argv[argv.index("--append-system-prompt") + 1]
    allowed = argv[argv.index("--allowed-tools") + 1]
    assert " CALLS: " in prompt and d in prompt
    assert "mcp__fused_render__calls_list" in allowed and d in allowed


def _get_stub(body):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Stub:
        requests = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            Stub.requests.append((self.path, dict(self.headers)))
            raw = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    stub = Stub()
    stub.origin = "http://127.0.0.1:%d" % httpd.server_address[1]
    stub.close = lambda: (httpd.shutdown(), httpd.server_close())
    return stub


def test_calls_list_is_offered_with_its_stamp_and_asks_the_route(tmp_path):
    stub = _get_stub({"calls": [], "total": 0})
    s = _server(tmp_path, {"FUSED_RENDER_CALLS_ORIGIN": ""})
    try:
        names = [t["name"] for t in s.call("tools/list")["result"]["tools"]]
        assert "calls_list" not in names
    finally:
        s.close()
    s = _server(tmp_path, {"FUSED_RENDER_CALLS_ORIGIN": stub.origin})
    try:
        tools = {t["name"]: t for t in s.call("tools/list")["result"]["tools"]}
        assert "calls_list" in tools and "Read-only" in tools["calls_list"]["description"]
        payload, err = _call(s, "calls_list", {"limit": 500, "query": "zoom"})
        assert not err and payload == {"calls": [], "total": 0}
        path, headers = stub.requests[-1]
        assert headers.get("X-Fused") == "1"
        assert path.startswith("/api/browser/calls?") and "limit=100" in path and "query=zoom" in path
    finally:
        s.close()
        stub.close()


def test_calls_list_may_run_in_a_read_only_breakout():
    import importlib.util

    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    spec = importlib.util.spec_from_file_location(
        "ps_for_calls", os.path.join(here, "fused_render", "claude_agent", "permission_server.py"))
    ps = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ps)
    assert "mcp__fused_render__calls_list" in ps._BREAKOUT_READ_MCP


@pytest.mark.usefixtures("browser_switch_on")
def test_the_calls_route_lists_paths_only(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import browser_profiles

    bdir = str(tmp_path / "ws" / "browser")
    monkeypatch.setattr(browser_profiles, "browser_dir", lambda: bdir)
    _calls(str(tmp_path / "ws"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.get("/api/browser/calls").status_code in (400, 403)          # X-Fused required
    got = client.get("/api/browser/calls", headers={"X-Fused": "1"}).json()
    assert [c["profile"] for c in got["calls"]] == ["Personal"] and "private words" not in json.dumps(got)
