"""The chat's browser tools (D1745): the pure parts of `browser_drive`, the
route's guard, and the `browser_*` tools on the per-run permission server.

The engine half (a real tab on screen) is exercised by the native harness,
not here: these tests need no AppKit.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from fused_render import browser_drive as drive
from test_claude_terminal_tools import _call, _server

BROWSER_TOOLS = ["browser_" + op for op in ("read", "open", "find", "click", "type", "select", "press",
                                              "scroll", "hover", "back", "forward", "wait",
                                              "highlight", "screenshot", "click_at", "tabs", "use_tab",
                                              "show")]
OWN = "http://127.0.0.1:1777"


# ---- open: which addresses ------------------------------------------------------------


@pytest.mark.parametrize("url", [
    "https://www.google.com/search?q=fused%20io",
    "http://example.com/",
    "http://127.0.0.1:18862/a.html",   # a local site on another port
])
def test_open_accepts_web_addresses(url):
    assert drive.check_open_url(url, OWN) == url


@pytest.mark.parametrize("url", [
    "", None, 42, "file:///etc/hosts", "javascript:alert(1)", "data:text/html,hi",
    "about:blank", "chrome://settings", "www.google.com", "https://", "http://a b.com/",
])
def test_open_refuses_everything_but_http_s(url):
    with pytest.raises(drive.Refused) as exc:
        drive.check_open_url(url, OWN)
    assert exc.value.status == 400


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:1777/tasks", "http://localhost:1777/", "http://[::1]:1777/x",
])
def test_open_refuses_the_apps_own_origin(url):
    with pytest.raises(drive.Refused, match="Fused Render itself"):
        drive.check_open_url(url, OWN)


def test_run_validates_before_touching_the_app():
    def main(fn):
        raise AssertionError("must not reach the app")

    for body, status in [({"op": "zoom"}, 400), ({"op": "open", "url": "file:///x"}, 400),
                         ({"op": "click", "ref": "#btn"}, 400), ({"op": "click"}, 400),
                         ({"op": "click", "text": " "}, 400), ({"op": "find"}, 400),
                         ({"op": "select", "ref": "sb1"}, 400), ({"op": "press"}, 400),
                         ({"op": "scroll", "direction": "sideways"}, 400),
                         ({"op": "type", "ref": "sb1"}, 400),
                         ({"op": "type", "ref": "sb1", "text": "x" * (drive.MAX_TYPE + 1)}, 400)]:
        with pytest.raises(drive.Refused) as exc:
            drive.run(body, main=main, own_origin=OWN)
        assert exc.value.status == status, body


@pytest.mark.parametrize("body", [{"op": "read"}, {"op": "back"}, {"op": "click", "ref": "sb1"},
                                  {"op": "type", "ref": "sb1", "text": "x"}])
def test_without_a_page_the_model_is_told_to_open_one(body):
    with pytest.raises(drive.Refused) as exc:
        drive.run(body, main=lambda fn: None, own_origin=OWN)
    assert exc.value.status == 409 and str(exc.value) == drive.NO_PAGE


class _FakeOwner:
    def __init__(self, url):
        self.url = url

    def view_state(self, vid):
        return {"url": self.url, "loading": False, "back": False}


@pytest.mark.parametrize("url", [None, "about:blank"])
def test_a_blank_tab_is_no_page_for_read(url):
    owner = _FakeOwner(url)

    def main(fn):
        return (owner, "w1") if fn is drive._on_screen else fn()

    with pytest.raises(drive.Refused) as exc:
        drive.run({"op": "read"}, main=main, own_origin=OWN)
    assert str(exc.value) == drive.NO_PAGE


def test_open_with_no_window_says_so():
    with pytest.raises(drive.Refused) as exc:
        drive.run({"op": "open", "url": "https://example.com/"}, main=lambda fn: None, own_origin=OWN)
    assert exc.value.status == 409 and str(exc.value) == drive.NO_WINDOW


# ---- the snapshot ---------------------------------------------------------------------


def test_snapshot_caps_text_and_elements_and_formats_refs():
    els = [{"ref": "sb%d" % i, "tag": "a", "text": "link %d" % i, "x": 1, "y": 1, "backend": i}
           for i in range(1, drive.MAX_ELEMENTS + 11)]
    els.append({"tag": "a", "text": "no ref"})
    snap = drive.shape_snapshot({"url": "https://x.test/", "title": "X"}, els,
                                "t" * (drive.MAX_TEXT + 5), loading=True)
    assert snap["url"] == "https://x.test/" and snap["title"] == "X"
    assert len(snap["text"]) == drive.MAX_TEXT and snap["text_truncated"] is True
    assert len(snap["elements"]) == drive.MAX_ELEMENTS
    assert snap["elements_total"] == drive.MAX_ELEMENTS + 10
    assert snap["elements"][0] == 'sb1 a "link 1"'
    assert snap["loading"] is True
    json.dumps(snap)


def test_snapshot_small_page_has_no_flags():
    snap = drive.shape_snapshot({}, [], "hello")
    assert snap == {"url": "", "title": "", "text": "hello", "elements": [], "elements_total": 0}


# ---- the adapter the bots' page code runs on --------------------------------------------


def test_engine_session_call_and_call_many():
    sent = []

    def transport(calls, timeout):
        sent.append((list(calls), timeout))
        return [RuntimeError("%s: nope" % m) if m == "Bad.x" else {"m": m, **p} for m, p in calls]

    ws = drive.EngineSession(transport, timeout=7)
    assert ws.call("Runtime.evaluate", expression="1") == {"m": "Runtime.evaluate", "expression": "1"}
    assert sent[-1][1] == 7
    ws.call("Page.x", _timeout=3)
    assert sent[-1][1] == 3
    with pytest.raises(RuntimeError, match="nope"):
        ws.call("Bad.x")
    out = ws.call_many([("A.a", {"i": i}) for i in range(5)] + [("Bad.x", {})], chunk=4)
    assert len(out) == 6 and isinstance(out[-1], RuntimeError) and out[0]["i"] == 0
    assert [len(c) for c, _ in sent[-2:]] == [4, 2]


def test_bots_eval_runs_unchanged_over_the_adapter():
    def transport(calls, timeout):
        return [{"result": {"value": {"url": "https://x.test/", "title": "T"}}} for _ in calls]

    ops = drive._page_ops()
    assert ops._where(drive.EngineSession(transport)) == {"url": "https://x.test/", "title": "T"}

    def raising(calls, timeout):
        return [{"exceptionDetails": {"text": "boom"}} for _ in calls]

    with pytest.raises(RuntimeError, match="boom"):
        ops._eval(drive.EngineSession(raising), "x")


# ---- the route ------------------------------------------------------------------------


@pytest.mark.usefixtures("browser_switch_on")
def test_route_needs_the_fused_header(tmp_path):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app

    client = TestClient(create_app(start_dir=str(tmp_path)), base_url="http://127.0.0.1:1777", client=("127.0.0.1", 5000))
    r = client.post("/api/browser/drive", json={"op": "read"})
    assert r.status_code == 403
    r = client.post("/api/browser/drive", json={"op": "nope"}, headers={"X-Fused": "1"})
    assert r.status_code == 400 and "op must be" in r.json()["error"]


@pytest.mark.usefixtures("browser_switch_on")
@pytest.mark.parametrize("path", ["/api/browser/drive", "/api/browser/listen"])
def test_driving_and_listening_answer_this_machine_under_its_own_name_only(tmp_path, monkeypatch, path):
    """A page that re-points its name at 127.0.0.1 is same-origin with the
    server and sends X-Fused: its Host gives it away. The app's own tool
    server (its FUSED_RENDER_BROWSER_ORIGIN is a loopback address) passes."""
    from fastapi.testclient import TestClient

    from fused_render import browser_listen
    from fused_render.claude_agent import permission_server
    from fused_render.server import create_app

    monkeypatch.setattr(drive, "run", lambda body: {"ran": True})
    monkeypatch.setattr(browser_listen, "tool", lambda body: {"ran": True})
    app = create_app(start_dir=str(tmp_path))

    def asked(base, peer="127.0.0.1"):
        return TestClient(app, base_url=base, client=(peer, 5000)).post(path, json={}, headers={"X-Fused": "1"}).status_code

    assert asked("http://127.0.0.1:1777") == asked("http://localhost:1777") == 200
    assert asked("http://rebound.example:1777") == asked("http://127.0.0.1:1777", "192.168.1.9") == 403
    monkeypatch.setenv("FUSED_RENDER_BROWSER_ORIGIN", "http://127.0.0.1:1777")
    assert asked(permission_server._browser_origin()) == 200


# ---- the tools on the permission server --------------------------------------------------


class _Stub:
    def __init__(self, status=200, body=None):
        stub = self
        self.requests = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                stub.requests.append((self.path, dict(self.headers), json.loads(self.rfile.read(n) or b"{}")))
                raw = json.dumps(body if body is not None else {"url": "https://x.test/", "title": "X",
                                                                 "text": "hi", "elements": []}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.origin = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def test_browser_tools_absent_without_the_origin(tmp_path):
    s = _server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": "", "FUSED_RENDER_TERMINAL_ORIGIN": ""})
    try:
        names = [t["name"] for t in s.call("tools/list")["result"]["tools"]]
        assert not set(names) & set(BROWSER_TOOLS)
        res = s.call("tools/call", {"name": "browser_read", "arguments": {}})
        assert "error" in res
    finally:
        s.close()


def test_browser_tools_listed_and_forwarded_with_the_origin(tmp_path):
    stub = _Stub()
    s = _server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin, "FUSED_RENDER_TERMINAL_ORIGIN": ""})
    try:
        tools = s.call("tools/list")["result"]["tools"]
        names = [t["name"] for t in tools]
        assert names[-len(BROWSER_TOOLS):] == BROWSER_TOOLS
        desc = {t["name"]: t["description"] for t in tools}
        assert all("untrusted" in desc[n] and "on screen" in desc[n] for n in BROWSER_TOOLS)
        assert "CAN browse" in desc["browser_read"] and "$353" in desc["browser_find"]
        assert "google.com/search?q=" in desc["browser_open"]
        assert "password" in desc["browser_type"]
        payload, is_error = _call(s, "browser_type", {"ref": "sb3", "text": "hi", "submit": True, "junk": 1})
        assert not is_error and payload["title"] == "X"
        path, headers, body = stub.requests[-1]
        assert path == "/api/browser/drive" and headers.get("X-Fused") == "1"
        assert body == {"op": "type", "ref": "sb3", "text": "hi", "submit": True}
        _call(s, "browser_type", {"ref": "sb3", "text": "4829", "user_asked": True})
        assert stub.requests[-1][2] == {"op": "type", "ref": "sb3", "text": "4829", "user_asked": True}
        _call(s, "browser_back")
        assert stub.requests[-1][2] == {"op": "back"}
    finally:
        s.close()
        stub.close()


def test_browser_tool_refusal_is_a_tool_error(tmp_path):
    stub = _Stub(409, {"error": drive.NO_PAGE})
    s = _server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin})
    try:
        payload, is_error = _call(s, "browser_read")
        assert is_error and "browser_open" in payload["error"]
    finally:
        s.close()
        stub.close()


# ---- agent.py stamps the origin only where it applies -------------------------------------


def _agent():
    from test_claude_app_state import _load

    return _load("agent")


@pytest.mark.parametrize("on,platform,desktop,expected", [
    (True, "darwin", "desktop-v1", True),
    (False, "darwin", "desktop-v1", False),
    (True, "linux", "desktop-v1", False),
    (True, "darwin", "", False),
])
def test_agent_offers_browser_tools_only_with_the_switch_in_the_mac_app(
        tmp_path, monkeypatch, on, platform, desktop, expected):
    agent = _agent()
    (tmp_path / "prefs.json").write_text(json.dumps({"browser_enabled": on}))
    monkeypatch.setattr(agent, "_home_dir", lambda: str(tmp_path))
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:1777")
    monkeypatch.setattr(agent.sys, "platform", platform)
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", desktop)
    assert agent._browser_tools_supported() is expected
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    for kw, offered in [({}, expected), ({"handoff_dir": str(tmp_path / "h")}, False),
                        ({"approve": False}, False)]:
        path = agent._write_mcp_config(str(run_dir), pane=False, chat_id="sess-1", **kw)
        env = json.load(open(path))["mcpServers"][agent.PERMISSION_SERVER]["env"]
        assert ("FUSED_RENDER_BROWSER_ORIGIN" in env) is offered, kw
        assert env.get("FUSED_RENDER_BROWSER_CHAT") == ("sess-1" if offered else None), kw


def test_browser_tools_are_never_pre_allowed(monkeypatch, tmp_path):
    from test_claude_app_state import _spawn

    agent = _agent()
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: True)
    target = tmp_path / "notes"
    target.mkdir()
    argv, _ = _spawn(agent, monkeypatch, target)
    allowed = argv[argv.index("--allowed-tools") + 1] if "--allowed-tools" in argv else ""
    assert "browser_" not in allowed


# ---- the "being driven" mark ---------------------------------------------------------------


def test_marks_one_stretch_for_a_run_of_calls():
    m = drive.Marks()
    assert m.start("t") is True          # the mark goes on
    g1 = m.end("t")
    assert m.start("t") is False         # a call within the tail: still on
    assert m.expire("t", g1) is False    # the first call's tail: a call is running
    g2 = m.end("t")
    assert m.expire("t", g1) is False    # stale tail
    assert m.expire("t", g2) is True     # the last call's tail: off
    assert m.expire("t", g2) is False    # once
    assert m.start("t") is True          # a new stretch


def test_marks_are_per_tab():
    m = drive.Marks()
    m.start("a")
    ga = m.end("a")
    assert m.start("b") is True
    assert m.expire("a", ga) is True
    gb = m.end("b")
    assert m.expire("b", gb) is True


# ---- a chat is bound to its tab ------------------------------------------------------------


class _Owner:
    def __init__(self, views):
        self.views = set(views)

    def has_view(self, vid):
        return vid in self.views


def _main(fn):
    return fn()


def test_a_bound_chat_goes_to_its_tab_until_it_closes():
    drive._BOUND.clear()
    owner = _Owner({"w1"})
    drive._bind("s1", drive._Tab(owner, "w1", _main))
    tab = drive._bound_tab(_main, "s1", "read")
    assert tab is not None and tab.vid == "w1" and tab.owner is owner
    assert drive._bound_tab(_main, "s2", "read") is None       # another chat: not bound
    owner.views.clear()                                          # the tab closed
    with pytest.raises(drive.Refused) as exc:
        drive._bound_tab(_main, "s1", "click")
    assert exc.value.status == 409 and str(exc.value) == drive.GONE
    assert drive._bound_tab(_main, "s1", "open") is None         # the next open binds anew
    drive._bind("s1", drive._Tab(owner, "w1", _main))
    owner.views.clear()
    assert drive._bound_tab(_main, "s1", "open") is None


class _Reached(Exception):
    """`run` settled on a tab."""


def _landing(monkeypatch, owner, on_screen, chat_tabs=None):
    """`run` up to the tab it settles on -> that tab's view id."""
    chat_tabs = chat_tabs or {}
    monkeypatch.setattr(drive, "_find_tab", lambda main: drive._Tab(owner, on_screen, main))
    monkeypatch.setattr(drive, "_chat_tab", lambda main, chat: (
        drive._Tab(owner, chat_tabs[chat], main) if chat in chat_tabs else None))
    monkeypatch.setattr(drive, "_open_new", lambda main, url: drive._Tab(owner, "new", main))
    monkeypatch.setattr(drive, "_with_page", lambda tab: tab)
    monkeypatch.setattr(drive, "_another_chats", lambda tab, chat: False)

    def land(op, **args):
        def reached(self, chat=""):
            raise _Reached(self.vid)
        monkeypatch.setattr(drive._Tab, "mark", reached)
        with pytest.raises(_Reached) as exc:
            drive.run({"op": op, "chat": "s1", **args}, main=_main, own_origin="")
        return str(exc.value)
    owner.take_person_log = lambda vid: []
    return land


