"""Chrome-backed browser tabs (SPEC §58 BT-38, D1812): availability, who may
connect, and the controller over a fake DevTools socket. No Chrome is run."""
from __future__ import annotations

import base64
import json

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from fused_render import browser_chrome as bc
from fused_render import browser_policy as bp
from fused_render.server import create_app
from fused_render.shell import browser_profiles, prefs

TOKEN = "a" * 32
PID = "bp_0123456789ab"
WEB = "https://example.com/"


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "ws"))
    monkeypatch.setattr(bc, "_native_host", lambda: False)
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: "/some/chrome")
    prefs.write_pref(prefs.BROWSER_KEY, True)
    yield tmp_path
    bc._disown()


class FakeCdp:
    """Answers `Target.createTarget`, remembers the rest."""

    def __init__(self) -> None:
        self.sent: list[tuple] = []
        self.answers: dict[str, dict] = {}
        self.made = 0

    def call(self, method, params=None, session=None, done=None):
        self.sent.append((method, params or {}, session))
        if method == "Target.createTarget":
            self.made += 1
            done({"targetId": f"T{self.made}"}, None)
        elif done is not None:
            done(self.answers.get(method, {}), None)

    def close(self):
        pass

    def of(self, method):
        return [p for m, p, _s in self.sent if m == method]


class StepLoop:
    """`Loop` with the test as its thread."""

    def __init__(self) -> None:
        self.q: list = []
        self.later: list = []

    def post(self, fn):
        self.q.append(fn)

    def after(self, delay, fn):
        (self.later if delay else self.q).append(fn)

    def run(self):
        while self.q:
            self.q.pop(0)()


@pytest.fixture
def rig(home, monkeypatch):
    host = bc.Host()
    host.loop = StepLoop()
    host._watching = True
    monkeypatch.setattr(browser_profiles, "resolve", lambda p: {"id": p or PID})
    chrome = bc.ProfileChrome(host, PID, None)
    chrome.cdp = FakeCdp()
    host.chromes[PID] = chrome
    host._swept = True
    events: list[dict] = []
    host.open_window(TOKEN, 1777, events.append, lambda: None)

    class Rig:
        cdp = chrome.cdp

        def send(self, **msg):
            host.window_message(TOKEN, json.dumps(msg))
            host.loop.run()

        def sync(self, *ids, url=WEB, rect=(10, 40, 800, 600), dpr=2):
            self.send(op="sync", dpr=dpr, views=[{"id": i, "url": url, "rect": list(rect) if rect else None} for i in ids])

        def came(self, tid, opener=None):
            chrome._event("Target.attachedToTarget", {"sessionId": "S" + tid, "waitingForDebugger": True,
                                                     "targetInfo": {"targetId": tid, "type": "page", "openerId": opener}}, None)
            host.loop.run()

        def event(self, tid, method, **p):
            chrome._event(method, p, "S" + tid)
            host.loop.run()

        def view(self, vid):
            got: list = []
            v = bc.Viewer(got.append)
            host.viewer_came(TOKEN, vid, v)
            host.loop.run()
            return v, got

        def tell(self, vid, viewer, **msg):
            host.viewer_message(TOKEN, vid, viewer, msg)
            host.loop.run()

    r = Rig()
    r.host, r.chrome, r.events = host, chrome, events
    r.send(op="hello", v=1, keys=["ctrl+t"])
    return r


# ---- availability ---------------------------------------------------------------------

def test_available_needs_the_switch_a_chrome_and_no_native_host(home, monkeypatch):
    assert bc.available()
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: None)
    assert not bc.available() and bc.status() == {"host": True, "chrome": False, "busy": False}
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: "/some/chrome")
    monkeypatch.setattr(bc, "_native_host", lambda: True)
    assert not bc.available() and bc.status()["host"] is False
    monkeypatch.setattr(bc, "_native_host", lambda: False)
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert not bc.available()