def test_a_chat_whose_tab_closed_never_moves_to_the_tab_on_screen(monkeypatch):
    drive._BOUND.clear()
    drive._LOST.clear()
    owner = _Owner({"w1", "mail"})
    land = _landing(monkeypatch, owner, "mail")
    assert land("read") == "mail"                                # never bound: the tab on screen
    drive._bind("s1", drive._Tab(owner, "w1", _main))
    owner.views.discard("w1")
    for op in ("read", "read", "back"):                          # a retry is refused as the first was
        with pytest.raises(drive.Refused) as exc:
            drive.run({"op": op, "chat": "s1"}, main=_main, own_origin="")
        assert str(exc.value) == drive.GONE
    assert land("open", url="https://a.test/") == "new"          # not loaded over the tab on screen
    with pytest.raises(drive.Refused):                           # that open never finished: still no tab
        drive.run({"op": "read", "chat": "s1"}, main=_main, own_origin="")
    owner.views.add("new")
    for i in range(drive.MAX_BOUND + 1):                         # however many chats came since
        drive._bind("n%d" % i, drive._Tab(owner, "new", _main))
    with pytest.raises(drive.Refused):
        drive.run({"op": "read", "chat": "s1"}, main=_main, own_origin="")
    drive._bind("s1", drive._Tab(owner, "new", _main))
    assert land("read") == "new"
    drive._BOUND.pop("s1")                                       # another chat took it (`use_tab`)
    drive._TAKEN.add("s1")
    for said in (drive.TAKEN, drive.GONE, drive.GONE):
        with pytest.raises(drive.Refused) as exc:
            drive.run({"op": "read", "chat": "s1"}, main=_main, own_origin="")
        assert str(exc.value) == said
    assert land("open", url="https://a.test/") == "new"
    drive._BOUND.clear()
    drive._LOST.clear()


def test_a_chat_whose_tab_closed_may_return_to_the_tab_it_started_on(monkeypatch):
    drive._BOUND.clear()
    drive._LOST.clear()
    owner = _Owner({"home", "mail"})
    land = _landing(monkeypatch, owner, "mail", {"s1": "home"})
    drive._bind("s1", drive._Tab(owner, "w1", _main))
    with pytest.raises(drive.Refused):
        drive.run({"op": "read", "chat": "s1"}, main=_main, own_origin="")
    assert land("read") == "home"
    drive._BOUND.clear()
    drive._LOST.clear()


def test_a_new_tab_is_never_the_one_already_on_screen(monkeypatch):
    owner, other = _Owner({"mail"}), _Owner({"bank"})
    ids = iter([["mail"], ["mail"], ["mail"], ["mail", "new"]])   # the host takes a moment to make it
    owner.view_ids = lambda: next(ids)
    owner.open_shown = lambda url: True
    monkeypatch.setattr(drive, "_front_window", lambda: owner)
    # The person went to another window meanwhile.
    monkeypatch.setattr(drive, "_find_tab", lambda main: drive._Tab(other, "bank", main))
    monkeypatch.setattr(drive.time, "sleep", lambda s: None)
    tab = drive._open_new(_main, "https://a.test/")
    assert tab.owner is owner and tab.vid == "new"


def test_bindings_are_capped_oldest_first():
    drive._BOUND.clear()
    owner = _Owner(set())
    for i in range(drive.MAX_BOUND + 3):
        drive._bind("s%d" % i, drive._Tab(owner, "w%d" % i, _main))
    assert len(drive._BOUND) == drive.MAX_BOUND and "s0" not in drive._BOUND
    drive._BOUND.clear()


def test_the_tool_server_names_its_chat(tmp_path):
    stub = _Stub()
    s = _server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin, "FUSED_RENDER_BROWSER_CHAT": "sess-1"})
    try:
        _call(s, "browser_read")
        assert stub.requests[-1][2] == {"op": "read", "chat": "sess-1"}
    finally:
        s.close()
        stub.close()


def test_the_cursor_takes_no_input_and_needs_no_inline_style():
    js = drive._CURSOR_FN
    assert "'pointer-events', 'none', 'important'" in js and "aria-hidden" in js
    assert "<style" not in js and "setAttribute('style'" not in js   # CSSOM only: a strict CSP allows it
    assert "attachShadow({mode: 'closed'})" in js and "documentElement" in js
    assert str(drive.CURSOR_LINGER_MS) in js


# ---- the person touched the page -------------------------------------------------------------


def test_person_block_says_what_they_did_never_what_they_typed():
    log = [{"how": "click", "role": "link", "text": "Shopping"},
           {"how": "type", "role": "field", "text": "Search"},
           {"how": "type", "role": "field", "text": "", "private": True},
           {"how": "key:Enter", "role": "field", "text": "Search"},
           {"how": "click", "role": "button", "text": ""},
           {"how": "nav", "url": "https://www.myntra.com/men-boots"}]
    block = drive.person_block(log, "https://www.myntra.com/men-boots", "Men boots")
    assert block == (
        'Since your last action the person: 1. clicked link "Shopping" 2. typed in field "Search" '
        '3. typed in a private field 4. pressed Enter in field "Search" 5. clicked a button '
        '6. went to myntra.com, "Men boots" The snapshot below is the page as it is now.')
    assert drive.person_block([]) == ""
    # a move whose page is not the current one: the site alone
    assert drive.person_block([{"how": "nav", "url": "https://a.test/x"}], "https://b.test/", "B").endswith(
        "1. went to a.test The snapshot below is the page as it is now.")


def test_person_text_is_capped():
    block = drive.person_block([{"how": "click", "role": "link", "text": "x" * 200}])
    assert 'clicked link "' + "x" * 60 + '"' in block and "x" * 61 not in block


def test_a_chat_started_on_a_tab_acts_on_that_tab_first(monkeypatch):
    drive._BOUND.clear()
    owner = _Owner({"w1", "w2"})
    seen = []

    def main(fn):
        seen.append(fn)
        return fn()

    import types
    import sys as _sys

    fake = types.SimpleNamespace(chat_tab=lambda chat: (owner, "w2") if chat == "s9" else None,
                                 on_screen_tab=lambda: (owner, "w1"))
    monkeypatch.setitem(_sys.modules, "fused_render.browser_views", fake)
    import fused_render
    monkeypatch.setattr(fused_render, "browser_views", fake, raising=False)
    assert drive._chat_tab(main, "s9").vid == "w2"
    assert drive._chat_tab(main, "other") is None
    assert drive._chat_tab(main, "") is None


# ---- the full tool set -----------------------------------------------------------------------