def test_the_native_hosts_come_first(monkeypatch):
    ready = {"available": True, "enabled": True, "engine": {"state": "ready"}}
    monkeypatch.setattr(prefs, "_browser_tabs_on_linux", lambda: True)
    assert bc._native_host()
    monkeypatch.setattr(prefs, "_browser_tabs_on_linux", lambda: False)
    monkeypatch.setattr(prefs, "native_windows_enabled", lambda: True)
    monkeypatch.setattr(prefs, "_chromium_windows_state", lambda: ready)
    assert bc._native_host()
    monkeypatch.setattr(prefs, "_chromium_windows_state", lambda: {**ready, "engine": {"state": "missing"}})
    assert not bc._native_host()


def test_capabilities_name_the_contracts_keys():
    assert bc.capabilities() == dict.fromkeys(("drive", "listen", "perm", "media", "share"), False)


def test_the_launch_is_headless_muted_and_closed_to_web_pages(home, monkeypatch):
    monkeypatch.setattr(bc, "user_agent", lambda _c: "UA")
    args = bc.TabsProcess(bc.store_dir(PID)).launch_args("/some/chrome", "http://127.0.0.1:1777", False)
    assert "--headless=new" in args and "--mute-audio" in args
    assert not any(a.startswith(("--remote-allow-origins", "--remote-debugging-address")) for a in args)
    assert f"--user-data-dir={bc.store_dir(PID)}/profile" in args
    assert bc.TabsProcess.GRANTS == ()
    with pytest.raises(ValueError):
        bc.store_dir("../elsewhere")


# ---- who may connect --------------------------------------------------------------------

def _client(base="http://127.0.0.1:1777", peer="127.0.0.1"):
    return TestClient(create_app(start_dir="/"), base_url=base, client=(peer, 5000))


ORIGIN = {"origin": "http://127.0.0.1:1777", "host": "127.0.0.1:1777"}


def _refused(client, path, headers, token=TOKEN):
    with pytest.raises(WebSocketDisconnect) as e:
        with client.websocket_connect(path, headers=dict(headers), subprotocols=["fused." + token]):
            pass
    return e.value.code


@pytest.mark.parametrize("path", ["/api/browser/chrome/host", "/api/browser/chrome/view?v=w1"])
def test_the_sockets_refuse_everyone_but_this_machines_shell(home, monkeypatch, path):
    monkeypatch.setitem(bc.HOST.windows, TOKEN, None) if "view" in path else None
    lan = {"origin": "http://192.168.1.4:1777", "host": "192.168.1.4:1777"}
    assert _refused(_client(peer="192.168.1.9"), path, ORIGIN) == 1008          # another machine, loopback name
    assert _refused(_client(), path, lan) == 1008                                # not this machine's name
    assert _refused(_client(), path, {**ORIGIN, "origin": "https://evil.example"}) == 1008
    assert _refused(_client(), path, {"host": "127.0.0.1:1777"}) == 1008          # no page at all
    assert _refused(_client(), path, ORIGIN, token="short") == 1008
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert _refused(_client(), path, ORIGIN) == 1008


def test_a_view_needs_its_windows_token(home):
    assert _refused(_client(), "/api/browser/chrome/view?v=w1", ORIGIN, token="b" * 32) == 1008


def test_the_host_socket_speaks_the_native_protocol(home):
    with _client().websocket_connect("/api/browser/chrome/host", headers=dict(ORIGIN), subprotocols=["fused." + TOKEN]) as ws:
        ws.send_text(json.dumps({"op": "hello", "v": 1, "keys": []}))
        assert ws.receive_json() == bp.hello_event(True, True)
    assert TOKEN not in bc.HOST.windows


def test_the_upload_refuses_the_same_people(home):
    path = "/api/browser/chrome/files?v=w1&key=files"
    files = {"file": ("a.txt", b"x")}
    assert _client().post(path, files=files).status_code == 403
    ok = {"X-Fused": "1", "X-Fused-Window": TOKEN}
    assert _client(peer="192.168.1.9").post(path, files=files, headers=ok).status_code == 403
    assert _client().post(path, files=files, headers=ok).status_code == 404
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert _client().post(path, files=files, headers=ok).status_code == 409


# ---- the controller over DevTools ----------------------------------------------------------