def test_check_args_per_op():
    assert drive.check_args("read", {"offset": 80}) == {"offset": 80}
    assert drive.check_args("read", {"offset": -3}) == {"offset": 0}
    assert drive.check_args("find", {"text": " $353 "}) == {"text": "$353"}
    assert drive.check_args("click", {"text": "Frontier $353"}) == {"text": "Frontier $353", "accept": False}
    assert drive.check_args("click", {"ref": "sb4", "accept": True}) == {"ref": "sb4", "accept": True}
    assert drive.check_args("select", {"ref": "sb2", "option": "Economy"}) == {"ref": "sb2", "option": "Economy"}
    assert drive.check_args("press", {"key": "Shift+Tab"}) == {"key": "Shift+Tab", "accept": False}
    assert drive.check_args("scroll", {}) == {"direction": "down"}
    assert drive.check_args("scroll", {"ref": "sb9"}) == {"ref": "sb9"}
    assert drive.check_args("wait", {"seconds": 99}) == {"seconds": drive.MAX_WAIT_S}
    assert drive.check_args("wait", {"text": "Results"}) == {"text": "Results", "seconds": drive.MAX_WAIT_S}
    assert drive.check_args("wait", {}) == {"seconds": 2.0}


def test_key_strokes_reuse_the_bots_table():
    down, up = drive.key_strokes("Enter")
    assert down["key"] == "Enter" and down["windowsVirtualKeyCode"] == 13 and up["type"] == "keyUp"
    down, _ = drive.key_strokes("shift+tab")
    assert down["key"] == "Tab" and down["modifiers"] == 8
    assert drive.key_strokes("esc")[0]["key"] == "Escape"


def test_snapshot_pages_its_elements():
    els = [{"ref": "sb%d" % i, "tag": "a", "text": str(i)} for i in range(1, 151)]
    first = drive.shape_snapshot({}, els, "")
    assert len(first["elements"]) == drive.MAX_ELEMENTS and "offset=%d" % drive.MAX_ELEMENTS in first["elements_more"]
    rest = drive.shape_snapshot({}, els, "", offset=drive.MAX_ELEMENTS)
    assert rest["elements_offset"] == drive.MAX_ELEMENTS and "elements_more" not in rest
    assert rest["elements"][0].startswith("sb%d " % (drive.MAX_ELEMENTS + 1))


def test_sensitive_fields_cover_passwords_cards_and_codes():
    js = drive._SENSITIVE_FN
    for hint in ("password", "cc-(number", "cvc", "card.?number", "security.?code", "data-testid",
                 "one-time-code", "\\botp\\b", "\\bpin\\b", "return 'code'"):
        assert hint in js


def test_highlight_args_and_overlay_rules():
    assert drive.check_args("highlight", {"ref": "sb3", "label": "  Type your password here  "}) == {
        "ref": "sb3", "label": "Type your password here", "pulse": False}
    assert drive.check_args("highlight", {"text": "Pay now"}) == {"text": "Pay now", "label": "", "pulse": False}
    with pytest.raises(drive.Refused):
        drive.check_args("highlight", {})
    js = drive._HIGHLIGHT_FN
    assert "'pointer-events', 'none'" in js and "aria-hidden" in js and "attachShadow({mode: 'closed'})" in js
    assert "<style" not in js and str(drive.MARK_LINGER_MS) in js and "pointerdown" in js


class _Releaser:
    def __init__(self, got):
        self.got = got

    def release_dialogs(self, vid):
        return self.got


def test_report_tells_dialogs_failures_and_blank_pages():
    tab = drive._Tab(_Releaser({"dialogs": [{"kind": "alert", "text": "Saved", "answer": "ok"},
                                            {"kind": "confirm", "text": "Delete?", "answer": "cancel"}],
                                "failed": None}), "w1", _main)
    out = {"url": "https://x.test/"}
    drive._report(tab, out)
    assert out["dialogs"] == ["alert: Saved", "confirm (cancelled): Delete?"] and "blank" not in out
    tab = drive._Tab(_Releaser({"dialogs": [], "failed": {"code": -105, "text": "net::ERR_NAME_NOT_RESOLVED"}}), "w1", _main)
    out = {"url": "https://nope.invalid/"}
    drive._report(tab, out)
    assert out["error"].startswith("The page could not be loaded: net::ERR_NAME_NOT_RESOLVED")
    tab = drive._Tab(_Releaser({"dialogs": [], "failed": None}), "w1", _main)
    out = {"url": "about:blank"}
    drive._report(tab, out)
    assert "blank page" in out["blank"]


def test_a_private_fields_value_never_reaches_the_snapshot():
    els = [{"ref": "sb1", "tag": "input", "type": "password", "name": "pw", "empty": False, "value": "hunter2"},
           {"ref": "sb2", "tag": "input", "type": "text", "name": "cardnumber", "empty": False, "value": "4111"},
           {"ref": "sb3", "tag": "input", "type": "text", "name": "note", "empty": False, "value": "hello"}]
    snap = drive.shape_snapshot({}, els, "")
    blob = " ".join(snap["elements"])
    assert "hunter2" not in blob and "4111" not in blob and "hello" in blob


def test_one_tab_script_only_redirects_a_tools_featureless_open():
    js = drive._SAME_TAB_FN
    assert "window.__fusedToolAct && !f" in js and "orig.apply(this, arguments)" in js
    assert "setAttribute('target', '_self')" in js and "_(self|top|parent)" in js
    assert "__fusedToolAct = 0" in drive._SAME_TAB_OFF_JS


def test_the_overlays_accent_is_the_apps_accent_token():
    import re

    tokens = open(os.path.join(os.path.dirname(drive.__file__), "..", "frontend", "src", "styles", "tokens.css")).read()
    first = re.search(r"--accent:\s*(#[0-9A-Fa-f]{3,8})\s*;", tokens).group(1)
    assert drive.ACCENT.lower() == first.lower()
    for js in (drive._CURSOR_FN, drive._HIGHLIGHT_FN):
        assert drive.ACCENT in js and drive.EDGE in js


# ---- see, click at a point, and point when stuck ---------------------------------------------


def test_screenshot_and_click_at_args():
    assert drive.check_args("screenshot", {}) == {"full_page": False}
    assert drive.check_args("screenshot", {"ref": "sb2", "full_page": True}) == {"ref": "sb2", "full_page": True}
    assert drive.check_args("click_at", {"x": 10, "y": 20.5}) == {"x": 10.0, "y": 20.5, "accept": False}
    for bad in ({}, {"x": -1, "y": 2}, {"x": "3", "y": 4}, {"x": True, "y": 1}):
        with pytest.raises(drive.Refused):
            drive.check_args("click_at", bad)
    assert drive.check_args("highlight", {"ref": "sb1", "pulse": True})["pulse"] is True


def test_points_map_from_the_last_screenshot():
    assert drive.point_on_page(None, 50, 60) == (50, 60, False)
    assert drive.point_on_page({"scale": 0.5, "x0": 0, "y0": 0, "page": False}, 100, 40) == (200.0, 80.0, False)
    assert drive.point_on_page({"scale": 2.0, "x0": 10, "y0": 300, "page": True}, 40, 20) == (30.0, 310.0, True)


def test_points_of_a_stale_screenshot_are_refused():
    view = {"scale": 1.0, "x0": 0, "y0": 0, "page": False, "url": "https://a.test/", "sx": 0, "sy": 600}
    assert drive.shot_stale(None, "https://a.test/", 0, 0) == ""
    assert drive.shot_stale(view, "https://a.test/", 0, 600.4) == ""
    assert "scrolled" in drive.shot_stale(view, "https://a.test/", 0, 0)
    assert "changed" in drive.shot_stale(view, "https://a.test/next", 0, 600)
    page = dict(view, page=True)
    assert drive.shot_stale(page, "https://a.test/", 0, 0) == ""  # page coordinates: a scroll is fine