def test_a_tab_is_guarded_before_it_goes_to_its_address(rig):
    rig.sync("w1")
    # Never made on it: that request would go out before the guard stands.
    assert rig.cdp.of("Target.createTarget") == [{"url": "about:blank", "newWindow": True}]
    rig.came("T1")
    order = [m for m, _p, s in rig.cdp.sent if s == "ST1"]
    assert order.index("Fetch.enable") < order.index("Runtime.runIfWaitingForDebugger") < order.index("Page.navigate")
    assert rig.cdp.of("Page.navigate") == [{"url": WEB}]
    assert rig.cdp.of("Emulation.setDeviceMetricsOverride") == [
        {"width": 800, "height": 600, "deviceScaleFactor": 2.0, "mobile": False}]
    for _ in range(2):
        rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    assert len(rig.cdp.of("Page.resetNavigationHistory")) == 1  # once: no blank page behind the first
    rig.sync()  # its tab closed
    assert rig.cdp.of("Target.closeTarget") == [{"targetId": "T1"}]


def test_the_apps_own_port_never_loads(rig):
    rig.sync("w1")
    rig.came("T1")
    for n, url in enumerate(("http://127.0.0.1:1777/home", "http://localhost:1777/api/run", "http://a.localhost:1777/",
                             "http://[::1]:1777/", "http://[::ffff:127.0.0.1]:1777/", "http://0.0.0.0:1777/")):
        rig.event("T1", "Fetch.requestPaused", requestId=str(n), frameId="T1", resourceType="Image", request={"url": url})
    assert len(rig.cdp.of("Fetch.failRequest")) == 6 and not rig.cdp.of("Fetch.continueRequest")
    for url in ("http://127.0.0.1:3000/", WEB, "https://example.com:1777/"):
        rig.event("T1", "Fetch.requestPaused", requestId="x", request={"url": url})
    assert len(rig.cdp.of("Fetch.continueRequest")) == 3


def test_state_back_and_a_failed_load(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.cdp.answers["Page.getNavigationHistory"] = {"currentIndex": 1, "entries": [{"id": 1, "url": "about:blank"}, {"id": 2, "url": WEB}]}
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    state = [e for e in rig.events if e["type"] == "state"][-1]
    assert (state["url"], state["loading"], state["back"]) == (WEB, False, False)  # a blank start is no page
    rig.cdp.answers["Runtime.evaluate"] = {"result": {"type": "string", "value": "ERR_CONNECTION_REFUSED"}}
    rig.event("T1", "Page.frameStartedNavigating", frameId="T1", navigationType="differentDocument")
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "chrome-error://chromewebdata/", "unreachableUrl": "http://x.test/"})
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    fail = {"type": "fail", "id": "w1", "url": "http://x.test/", "code": -102, "text": "ERR_CONNECTION_REFUSED"}
    # Told before the load is over: a page that never came is no visit.
    before = [e for e in rig.events[:rig.events.index(fail)] if e.get("url") == "http://x.test/"]
    assert all(e["loading"] for e in before) and not rig.events[-1]["loading"]


def test_a_popup_needs_a_press_and_keeps_its_target(rig):
    rig.sync("w1")
    rig.came("T1")
    viewer, _got = rig.view("w1")
    rig.event("T1", "Page.windowOpen", url="https://pop.example/")
    rig.came("P1", opener="T1")
    assert {"targetId": "P1"} in rig.cdp.of("Target.closeTarget")
    rig.tell("w1", viewer, t="cdp", m="Input.dispatchMouseEvent", p={"type": "mousePressed", "button": "left", "x": 1, "y": 1})
    rig.event("T1", "Page.windowOpen", url="https://pop.example/")
    rig.came("P2", opener="T1")
    assert rig.events[-1]["type"] == "open" and rig.events[-1]["view"] == "p1" and rig.events[-1]["from"] == "w1"
    assert rig.host.page_of("p1").target == "P2" and rig.cdp.made == 1