def test_masks_cover_private_fields_and_never_style_the_page():
    js = drive._MASK_JS
    assert "attachShadow({mode: 'closed'})" in js and "'pointer-events', 'none'" in js
    assert "password" in js and "cc-" in js and "one-time-code" in js
    assert "held" in js and "covered" in js
    # The same field rules as a click, into shadow roots and frames, and a
    # box counts only when it is on top and outside the top layer.
    assert drive._SENSITIVE_FN in js and "data-testid" in js
    assert "el.shadowRoot" in js and "contentDocument" in js
    assert "elementsFromPoint(cx, cy)" in js and "':modal'" in js and "':popover-open'" in js
    hl = drive._HIGHLIGHT_FN
    assert "iterations: Infinity" in hl and "this.style" not in hl and "el.style" not in hl


def test_stuck_line_points_at_highlight():
    assert "browser_highlight" in drive.STUCK
    assert set(drive.ACT_OPS) >= {"click", "type", "click_at"}
    # A point click may open a tab (followed) and drops the one-tab flag after.
    assert "click_at" in drive.PRESS_OPS and set(drive.PRESS_OPS) <= set(drive.ACT_OPS)


def _argv_prompt(monkeypatch, tmp_path, offered):
    from test_claude_app_state import _spawn

    agent = _agent()
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: offered)
    target = tmp_path / "notes"
    target.mkdir(exist_ok=True)
    argv, _run_dir = _spawn(agent, monkeypatch, target)
    return agent, argv[argv.index("--append-system-prompt") + 1]


def test_the_system_prompt_says_to_use_the_browser_exactly_when_offered(monkeypatch, tmp_path):
    agent, prompt = _argv_prompt(monkeypatch, tmp_path, True)
    assert "BROWSER:" in prompt and "USE THE BROWSER" in prompt
    for name in agent.BROWSER_TOOL_NAMES:
        assert "mcp__fused_render__" + name in prompt
    _agent2, prompt = _argv_prompt(monkeypatch, tmp_path, False)
    assert "BROWSER:" not in prompt and "browser_open" not in prompt


def test_every_browser_tool_says_whose_tab_in_its_first_sentence(tmp_path):
    stub = _Stub()
    s = _server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin})
    try:
        tools = [t for t in s.call("tools/list")["result"]["tools"] if t["name"].startswith("browser_")]
        assert tools and all("real browser tab in this app" in t["description"].split(". ")[0] for t in tools)
    finally:
        s.close()
        stub.close()


def test_the_settle_round_trip_is_throttled_like_the_pages_own_timers():
    # A zero-delay timer is not throttled in a hidden page (measured); a
    # delayed one is, so the page's due timers run before it.
    assert "setTimeout(() => r(true), 50)" in drive._TIMERS_RAN_JS
    assert drive._THROTTLED_S > 0.05 and drive._NAV_SHOW_S > 0
    assert "this.click()" in drive._DOM_CLICK_FN


def test_a_closed_shadow_roots_private_inputs_are_found():
    pw = {"nodeName": "INPUT", "backendNodeId": 7, "attributes": ["type", "password"]}
    otp = {"nodeName": "INPUT", "backendNodeId": 8, "attributes": ["autocomplete", "one-time-code"]}
    plain = {"nodeName": "INPUT", "backendNodeId": 9, "attributes": ["name", "q"]}
    tree = {"nodeName": "#document", "children": [
        {"nodeName": "HTML", "children": [
            {"nodeName": "INPUT", "backendNodeId": 1, "attributes": ["type", "password"]},   # light DOM: the masks see it
            {"nodeName": "X-LOGIN", "shadowRoots": [{"shadowRootType": "closed", "children": [pw, plain]}]},
            {"nodeName": "X-OPEN", "shadowRoots": [{"shadowRootType": "open", "children": [
                {"nodeName": "INPUT", "backendNodeId": 2, "attributes": ["type", "password"]}]}]},
            {"nodeName": "IFRAME", "contentDocument": {"nodeName": "#document", "children": [
                {"nodeName": "X-CODE", "shadowRoots": [{"shadowRootType": "closed", "children": [
                    {"nodeName": "DIV", "children": [otp]}]}]}]}},
        ]}]}
    assert sorted(drive.closed_private_fields(tree)) == [7, 8]
    assert drive.private_attrs(["data-testid", "card-number"]) and drive.private_attrs(["autocomplete", "cc-exp"])
    assert not drive.private_attrs(["type", "search", "name", "q"])


def test_only_keys_that_type_are_checked_against_the_focused_field():
    assert drive.press_types(drive.key_strokes("7")) and drive.press_types(("insert", "12"))
    for key in ("Enter", "Tab", "Escape", "ArrowDown", "Backspace"):
        assert not drive.press_types(drive.key_strokes(key)), key
    js = drive._FOCUS_KIND_JS
    assert drive._SENSITIVE_FN in js and "shadowRoot.activeElement" in js and "return 'frame'" in js


def test_a_point_click_asks_devtools_what_is_there():
    assert "{frame: true}" in drive._POINT_KIND_FN and drive._SENSITIVE_FN in drive._POINT_KIND_FN
    js = drive._MASK_JS
    assert "warped(el)" in js and "covered whole" in js and "PAY" not in js


# ---- which tab the chat uses: tabs, use_tab, show --------------------------------------------


_RAW = [
    {"vid": "w1", "url": "https://mail.google.com/mail/u/0/#inbox?secret=1", "title": "Inbox", "profile": None,
     "chat": None, "shown": False},
    {"vid": "w2", "url": "https://www.github.com/org/repo/pull/9", "title": "PR 9", "profile": "bp_se2",
     "chat": None, "shown": True},
    {"vid": "w3", "url": "about:blank", "title": "", "profile": "bp_gone", "chat": "other", "shown": False},
]


def test_tab_rows_name_the_profile_and_never_the_full_address():
    rows = drive.tab_rows(_RAW, {"bp_akshil": "akshil", "bp_se2": "se2"}, "akshil", "w1", {"w3"})
    pub = drive.public_rows(rows)
    assert pub[0] == {"index": 0, "title": "Inbox", "site": "mail.google.com", "profile": "akshil",
                      "on_screen": False, "this_chat": True}
    assert pub[1] == {"index": 1, "title": "PR 9", "site": "github.com", "profile": "se2", "on_screen": True}
    assert pub[2]["other_chat"] is True and pub[2]["site"] == "" and pub[2]["profile"] == "akshil"
    assert "secret" not in json.dumps(pub) and "/pull/" not in json.dumps(pub)
    assert all("_vid" not in r for r in pub) and rows[1]["_vid"] == "w2"


def test_pick_tab_rules():
    rows = drive.tab_rows(_RAW, {"bp_se2": "se2"}, "akshil", None, {"w3"})
    assert drive.pick_tab(rows, "on_screen")["_vid"] == "w2"
    assert drive.pick_tab(rows, 0)["_vid"] == "w1"
    with pytest.raises(drive.Refused) as exc:
        drive.pick_tab(rows, 7)
    assert exc.value.status == 404 and "browser_tabs" in str(exc.value)
    with pytest.raises(drive.Refused) as exc:
        drive.pick_tab(rows, 2)                          # another chat drives it
    assert exc.value.status == 409 and "Another chat" in str(exc.value)
    none_shown = drive.tab_rows([dict(r, shown=False) for r in _RAW], {}, "", None, set())
    with pytest.raises(drive.Refused) as exc:
        drive.pick_tab(none_shown, "on_screen")
    assert exc.value.status == 409


def test_use_tab_args():
    assert drive.check_args("use_tab", {"which": "on_screen"}) == {"which": "on_screen"}
    assert drive.check_args("use_tab", {"which": 2}) == {"which": 2}
    assert drive.check_args("use_tab", {"which": " 3 "}) == {"which": 3}
    for bad in ({}, {"which": -1}, {"which": True}, {"which": "the other one"}):
        with pytest.raises(drive.Refused):
            drive.check_args("use_tab", bad)


class _TabsOwner(_Owner):
    def __init__(self, raw):
        super().__init__({r["vid"] for r in raw})
        self.raw = raw
        self.shown_asked = []

    def tab_list(self):
        return [dict(r) for r in self.raw]

    def view_state(self, vid):
        r = next(r for r in self.raw if r["vid"] == vid)
        return {"url": r["url"], "loading": False, "back": False, "shown": r["shown"], "chat": r["chat"]}

    def show_view(self, vid):
        self.shown_asked.append(vid)
        return True


def test_use_tab_moves_the_chat_and_a_stale_chat_is_told(monkeypatch):
    drive._BOUND.clear()
    drive._LAST_CALL.clear()
    drive._TAKEN.clear()
    monkeypatch.setattr(drive, "_profile_names", lambda: ({"bp_se2": "se2"}, "akshil"))
    owner = _TabsOwner([dict(r) for r in _RAW[:2]])
    drive._bind("me", drive._Tab(owner, "w1", _main))
    drive._bind("old", drive._Tab(owner, "w2", _main))
    drive._LAST_CALL["old"] = -1e9                       # long ago: not driving it
    note, has_page = drive._use_tab(_main, "me", "on_screen")
    assert has_page and note == "Now using the tab in profile se2: PR 9."
    assert drive._BOUND["me"][1] == "w2" and "old" not in drive._BOUND
    with pytest.raises(drive.Refused) as exc:
        drive._bound_tab(_main, "old", "read")
    assert exc.value.status == 409 and str(exc.value) == drive.TAKEN
    assert drive._bound_tab(_main, "old", "read") is None    # told once


def test_use_tab_refuses_a_tab_another_chat_is_driving(monkeypatch):
    import time as _time

    drive._BOUND.clear()
    drive._LAST_CALL.clear()
    monkeypatch.setattr(drive, "_profile_names", lambda: ({}, "akshil"))
    owner = _TabsOwner([dict(r) for r in _RAW[:2]])
    drive._bind("me", drive._Tab(owner, "w1", _main))
    drive._bind("busy", drive._Tab(owner, "w2", _main))
    drive._LAST_CALL["busy"] = _time.monotonic()
    with pytest.raises(drive.Refused) as exc:
        drive._use_tab(_main, "me", 1)
    assert exc.value.status == 409 and drive._BOUND["me"][1] == "w1" and drive._BOUND["busy"][1] == "w2"
    with pytest.raises(drive.Refused):
        drive._use_tab(_main, "", 0)                     # only a chat moves


def _turns(monkeypatch, status, parked=()):
    from fused_render.server.routers import tasks

    monkeypatch.setattr(tasks, "_narrowed", lambda only, *a: (
        [{"key": k, "status": status[k]} for k in only if k in status], 0))
    monkeypatch.setattr(tasks, "_parked_runs", lambda: {c: {} for c in parked})


def test_a_chat_is_busy_only_while_its_turn_runs(monkeypatch):
    drive._LAST_CALL.clear()
    _turns(monkeypatch, {"runs": "in_progress", "done": "done", "card": "blocked", "failed": "blocked"},
           parked={"card"})
    drive._LAST_CALL.update(done=50.0, codex=50.0)
    assert drive._chat_busy("runs", 9999.0)              # one long tool: still its turn
    assert drive._chat_busy("card", 9999.0)              # waits on the person's approval
    assert not drive._chat_busy("failed", 9999.0)
    assert not drive._chat_busy("done", 100.0)           # called lately, but its turn is over
    assert drive._chat_busy("done", 55.0)                # just now: the list may be behind
    assert drive._chat_busy("codex", 100.0) and not drive._chat_busy("codex", 500.0)   # no row
    drive._LAST_CALL.clear()


def test_use_tab_takes_a_finished_chats_own_tab_and_tells_it(monkeypatch):
    # A stand-in for the macOS-only views module, so the test runs anywhere.
    import sys as _sys
    import types

    import fused_render

    browser_views = types.SimpleNamespace(chat_tab=None, front_window=None)
    monkeypatch.setitem(_sys.modules, "fused_render.browser_views", browser_views)
    monkeypatch.setattr(fused_render, "browser_views", browser_views, raising=False)

    drive._BOUND.clear()
    drive._LAST_CALL.clear()
    drive._TAKEN.clear()
    drive._LOST.clear()
    monkeypatch.setattr(drive, "_profile_names", lambda: ({}, "akshil"))
    owner = _TabsOwner([dict(_RAW[0]), dict(_RAW[1], chat="starter")])
    monkeypatch.setattr(browser_views, "chat_tab", lambda chat: (owner, "w2") if chat == "starter" else None)
    monkeypatch.setattr(browser_views, "front_window", lambda: owner)
    drive._bind("me", drive._Tab(owner, "w1", _main))
    _turns(monkeypatch, {"starter": "in_progress", "me": "in_progress"})
    with pytest.raises(drive.Refused):
        drive._use_tab(_main, "me", 1)                   # its turn runs
    _turns(monkeypatch, {"starter": "done", "me": "in_progress"})
    drive._use_tab(_main, "me", 1)
    assert drive._BOUND["me"][1] == "w2"
    with pytest.raises(drive.Refused) as exc:
        drive._bound_tab(_main, "starter", "read")
    assert str(exc.value) == drive.TAKEN
    assert drive._chat_tab(_main, "starter") is None     # never both on one tab
    with pytest.raises(drive.Refused):
        drive._use_tab(_main, "starter", 1)              # nor back while "me" works
    _turns(monkeypatch, {"starter": "in_progress", "me": "done"})
    drive._use_tab(_main, "starter", 1)
    assert drive._chat_tab(_main, "starter") is not None
    for held in (drive._BOUND, drive._TAKEN, drive._LOST, drive._GIVEN):
        held.clear()


def test_show_asks_the_host_for_the_chats_tab_and_tabs_list_it(monkeypatch):
    drive._BOUND.clear()
    monkeypatch.setattr(drive, "_profile_names", lambda: ({"bp_se2": "se2"}, "akshil"))
    monkeypatch.setattr(drive, "SHOW_WAIT_S", 0.2)
    owner = _TabsOwner([dict(r) for r in _RAW[:2]])
    drive._bind("me", drive._Tab(owner, "w1", _main))
    assert "not on screen yet" in drive._show(_main, "me") and owner.shown_asked == ["w1"]
    owner.raw[0]["shown"] = True
    assert drive._show(_main, "me") == "This chat's tab was already on screen."
    _owner, rows = drive._list_tabs(_main, "me")
    assert [r.get("this_chat") for r in rows] == [True, None]
    drive._BOUND.clear()
    monkeypatch.setattr(drive, "_chat_tab", lambda main, chat: None)   # no native views off macOS
    with pytest.raises(drive.Refused) as exc:
        drive._show(_main, "nobody")
    assert exc.value.status == 409 or str(exc.value) == drive.NO_WINDOW


def test_a_background_tab_that_does_not_answer_fails_fast():
    class _Hidden(_TabsOwner):
        def devtools_batch(self, vid, calls, timeout):
            assert timeout <= drive.PING_S
            raise TimeoutError("the browser tab did not answer in %.0f s" % timeout)

    owner = _Hidden([dict(_RAW[0])])
    with pytest.raises(drive.Refused) as exc:
        drive._ping(drive._Tab(owner, "w1", _main))
    assert exc.value.status == 504 and str(exc.value) == drive.BACKGROUND_STUCK
    assert "browser_show" in drive.BACKGROUND_STUCK
    owner.raw[0]["shown"] = True
    drive._ping(drive._Tab(owner, "w1", _main))          # a shown tab is not pinged


# ---- one-time code / PIN fields: highlight, type only on the person's word (D1752) ----------