def test_a_viewer_gets_frames_and_only_the_listed_commands(rig):
    rig.sync("w1")
    rig.came("T1")
    viewer, got = rig.view("w1")
    assert rig.cdp.of("Page.startScreencast")
    rig.chrome._frame("ST1", {"data": base64.b64encode(b"JPEG").decode(), "sessionId": 7,
                              "metadata": {"deviceWidth": 800, "deviceHeight": 600}})
    size = int.from_bytes(got[-1][:2], "big")
    assert json.loads(got[-1][2:2 + size]) == {"w": 800, "h": 600, "z": 1.0, "s": 7} and got[-1][2 + size:] == b"JPEG"
    before = len(rig.cdp.sent)
    for method in ("Page.navigate", "Browser.close", "Target.createTarget", "DOM.setFileInputFiles", "Network.getAllCookies"):
        rig.tell("w1", viewer, t="cdp", m=method, p={"url": "file:///etc/passwd"})
    assert len(rig.cdp.sent) == before
    rig.sync("w1", rect=None)
    assert rig.cdp.of("Page.stopScreencast")


def test_zoom_is_a_smaller_viewport(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.send(op="nav", id="w1", do="zoom_in")
    last = rig.cdp.of("Emulation.setDeviceMetricsOverride")[-1]
    assert last["width"] == round(800 / 1.1) and last["deviceScaleFactor"] == pytest.approx(2.2)


def test_a_dialog_is_asked_of_whoever_looks_and_answered_once(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.javascriptDialogOpening", type="confirm", message="sure?", url=WEB)
    viewer, got = rig.view("w1")
    ask = next(m for m in got if isinstance(m, dict) and m["t"] == "ask")
    assert (ask["kind"], ask["host"], ask["text"]) == ("confirm", "example.com", "sure?")
    rig.tell("w1", viewer, t="answer", key=ask["key"], ok=True)
    rig.tell("w1", viewer, t="answer", key=ask["key"], ok=False)
    assert rig.cdp.of("Page.handleJavaScriptDialog") == [{"accept": True}]


def test_another_apps_link_asks_only_after_a_press(rig):
    rig.sync("w1")
    rig.came("T1")
    viewer, got = rig.view("w1")
    rig.event("T1", "Page.frameRequestedNavigation", frameId="T1", url="mailto:a@example.com")
    assert not any(isinstance(m, dict) and m.get("kind") == "external" for m in got)
    rig.tell("w1", viewer, t="cdp", m="Input.dispatchKeyEvent", p={"type": "rawKeyDown", "key": "Enter"})
    rig.event("T1", "Page.frameRequestedNavigation", frameId="T1", url="mailto:a@example.com")
    assert got[-1]["kind"] == "external" and got[-1]["scheme"] == "mailto"


def test_a_download_nobody_pressed_for_is_cancelled_after_the_first(rig):
    rig.sync("w1")
    rig.came("T1")
    for guid in ("g1", "g2"):
        rig.event("T1", "Page.downloadWillBegin", guid=guid, suggestedFilename="f.bin")
    assert list(rig.chrome.downloads) == ["g1"] and rig.cdp.of("Browser.cancelDownload") == [{"guid": "g2"}]


def test_chrome_going_away_is_a_crash_its_tabs_can_reload_from(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.chrome._lost()
    rig.host.loop.run()
    assert rig.events[-1] == {"type": "crash", "id": "w1"}
    rig.chrome.cdp = FakeCdp()
    rig.send(op="nav", id="w1", do="reload")
    assert len(rig.chrome.cdp.of("Target.createTarget")) == 1
    rig.came("T1")
    assert rig.chrome.cdp.of("Page.navigate") == [{"url": WEB}]


def test_a_crash_on_the_way_keeps_the_address_for_the_reload(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.cdp.answers["Page.getNavigationHistory"] = {"currentIndex": 0, "entries": [{"id": 1, "url": "about:blank", "title": "about:blank"}]}
    rig.event("T1", "Inspector.targetCrashed")
    assert rig.cdp.of("Page.navigate") == [{"url": WEB}] * 2 and not any(e["type"] == "crash" for e in rig.events)
    rig.event("T1", "Inspector.targetCrashed")  # and again: told
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    assert {"type": "crash", "id": "w1"} in rig.events and rig.events[-1]["url"] == WEB
    rig.send(op="nav", id="w1", do="reload")
    assert rig.cdp.of("Page.navigate") == [{"url": WEB}] * 3