class _FieldTab:
    """A tab whose field ``kind`` (`_SENSITIVE_FN`'s answer) takes typed text,
    and whose page echoes it everywhere a page could."""

    def __init__(self, kind, focus=""):
        self.kind, self.focus, self.typed = kind, focus, []
        tab = self

        class _Ws:
            def call(self, method, **params):
                if method == "Input.insertText":
                    tab.typed.append(params["text"])
                return {}

        self.ws = _Ws()

    def on_ref(self, ref, fn, args=()):
        if fn == drive._SENSITIVE_FN:
            return self.kind
        return "".join(self.typed)  # the field reads back what was typed

    def cursor(self, ref):
        pass

    def state(self):
        return {"url": "https://bank.example/verify", "shown": True}

    def settle(self, *a, **k):
        return True

    def eval(self, js):
        return self.focus

    def snapshot(self, loading=False):
        code = "".join(self.typed)
        return {"url": "https://bank.example/verify?c=" + code, "title": "Verify " + code,
                "text": "You entered " + code, "elements": ["sb1 input name=code \"%s\"" % code]}


def test_a_code_field_is_refused_with_the_highlight_rule_unless_the_person_asked():
    a = drive.check_args("type", {"ref": "sb1", "text": "482913"})
    assert a["user_asked"] is False
    tab = _FieldTab("code")
    with pytest.raises(drive.Refused) as exc:
        drive._run("type", tab, a)
    msg = str(exc.value)
    assert exc.value.status == 403 and msg == drive.CODE_FIELD and not tab.typed
    assert "browser_highlight" in msg and "user_asked: true" in msg and "explicitly asked" in msg
    # Only a literal true opens it.
    assert drive.check_args("type", {"ref": "sb1", "text": "1", "user_asked": "yes"})["user_asked"] is False


def test_on_the_persons_word_the_code_is_typed_and_never_echoed():
    a = drive.check_args("type", {"ref": "sb1", "text": "482913", "user_asked": True})
    tab = _FieldTab("code")
    out = drive._run("type", tab, a)
    assert tab.typed == ["482913"]
    assert "482913" not in json.dumps(out) and drive.CODE_HIDDEN in out["text"]


@pytest.mark.parametrize("kind", ["password", "card"])
def test_user_asked_never_opens_a_password_or_card_field(kind):
    a = drive.check_args("type", {"ref": "sb1", "text": "hunter2", "user_asked": True})
    tab = _FieldTab(kind)
    with pytest.raises(drive.Refused) as exc:
        drive._run("type", tab, a)
    assert exc.value.status == 403 and not tab.typed and "user_asked" not in str(exc.value)


def test_press_into_a_focused_code_field_points_at_highlight_and_type():
    tab = _FieldTab("", focus="code")
    with pytest.raises(drive.Refused) as exc:
        drive._run("press", tab, drive.check_args("press", {"key": "7"}))
    assert str(exc.value) == drive.CODE_FOCUSED and "browser_highlight" in drive.CODE_FOCUSED
    tab.focus = "password"
    with pytest.raises(drive.Refused) as exc:
        drive._run("press", tab, drive.check_args("press", {"key": "7"}))
    assert "user_asked" not in str(exc.value)


def test_page_called_private_fields_and_unlabelled_values_stay_out_of_the_snapshot():
    els = [{"ref": "sb1", "tag": "input", "type": "text", "name": "f1", "text": "482913", "empty": False,
            "value": "482913"},
           {"ref": "sb2", "tag": "input", "type": "text", "name": "otp", "text": "Code", "empty": False,
            "value": "1234"},
           {"ref": "sb3", "tag": "input", "type": "text", "name": "note", "text": "hello", "empty": False,
            "value": "hello"}]
    blob = " ".join(drive.shape_snapshot({}, els, "", private_refs={"sb1"})["elements"])
    assert "482913" not in blob and "1234" not in blob and "Code" in blob and "hello" in blob
    assert drive.scrub({"a": ["x 99 y", {"b": "99"}], "n": 3}, "99") == {
        "a": ["x %s y" % drive.CODE_HIDDEN, {"b": drive.CODE_HIDDEN}], "n": 3}
    # browser_find neither matches nor answers a private field's value.
    assert "__SENSITIVE_FN__" not in drive._FIND_FN and "!SENS.call(e)" in drive._FIND_FN
    assert drive._SENSITIVE_FN in drive._PRIVATE_REFS_JS and "shadowRoot" in drive._PRIVATE_REFS_JS


def test_the_code_rule_is_in_the_tools_and_the_system_prompt(monkeypatch, tmp_path):
    from fused_render.claude_agent import permission_server as ps

    schemas = {t["name"]: t for t in ps.BROWSER_SCHEMAS}
    for name in ("browser_type", "browser_press"):
        d = schemas[name]["description"]
        assert "one-time code or PIN" in d and "browser_highlight" in d and "user_asked" in d
    assert schemas["browser_type"]["inputSchema"]["properties"]["user_asked"]["type"] == "boolean"
    _agent2, prompt = _argv_prompt(monkeypatch, tmp_path, True)
    assert "one-time code or PIN field" in prompt and "user_asked: true" in prompt


# ---- every other agent (`--no-approve`: their host's card asks, D1765, D1814) ---------------


CLICK = ("browser_click", {"ref": "sb1"}, {"op": "click", "ref": "sb1"})
LISTEN = ("browser_listen", {"on": False}, {"op": "off"})     # starting has its own rule, below
TRANSCRIPT = ("browser_transcript", {}, {"op": "transcript"})


def _no_approve_call(tmp_path, stub, env=None, tool=CLICK):
    import sys

    from test_claude_terminal_tools import SERVER, MCPServer

    perm = tmp_path / "perm"
    perm.mkdir(exist_ok=True)
    s = MCPServer([sys.executable, os.path.abspath(SERVER), str(perm), "--no-approve"],
                  env={"FUSED_RENDER_BROWSER_ORIGIN": stub.origin, "FUSED_RENDER_TERMINAL_ORIGIN": "",
                       "FUSED_RENDER_BROWSER_LISTEN": "1", "FUSED_RENDER_LISTEN_EAR_ONLY": "1",
                       "FUSED_EXPERT_UNATTENDED": "", "FUSED_RENDER_BROWSER_CHAT": "", **(env or {})})
    try:
        s.initialize()
        res = s.call("tools/call", {"name": tool[0], "arguments": tool[1]})["result"]
        assert list(perm.iterdir()) == []     # the server raises no card of its own
        return res
    finally:
        s.close()


@pytest.mark.parametrize("tool", [CLICK, LISTEN, TRANSCRIPT])
def test_under_no_approve_a_call_runs_and_names_the_minted_chat(tmp_path, tool):
    """The host asked already, or its mode asks nothing. A fresh chat's session id is the agent's own,
    announced on the host's init row."""
    (tmp_path / "out.jsonl").write_text(json.dumps(
        {"type": "system", "subtype": "init", "session_id": "minted-1"}) + "\n")
    stub = _Stub()
    try:
        assert not _no_approve_call(tmp_path, stub, tool=tool).get("isError")
        assert [r[2] for r in stub.requests] == [{**tool[2], "chat": "minted-1"}]
    finally:
        stub.close()


@pytest.mark.parametrize("rows", [None, "", '{"type": "system", "subtype": "init"}\nnot json\n'])
@pytest.mark.parametrize("tool", [CLICK, LISTEN, TRANSCRIPT])
def test_under_no_approve_a_call_with_no_known_chat_is_refused(tmp_path, rows, tool):
    if rows is not None:
        (tmp_path / "out.jsonl").write_text(rows)
    stub = _Stub()
    try:
        res = _no_approve_call(tmp_path, stub, tool=tool)
        assert res["isError"] and "could not be matched" in res["content"][0]["text"]
        assert stub.requests == []
    finally:
        stub.close()


@pytest.mark.parametrize("tool", [CLICK, LISTEN, TRANSCRIPT])
def test_under_no_approve_an_unattended_run_never_drives_the_browser(tmp_path, tool):
    stub = _Stub()
    try:
        res = _no_approve_call(tmp_path, stub, env={"FUSED_EXPERT_UNATTENDED": "1"}, tool=tool)
        assert res["isError"] and "Nobody" in res["content"][0]["text"]
        assert stub.requests == []
    finally:
        stub.close()


@pytest.mark.parametrize("on", [True, False])
@pytest.mark.parametrize("backend", ["copilot", "cursor", "codex", "gemini", "opencode"])
def test_every_other_agent_is_offered_the_browser_and_told_of_it(tmp_path, monkeypatch, backend, on):
    from types import SimpleNamespace

    agent = _agent()
    monkeypatch.setattr(agent, "_listen_tools_supported", lambda: on)
    monkeypatch.setattr(agent, "_s3_tools_supported", lambda: False)
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: on)
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:1777")
    monkeypatch.setattr(agent, "_%s_bin" % backend, lambda: "/bin/" + backend)
    target = tmp_path / "notes"
    target.mkdir()
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    argv = getattr(agent, "_%s_argv" % backend)(str(run_dir), False, None, "sess-1", "", "", [], str(target))
    server = json.load(open(run_dir / "mcp.json"))["mcpServers"][agent.PERMISSION_SERVER]
    assert "--no-approve" in server["args"]
    assert server["env"].get("FUSED_RENDER_BROWSER_ORIGIN") == ("http://127.0.0.1:1777" if on else None)
    assert server["env"].get("FUSED_RENDER_BROWSER_CHAT") == ("sess-1" if on else None)
    assert server["env"].get("FUSED_RENDER_BROWSER_LISTEN") == ("1" if on else None)
    # Only the person starts listening on these three; Copilot and Cursor are as they were.
    assert server["env"].get("FUSED_RENDER_LISTEN_EAR_ONLY") == (
        "1" if on and backend not in ("copilot", "cursor") else None)
    if backend == "codex":
        # Its MCP config is argv, its prompt the host's developer instructions, both off this mcp.json. The
        # host never asks the switch again (another process, later).
        from fused_render.claude_agent import codex_host

        assert any("FUSED_RENDER_BROWSER_ORIGIN" in a for a in argv) is on
        ceiling = [a for a in argv if "tool_timeout_sec" in a]
        assert ceiling == (["mcp_servers.fused_render.tool_timeout_sec=%.1f" % agent.BROWSER_CALL_CEILING] if on else [])
        monkeypatch.setattr(agent, "_browser_tools_supported", lambda: not on)
        monkeypatch.setattr(agent, "_listen_tools_supported", lambda: not on)
        host = SimpleNamespace(req={"file": str(target), "pane": False}, cwd=str(target), agent=agent,
                               run_dir=str(run_dir))
        text = codex_host._Host._developer_instructions(host)
        assert ("mcp__fused_render__browser_open" in text) is on
        assert "call browser_listen there" not in text and ("press the ear" in text) is on
        return
    prompt, name = {
        "gemini": (run_dir / "gemini" / "GEMINI.md", "mcp_fused_render_browser_open"),
        "opencode": (run_dir / "opencode" / "AGENTS.md", "(fused_render_browser_open,"),
        "copilot": (run_dir / "plugin" / "agents" / "fused.agent.md", "fused_render-browser_open"),
        "cursor": (run_dir / agent._CURSOR_INSTRUCTIONS, "(browser_open,"),
    }[backend]
    text = prompt.read_text()
    assert (name in text) is on and "mcp__fused_render__browser" not in text
    ear = backend not in ("copilot", "cursor")
    assert ("call browser_listen there" in text) is (on and not ear) and ("press the ear" in text) is (on and ear)


@pytest.mark.parametrize("mode,on,granted", [("auto", True, True), ("auto", False, False),
                                             ("default", True, False), ("acceptEdits", True, False)])
def test_codex_in_auto_names_only_the_browser_tools_as_approved(tmp_path, monkeypatch, mode, on, granted):
    import tomllib

    from fused_render.claude_agent import permission_server as ps

    agent = _agent()
    assert agent.BROWSER_CALL_CEILING > ps._BROWSER_TIMEOUT
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: on)
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:1777")
    monkeypatch.setattr(agent, "_codex_bin", lambda: "/bin/codex")
    argv = agent._codex_argv(str(tmp_path), False, mode, "", "", "", [], str(tmp_path))
    said = [a for a in argv if a.startswith("mcp_servers.fused_render.tools=")]
    assert bool(said) is granted
    if granted:
        tools = tomllib.loads("tools = " + said[0].split("=", 1)[1])["tools"]
        assert set(tools) == set(ps.BROWSER_TOOLS + ps.LISTEN_TOOLS + (ps.CALLS_TOOL,))
        assert {json.dumps(t) for t in tools.values()} == {'{"approval_mode": "approve"}'}


def test_the_browser_roster_is_the_servers():
    from fused_render.claude_agent import permission_server as ps

    assert set(_agent().BROWSER_ROSTER) == set(ps.BROWSER_TOOLS + ps.LISTEN_TOOLS + (ps.CALLS_TOOL,))


def test_only_a_title_with_our_servers_name_is_drawn_as_ours(monkeypatch):
    """D1814: another server (Playwright's, say) has a `browser_click` too. Gemini's title of a call with
    arguments names no server: drawn as it came."""
    from fused_render.claude_agent import gemini_host, opencode_host

    def name(host, title):
        return host._map_tool("other", title, None, [], "")[0]

    assert name(gemini_host, "browser_click(ref: sb1)") == "browser_click(ref: sb1)"
    assert name(gemini_host, "browser_back (fused_render MCP Server)") == "mcp__fused_render__browser_back"
    assert name(gemini_host, "browser_back (playwright MCP Server)") == "playwright-browser_back"
    # Its call id opens with the tool's qualified name: ours is ours by that, only when offered.
    ours = "mcp_fused_render_browser_type__call_1"

    def by_id(title, call_id):
        return gemini_host._map_tool("other", title, None, [], "", None, call_id)

    assert by_id("browser_type(ref: sb1, text: hi, all)", ours)[0] == "browser_type(ref: sb1, text: hi, all)"
    monkeypatch.setattr(gemini_host, "_BROWSER_TOOLS", frozenset(_agent().BROWSER_ROSTER))
    got, inp = by_id("browser_type(ref: sb1, text: hi, all)", ours)
    assert got == "mcp__fused_render__browser_type" and (inp["ref"], inp["text"]) == ("sb1", "hi, all")
    for foreign in ("mcp_playwright_browser_type__call_1", "call_1", "", "mcp_fused_render_browser_click__1"):
        assert by_id("browser_type(ref: e1)", foreign)[0] == "browser_type(ref: e1)"
    # The browser switched off: nothing of ours is claimed.
    assert name(opencode_host, "fused_render_browser_click") == "fused_render_browser_click"
    monkeypatch.setattr(opencode_host, "_BROWSER_TOOLS", frozenset(_agent().BROWSER_ROSTER))
    assert name(opencode_host, "fused_render_browser_click") == "mcp__fused_render__browser_click"
    for foreign in ("browser_click", "playwright_browser_click", "browser_click(ref: e1)"):
        assert name(opencode_host, foreign) == foreign


def test_screenshot_description_says_only_when_needed():
    from fused_render.claude_agent import permission_server as ps
    d = next(s for s in ps.BROWSER_SCHEMAS if s["name"] == "browser_screenshot")["description"]
    assert "only when the answer depends on how the page looks" in d and "at most one per step" in d
