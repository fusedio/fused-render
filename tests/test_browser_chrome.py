"""Chrome-backed browser tabs (SPEC §58 BT-38, D1812): availability, who may
connect, and the controller over a fake DevTools socket. No Chrome is run."""
from __future__ import annotations

import base64
import json
import os
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from fused_render import browser_caps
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
    monkeypatch.setenv(bc.MUTE_ENV, "1")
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
    host.popups = 0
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
    for linux, mac in ((True, False), (False, True), (False, False)):
        monkeypatch.setattr(prefs, "browser_tabs_on_linux", lambda v=linux: v)
        monkeypatch.setattr(prefs, "chromium_engine_in_use", lambda v=mac: v)
        assert bc._native_host() is (linux or mac)


def test_the_server_answers_for_this_host_and_says_what_its_hello_does(home, monkeypatch):
    monkeypatch.setattr(browser_caps, "_known", True)
    assert browser_caps.server_host() == browser_caps.CHROME
    config = _client().get("/api/config").json()
    assert config["browser_tabs_host"] == "chrome"
    assert config["browser_caps"] == bc.capabilities() == {**dict.fromkeys(browser_caps.CAPS, False),
                                                                "drive": True, "listen": True, "perm": True, "media": True}
    assert prefs._prefs_response()["browser"]["listen"] is True
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert browser_caps.server_host() is None


def test_the_launch_is_headless_with_sound_and_closed_to_web_pages(home, monkeypatch):
    monkeypatch.delenv(bc.MUTE_ENV)
    monkeypatch.setattr(bc, "user_agent", lambda _c: "UA")
    args = bc.TabsProcess(bc.store_dir(PID)).launch_args("/some/chrome", "http://127.0.0.1:1777", False)
    assert "--headless=new" in args and "--mute-audio" not in args
    assert not any(a.startswith(("--remote-allow-origins", "--remote-debugging-address")) for a in args)
    assert f"--user-data-dir={bc.store_dir(PID)}/profile" in args
    assert any(a.startswith("--disable-features=") and "OnDeviceModel" in a for a in args)
    assert "--deny-permission-prompts" in args and "--auto-reject-capture" in args
    assert bc.TabsProcess.GRANTS == ()
    monkeypatch.setenv(bc.MUTE_ENV, "1")
    assert "--mute-audio" in bc.TabsProcess(bc.store_dir(PID)).launch_args("/some/chrome", "", False)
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
        assert ws.receive_json() == bp.hello_event(True, True, bc.capabilities())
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
    for url in ("http://127.0.0.1:3000/", WEB, "http://localhost/", "mailto:a@example.com"):
        rig.event("T1", "Fetch.requestPaused", requestId="x", request={"url": url})
    assert len(rig.cdp.of("Fetch.continueRequest")) == 4


def test_a_name_re_pointed_at_this_machine_is_refused_by_its_port(home):
    for url in ("http://evil.example:1777/api/run", "https://127.0.0.1.nip.io:1777/", "ws://evil.example:1777/", "wss://x:1777/"):
        assert bc.is_apps_port(url, 1777)
    assert not bc.is_apps_port("http://evil.example/", 1777) and not bc.is_apps_port("http://[bad", 1777)
    # Served on the web's own port, only its loopback names are the app.
    assert bc.is_apps_port("http://a.localhost/", 80) and not bc.is_apps_port("http://example.com/", 80)
    proc = bc.TabsProcess(bc.store_dir(PID))
    proc.app_port = 1777
    assert "--host-resolver-rules=MAP *:1777 ~NOTFOUND" in proc.launch_args("/some/chrome", "", False)
    assert "--disable-background-networking" not in proc.launch_args("/some/chrome", "", False)
    proc.app_port = 443
    assert not any(a.startswith("--host-resolver-rules") for a in proc.launch_args("/some/chrome", "", False))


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
    for method in ("Page.navigate", "Browser.close", "Runtime.evaluate", "Target.createTarget", "DOM.setFileInputFiles", "Network.getAllCookies"):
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


def test_a_refused_leave_puts_the_bar_back(rig):
    """M5: typed an address, answered no to "Leave this page?"."""
    rig.sync("w1")
    rig.came("T1")
    rig.cdp.answers["Page.getNavigationHistory"] = {"currentIndex": 0, "entries": [{"id": 1, "url": WEB, "title": "E"}]}
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    before = len(rig.events)
    rig.cdp.answers["Page.navigate"] = {"errorText": "net::ERR_ABORTED"}
    rig.send(op="nav", id="w1", do="load", url="https://bank.example/")
    states = [e for e in rig.events[before:] if e["type"] == "state"]
    assert states and (states[-1]["url"], states[-1]["loading"]) == (WEB, False)


def test_a_probe_runs_in_a_world_of_the_apps_own(rig):
    rig.sync("w1")
    rig.came("T1")
    viewer, got = rig.view("w1")
    rig.cdp.answers["Page.createIsolatedWorld"] = {"executionContextId": 9}
    rig.cdp.answers["Runtime.evaluate"] = {"result": {"type": "string", "value": "pointer"}}
    rig.tell("w1", viewer, t="eval", n=1, js="1")
    rig.tell("w1", viewer, t="eval", n=2, js="1", main=True)
    assert [p.get("contextId") for p in rig.cdp.of("Runtime.evaluate")] == [9, None]
    assert got[-1] == {"t": "reply", "n": 2, "r": {"type": "string", "value": "pointer"}}
    rig.cdp.answers["Runtime.evaluate"] = {"result": {"type": "string", "value": "x" * bc.MAX_TELL}}
    rig.tell("w1", viewer, t="eval", n=3, js="1")
    assert got[-1] == {"t": "reply", "n": 3, "r": None}


def test_a_page_moving_its_own_address_starts_no_count_over(rig):
    """L2: neither "no more dialogs" nor the one download nobody pressed for."""
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.downloadWillBegin", guid="g1", suggestedFilename="f")
    rig.host.windows[TOKEN].mute_dialogs("w1")
    rig.event("T1", "Page.navigatedWithinDocument", frameId="T1", url=WEB + "#2")
    rig.event("T1", "Page.downloadWillBegin", guid="g2", suggestedFilename="f")
    rig.event("T1", "Page.javascriptDialogOpening", type="alert", message="again", url=WEB)
    assert rig.cdp.of("Browser.cancelDownload") == [{"guid": "g2"}]
    assert rig.cdp.of("Page.handleJavaScriptDialog") == [{"accept": False}]
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://other.example/"})
    rig.event("T1", "Page.downloadWillBegin", guid="g3", suggestedFilename="f")
    assert "g3" in rig.chrome.downloads


def test_a_file_goes_to_the_field_that_asked_and_to_no_later_page(rig, tmp_path):
    """L3."""
    rig.sync("w1")
    rig.came("T1")
    page = rig.host.page_of("w1")
    rig.event("T1", "Page.fileChooserOpened", backendNodeId=4, frameId="T1", mode="selectSingle")
    rig.event("T1", "Page.fileChooserOpened", backendNodeId=5, frameId="F2", mode="selectSingle")
    first, second = list(page.asks)
    assert first != second
    rig.event("T1", "Page.frameNavigated", frame={"id": "F2", "parentId": "T1", "url": WEB})
    assert not page.files_chosen(second, str(tmp_path), ["a"])
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://other.example/"})
    rig.event("T1", "Page.fileChooserOpened", backendNodeId=6, frameId="T1", mode="selectSingle")
    assert not page.files_chosen(first, str(tmp_path), ["a"]) and first not in page.asks
    assert not rig.cdp.of("DOM.setFileInputFiles")


def test_a_drag_carries_no_file_names(rig):
    """L5, both ways."""
    rig.sync("w1")
    rig.came("T1")
    viewer, got = rig.view("w1")
    data = {"items": [{"mimeType": "text/plain", "data": "x"}], "files": ["/etc/passwd"], "dragOperationsMask": 1}
    clean = {"items": data["items"], "dragOperationsMask": 1}
    rig.event("T1", "Input.dragIntercepted", data=data)
    assert got[-1]["p"]["data"] == clean
    rig.tell("w1", viewer, t="cdp", m="Input.dispatchDragEvent", p={"type": "drop", "x": 1, "y": 1, "data": data})
    assert rig.cdp.of("Input.dispatchDragEvent")[0]["data"] == clean


def test_an_icon_on_the_apps_port_never_reaches_the_shell(rig):
    """L7."""
    rig.sync("w1")
    rig.came("T1")
    tabs = rig.host.windows[TOKEN]
    for href in ("http://x.localhost:1777/api/x", "http://0.0.0.0:1777/", "http://evil.example:1777/i.png"):
        tabs.view_icon("w1", href)
    assert not [e for e in rig.events if e["type"] == "icon"]
    tabs.view_icon("w1", "https://example.com/i.png")
    assert rig.events[-1]["type"] == "icon"


def test_a_popup_of_another_sites_frame_is_the_tabs_and_a_stray_target_is_closed(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Target.attachedToTarget", sessionId="SF", targetInfo={"targetId": "F1", "type": "iframe"})
    rig.came("P1", opener="F1")  # nobody pressed: refused, never left paused
    rig.came("X1", opener="nobody")
    for fn in list(rig.host.loop.later):
        fn()
    closed = [p["targetId"] for p in rig.cdp.of("Target.closeTarget")]
    assert "P1" in closed and "X1" in closed and "T1" not in closed


def test_a_pages_worker_is_let_run(rig):
    rig.sync("w1")
    rig.came("T1")
    assert {"type": "worker"} in rig.cdp.of("Target.setAutoAttach")[-1]["filter"]
    rig.event("T1", "Target.attachedToTarget", sessionId="SW", targetInfo={"targetId": "W1", "type": "worker"})
    assert [m for m, _p, s in rig.cdp.sent if s == "SW"][-1] == "Runtime.runIfWaitingForDebugger"
    assert "W1" not in rig.host.page_of("w1").frames


# ---- the process ------------------------------------------------------------------------------

class FakeProc:
    def __init__(self, up=True, obeys=True):
        self.up, self.obeys, self.quits, self.started = up, obeys, 0, 0
        self.lock = threading.RLock()

    def session(self):
        return {"port": 1} if self.up else None

    def quit(self, sure=False):
        self.quits += 1
        self.up = self.up and not self.obeys
        return not self.up

    def start(self):
        self.started += 1
        raise RuntimeError("no Chrome in tests")


def test_forgetting_a_profile_stops_the_chrome_a_killed_server_left(home):
    """M4: it is in no list of this server's; its sign-ins are not gone while it runs."""
    host = bc.Host()
    bc._owner()
    (home / "home" / "browser_chrome" / PID).mkdir(parents=True)
    proc = host._procs[PID] = FakeProc(obeys=False)
    assert host.forget_profile(PID) is False and (home / "home" / "browser_chrome" / PID).is_dir()
    proc.obeys = True
    assert host.forget_profile(PID) is True and not proc.up
    assert not (home / "home" / "browser_chrome" / PID).exists()


def test_a_server_that_does_not_own_the_stores_forgets_nothing(home, monkeypatch):
    host = bc.Host()
    (home / "home" / "browser_chrome" / PID).mkdir(parents=True)
    proc = host._procs[PID] = FakeProc()
    monkeypatch.setattr(bc, "_owner", lambda: False)
    assert host.forget_profile(PID) is False and host.may_forget(PID) is False and proc.up


def test_the_start_of_a_server_ends_what_a_killed_one_left(home):
    """M4, L6; with the switch off too, and then the stores are nobody's."""
    root = home / "home" / "browser_chrome"
    (root / PID).mkdir(parents=True)
    (root / "uploads" / "x").mkdir(parents=True)
    prefs.write_pref(prefs.BROWSER_KEY, False)
    host = bc.Host()
    proc = host._procs[PID] = FakeProc()
    host.startup()
    assert not proc.up and not (root / "uploads").exists() and bc._OWNER["fh"] is None


def test_the_end_of_a_server_removes_the_files_it_was_given(home):
    bc._owner()
    folder = bc.new_upload_folder()
    bc.Host().stop_all()
    assert not os.path.exists(folder) and bc._OWNER["fh"] is None


@pytest.fixture
def left(home, monkeypatch):
    """A profile's process object, and a stand-in for the Chrome a killed
    server left on it: a real process with that command line."""
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: sys.executable)  # the program it is
    proc = bc.TabsProcess(bc.store_dir(PID))
    os.makedirs(proc.cache_dir)
    os.makedirs(proc.profile)
    running = []

    def run(profile=proc.profile, *more):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", f"--user-data-dir={profile}",
                              "--headless=new", *more])
        running.append(p)
        threading.Thread(target=p.wait, daemon=True).start()  # reaped at once, as an orphan is
        return p

    yield proc, run
    for p in running:
        p.kill()


def _write(path, text):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def test_a_session_file_that_names_somebody_elses_port_or_pid_stops_nobody(left, monkeypatch):
    proc, run = left
    other = run(proc.profile + "-other")
    _write(proc.session_path, json.dumps({"port": 5, "pid": other.pid}))
    _write(os.path.join(proc.profile, "DevToolsActivePort"), "5\n/devtools/browser/mine")
    monkeypatch.setattr(bc.bots_browser, "_http", lambda *_a: {"webSocketDebuggerUrl": "ws://127.0.0.1:5/devtools/browser/theirs"})
    monkeypatch.setattr(proc, "stop", lambda **_k: pytest.fail("stopped a stranger"))
    assert proc.quit() is True and proc.session() is None and other.poll() is None


@pytest.mark.parametrize("frozen", [False, pytest.param(True, marks=pytest.mark.skipif(sys.platform == "win32", reason="no SIGSTOP"))])
def test_a_chrome_that_does_not_answer_is_still_ended(left, frozen):
    """N2: busy, or stopped; its helpers are not taken for it."""
    proc, run = left
    chrome, helper = run(), run(proc.profile, "--type=renderer")
    _write(proc.session_path, json.dumps({"port": 1, "pid": chrome.pid}))
    if frozen:
        os.kill(chrome.pid, signal.SIGSTOP)
    assert bc.holders(proc.profile) == [chrome.pid]
    assert proc.quit() is True and bc.holders(proc.profile) == []
    assert helper.poll() is None and proc.session() is None


def test_a_chrome_no_file_names_is_found_when_it_must_be(left):
    """N2: the server died between the launch and the session file."""
    proc, run = left
    run()
    proc.launched(12345)
    assert proc.quit() is True and bc.holders(proc.profile) == []
    run()
    assert proc.quit(sure=True) is True and bc.holders(proc.profile) == []


def test_not_knowing_is_a_no_and_forgets_nothing(left, monkeypatch):
    proc, _run = left
    _write(proc.session_path, json.dumps({"port": 1, "pid": 1}))
    monkeypatch.setattr(bc, "_command_lines", lambda: None)
    assert proc.quit() is False and proc.session() is not None
    host = bc.Host()
    host._procs[PID] = proc
    assert host.forget_profile(PID) is False and os.path.isdir(proc.profile)


def test_a_profile_is_not_reported_deleted_while_its_browser_stays(home, monkeypatch):
    browser_profiles.ensure_default()
    row, _err = browser_profiles.create("Second")
    monkeypatch.setattr(bc.HOST, "end_profile", lambda _pid: False)
    out, error, status = browser_profiles.delete(row["id"])
    assert out is None and status == 500 and "not deleted" in error
    assert os.path.isdir(row["path"]) and browser_profiles.get(row["id"]) is not None


def test_the_sweep_leaves_a_profile_a_tab_opened_in_meanwhile(home):
    """N4."""
    root = home / "home" / "browser_chrome"
    a, b = "bp_00000000000a", "bp_00000000000b"
    for pid in (a, b):
        (root / pid).mkdir(parents=True)
    host = bc.Host()
    procs = {pid: FakeProc() for pid in (a, b)}
    host._procs.update(procs)
    for pid, other in ((a, b), (b, a)):  # while the first of the two ends, a tab opens in the other
        procs[pid].quit = lambda sure=False, end=procs[pid].quit, o=other: (host.chromes.update({o: "opened"}), end())[1]
    host.startup()
    assert sorted(p.quits for p in procs.values()) == [0, 1]


def test_a_chrome_is_not_started_once_the_switch_went_off(home):
    """L1."""
    host = bc.Host()
    host.loop = StepLoop()
    proc = FakeProc(up=False)
    chrome = bc.ProfileChrome(host, PID, proc)
    chrome.stopped = True
    chrome._boot()
    assert proc.started == 0


def _socket(*frames):
    ws = bc._Socket.__new__(bc._Socket)
    data = bytearray()
    for fin, op, body in frames:
        data += bytes([(0x80 if fin else 0) | op, 126]) + len(body).to_bytes(2, "big") + body

    def take(n):
        out = bytes(data[:n])
        del data[:n]
        return out

    ws._recv_exact = take
    return ws


def test_a_message_too_big_leaves_its_name_and_the_next_is_read(monkeypatch):
    """L4, N1: an answer becomes an error for its call; an event its name,
    request and session, taken from Chrome's own words at the two ends."""
    monkeypatch.setattr(bc, "MAX_CDP", 9000)
    fill = b"x" * 9000 + b'"sessionId":"FAKE"}'
    ws = _socket((1, 1, b'{"id":7,"result":{"v":"' + fill + b'"}}'),
                 (0, 1, b'{"method":"Fetch.requestPaused","params":{"requestId":"r.1","u":"'), (0, 0, fill), (1, 0, b'"},"sessionId":"S1"}'),
                 (1, 1, b'{"ok":1}'))
    assert json.loads(ws.recv()) == {"id": 7, "error": {"message": "the answer is too big"}}
    assert json.loads(ws.recv()) == {"dropped": "Fetch.requestPaused", "request": "r.1", "sessionId": "S1"}
    assert ws.recv() == '{"ok":1}'


def test_no_caller_and_no_request_is_left_waiting_for_a_dropped_message(monkeypatch):
    """N1."""
    said = [json.dumps({"id": 1, "error": {"message": "the answer is too big"}}),
            json.dumps({"dropped": "Fetch.requestPaused", "request": "r.1", "sessionId": "S1"}),
            json.dumps({"dropped": "Page.javascriptDialogOpening", "request": None, "sessionId": "S1"})]
    sent, go = [], threading.Event()

    class Ws:
        class sock:
            settimeout = setsockopt = shutdown = staticmethod(lambda *_a: None)

        def __init__(self, *_a, **_k): ...

        def recv(self):
            go.wait(5)
            if not said:
                raise RuntimeError("closed")
            return said.pop(0)

        def send(self, text):
            sent.append(json.loads(text))

        def close(self): ...

    monkeypatch.setattr(bc, "_Socket", Ws)
    loop, answers, closed = StepLoop(), [], threading.Event()
    cdp = bc.Cdp("ws://x", loop, None, None, closed.set)
    cdp.call("Page.getNavigationHistory", None, "S1", lambda r, e: answers.append((r, e)))
    go.set()
    for _ in range(200):
        loop.run()
        if closed.is_set():
            break
        time.sleep(0.01)
    assert answers == [(None, "the answer is too big")]
    assert [(m["method"], m["sessionId"]) for m in sent[1:]] == [("Fetch.failRequest", "S1"), ("Page.handleJavaScriptDialog", "S1")]
    assert sent[1]["params"]["requestId"] == "r.1"


def test_a_refused_leave_puts_the_bar_back_with_no_help_from_chrome(rig):
    """N1: the history's answer never comes."""
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.navigatedWithinDocument", frameId="T1", url=WEB + "deep")
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    rig.cdp.answers["Page.navigate"] = {"errorText": "net::ERR_ABORTED"}
    real, before = rig.cdp.call, len(rig.events)

    def deaf(method, params=None, session=None, done=None):
        real(method, params, session, None if method == "Page.getNavigationHistory" else done)

    rig.cdp.call = deaf
    rig.send(op="nav", id="w1", do="load", url="https://bank.example/")
    states = [e for e in rig.events[before:] if e["type"] == "state"]
    assert (states[-1]["url"], states[-1]["loading"]) == (WEB + "deep", False)


def test_titles_go_on_after_a_failed_answer(rig):
    rig.sync("w1")
    rig.came("T1")
    real = rig.cdp.call
    rig.cdp.call = lambda m, p=None, s=None, d=None: d(None, "the answer is too big") if m == "Target.getTargets" else real(m, p, s, d)
    rig.host.loop.later.clear()
    rig.chrome._titles()
    assert rig.host.loop.later == [rig.chrome._titles]


def test_a_large_selection_in_any_script_is_delivered(rig):
    """N3: measured as it travels, not as six bytes a character."""
    rig.sync("w1")
    rig.came("T1")
    viewer, got = rig.view("w1")
    text = "漢" * 1_000_000
    rig.cdp.answers["Runtime.evaluate"] = {"result": {"type": "object", "value": {"long": False, "t": text}}}
    rig.tell("w1", viewer, t="eval", n=1, js="1")
    assert got[-1]["r"]["value"]["t"] == text


def test_the_blank_page_a_tab_starts_on_never_speaks_for_it(rig):
    """The bar keeps the address asked for while it loads, and is only ever
    put on it for good by a commit."""
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    page = rig.host.page_of("w1")
    assert page.loading and page.url == WEB and page.at == ""
    rig.event("T1", "Page.frameStartedNavigating", frameId="T1", navigationType="differentDocument")
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")  # stopped before it came: a blank tab
    assert not page.loading and rig.events[-1]["url"] == "about:blank"


def test_a_history_too_big_is_asked_once_and_moves_are_still_told(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    real = rig.cdp.call
    asked = []

    def big(m, p=None, s=None, d=None):
        if m == "Page.getNavigationHistory":
            asked.append(m)
            d(None, bc.TOO_BIG)
        else:
            real(m, p, s, d)

    rig.cdp.call = big
    for n in range(5):
        rig.event("T1", "Page.navigatedWithinDocument", frameId="T1", url=f"{WEB}{n}")
    assert len(asked) == 1 and rig.events[-1]["url"] == WEB + "4" and rig.events[-1]["back"] is True
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://other.example/"})
    assert len(asked) == 2


def test_a_refusal_is_never_kept_as_the_persons_own(rig):
    cdp = FakeCdp()
    rig.chrome.proc = SimpleNamespace(cache_dir="/no/such/folder")
    rig.chrome._up(cdp)
    asked = cdp.of("Browser.setPermission")
    assert {p["permission"]["name"] for p in asked} >= {"camera", "microphone", "geolocation"}
    assert all(p["setting"] == "prompt" and "origin" not in p for p in asked)


def test_a_crash_on_the_way_keeps_the_address_for_the_reload(rig):
    rig.sync("w1")
    rig.came("T1")
    rig.cdp.answers["Page.getNavigationHistory"] = {"currentIndex": 0, "entries": [{"id": 1, "url": "about:blank", "title": "about:blank"}]}
    # The dying load's own answer can come first (macos-15, run 51222985886).
    rig.host.page_of("w1").url = ""
    for n in range(bc.FIRST_PAGE_TRIES):
        rig.host.loop.later.clear()
        rig.event("T1", "Inspector.targetCrashed")
        rig.host.loop.later[-1]()
        assert rig.cdp.of("Page.navigate") == [{"url": WEB}] * (n + 2) and not any(e["type"] == "crash" for e in rig.events)
    rig.event("T1", "Inspector.targetCrashed")  # and again: told
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    assert {"type": "crash", "id": "w1"} in rig.events and rig.events[-1]["url"] == WEB
    rig.send(op="nav", id="w1", do="reload")
    assert rig.cdp.of("Page.navigate") == [{"url": WEB}] * (bc.FIRST_PAGE_TRIES + 2)


def test_a_page_coming_to_the_front_is_given_its_size_again(rig):
    """T1: Chrome puts it at its window's own size as it comes."""
    rig.sync("w1")
    rig.came("T1")
    rig.view("w1")
    rig.sync("w1", rect=None)
    n = len(rig.cdp.sent)
    rig.sync("w1")
    after = [m for m, _p, _s in rig.cdp.sent[n:]]
    front, size, cast = (after.index(m) for m in ("Page.bringToFront", "Emulation.setDeviceMetricsOverride", "Page.startScreencast"))
    assert front < size < cast and rig.cdp.of("Emulation.setDeviceMetricsOverride")[-1]["width"] == 800


def test_the_config_says_a_browser_is_missing_only_when_that_is_why(home, monkeypatch):
    """T2."""
    said = lambda: _client().get("/api/config").json()["browser_tabs_missing"]  # noqa: E731
    assert said() is False
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: None)
    assert said() is True
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert said() is False
    prefs.write_pref(prefs.BROWSER_KEY, True)
    monkeypatch.setattr(bc, "_native_host", lambda: True)
    assert said() is False


@pytest.mark.skipif(sys.platform == "win32", reason="no fork there")
def test_chrome_is_spawned_never_forked_in_a_session_of_its_own(left, monkeypatch):
    """R5-2: with libproj loaded a fork dies before it is Chrome."""
    from test_git_posix_spawn import assert_posix_spawnable

    proc, _run = left
    real = subprocess.Popen
    monkeypatch.setattr(subprocess, "Popen", lambda *_a, **_k: pytest.fail("a Popen may fork"))
    child = proc.spawn([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        assert os.getsid(child.pid) == child.pid != os.getsid(0) and child.poll() is None
        with pytest.raises(subprocess.TimeoutExpired):
            child.wait(0.05)
        os.killpg(child.pid, signal.SIGTERM)
        assert child.wait(5) == -signal.SIGTERM == child.poll()
    finally:
        child.kill()
    monkeypatch.setattr(subprocess, "Popen", real)
    # The two other processes of this host, by the rule's own check.
    ran = []

    def run(argv, **kwargs):
        ran.append(argv[0])
        assert_posix_spawnable(argv, kwargs, "browser_chrome")
        return SimpleNamespace(returncode=0, stdout="")

    monkeypatch.setattr(bc.subprocess, "run", run)
    bc.user_agent("/some/chrome")
    monkeypatch.setattr(bc.sys, "platform", "darwin")
    bc._command_lines()
    assert ran == ["/some/chrome", "/bin/ps"]


def test_a_reloaded_window_goes_on_with_its_pages(rig):
    """R5-4: Back, the zoom and the page itself outlive the window's document."""
    host, second = rig.host, "c" * 32
    rig.sync("w1")
    rig.came("T1")
    rig.cdp.answers["Page.getNavigationHistory"] = {"currentIndex": 1, "entries": [{"id": 1, "url": "https://a.example/"}, {"id": 2, "url": WEB, "title": "E"}]}
    rig.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
    rig.event("T1", "Page.frameStoppedLoading", frameId="T1")
    rig.send(op="nav", id="w1", do="zoom_in")
    page = host.page_of("w1")
    host.close_window(TOKEN)
    host.loop.run()
    assert not page.gone and not page.shown
    events: list[dict] = []
    host.open_window(second, 1777, events.append, lambda: None)

    def say(body):
        host.window_message(second, json.dumps(body, separators=(",", ":")))
        host.loop.run()

    say({"op": "adopt", "from": TOKEN})  # before the hello: nothing
    assert TOKEN in host.parked
    say({"op": "hello", "v": 1, "keys": []})
    say({"op": "adopt", "from": "d" * 32})
    assert TOKEN in host.parked  # only its own token
    say({"op": "adopt", "from": TOKEN})
    say({"op": "adopt", "views": {"n1": "w1", "n2": "nobody"}})
    say({"op": "sync", "dpr": 1, "views": [{"id": "n1", "url": WEB, "rect": [0, 0, 500, 400]}]})
    assert host.page_of("n1", second) is page and rig.cdp.made == 1 and page.zoom == 1.1 and page.shown
    state = [e for e in events if e["type"] == "state"][-1]
    assert (state["id"], state["url"], state["title"], state["back"], state["loading"]) == ("n1", WEB, "E", True, False)
    rig.event("T1", "Page.navigatedWithinDocument", frameId="T1", url=WEB + "#x")
    assert events[-1]["id"] == "n1"


def test_pages_nobody_came_back_for_are_closed(rig):
    rig.sync("w1", "w2")
    rig.came("T1")
    rig.came("T2")
    rig.host.loop.later.clear()
    rig.host.close_window(TOKEN)
    rig.host.loop.run()
    assert not rig.cdp.of("Target.closeTarget")
    for fn in list(rig.host.loop.later):
        fn()
    assert {p["targetId"] for p in rig.cdp.of("Target.closeTarget")} == {"T1", "T2"} and not rig.host.parked


def test_a_chrome_that_cannot_start_says_why(home, monkeypatch, rig):
    """S2."""
    rig.sync("w1")
    rig.came("T1")
    rig.chrome.cdp = None
    rig.chrome.proc = FakeProc(up=False)
    for setup, why in ((lambda: None, bc.NOT_STARTED),
                       (lambda: setattr(rig.chrome.proc, "quit", lambda sure=False: False), bc.STILL_HELD),
                       (lambda: monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: None), bc.NO_CHROME)):
        setup()
        rig.chrome._boot()
        rig.host.loop.run()
        assert {"type": "fail", "id": "w1", "url": WEB, "code": -2, "text": why} in rig.events


def test_a_trash_that_fails_loses_no_sign_in(home, monkeypatch):
    """R5: the browser ends first, the sign-ins go only after the folder."""
    from fastapi.responses import JSONResponse

    from fused_render.server import fs_mutate

    browser_profiles.ensure_default()
    row, _err = browser_profiles.create("Second")
    did = []
    monkeypatch.setattr(bc.HOST, "end_profile", lambda _pid: did.append("end") or True)
    monkeypatch.setattr(bc.HOST, "forget_profile", lambda _pid: did.append("forget") or True)
    # Never the real one: a test puts nothing in the person's Trash.
    monkeypatch.setattr(fs_mutate, "api_fs_delete", lambda **_k: did.append("trash") or JSONResponse({}, status_code=501))
    assert browser_profiles.delete(row["id"])[2] == 501 and did == ["end", "trash"]
    monkeypatch.setattr(fs_mutate, "api_fs_delete", lambda **_k: did.append("trash") or {"ok": True})
    assert browser_profiles.delete(row["id"])[2] == 200 and did[2:] == ["end", "trash", "forget"]


def _window(host, token):
    events: list[dict] = []
    host.open_window(token, 1777, events.append, lambda: None)

    def say(**body):
        host.window_message(token, json.dumps(body, separators=(",", ":")))
        host.loop.run()

    say(op="hello", v=1, keys=[])
    return events, say


def _popup(rig, say, opener, tid, session):
    rig.host.page_of(opener).tabs.note_input(opener, "button")
    rig.chrome._event("Page.windowOpen", {"url": WEB}, session)
    rig.came(tid, opener=rig.host.page_of(opener).target)


def test_a_popup_never_takes_the_name_of_one_alive_anywhere(rig):
    """R1: after a reload the pages left keep their names; new ones get new."""
    host = rig.host
    rig.sync("w1")
    rig.came("T1")
    _popup(rig, None, "w1", "P1", "ST1")
    old = host.page_of("p1")
    token = TOKEN
    for n, nxt in enumerate(("c" * 32, "d" * 32)):
        host.close_window(token)
        host.loop.run()
        _events, say = _window(host, nxt)
        say(op="adopt", **{"from": token})
        say(op="adopt", views={f"n{n}": "w1" if n == 0 else "n0"})
        say(op="sync", dpr=1, views=[{"id": f"n{n}", "url": WEB, "rect": [0, 0, 500, 400]}])
        _popup(rig, say, f"n{n}", f"Q{n}", "ST1")
        assert host.page_of(f"p{n + 2}", nxt) is not None and host.page_of(f"p{n + 2}", nxt) is not old
        token = nxt
    tabs = host.windows[token]
    assert tabs.left["p1"].handle is old and not old.gone and "p2" in tabs.left  # both reloads' are still known
    # Should two ever meet, the one replaced is closed, not lost.
    other = host.windows[token].left.pop("p2")
    tabs.left["p1x"] = other
    host.close_window(token)
    host.loop.run()
    _events, say = _window(host, "e" * 32)
    host.windows["e" * 32].left["p1x"] = tabs.left["p1"]
    say(op="adopt", **{"from": token})
    assert old.gone and not other.handle.gone


def test_a_page_with_no_window_is_frozen_and_goes_on_as_it_was(rig):
    """R2."""
    rig.sync("w1")
    rig.came("T1")
    page = rig.host.page_of("w1")
    rig.host.close_window(TOKEN)
    rig.host.loop.run()
    assert page.frozen and rig.cdp.of("Page.setWebLifecycleState") == [{"state": "frozen"}]
    assert rig.cdp.of("Emulation.setFocusEmulationEnabled")[-1] == {"enabled": False}
    _events, say = _window(rig.host, "c" * 32)
    say(op="adopt", **{"from": TOKEN})
    assert page.frozen  # not drawn yet
    say(op="adopt", views={"n1": "w1"})
    assert not page.frozen and rig.cdp.of("Page.setWebLifecycleState")[-1] == {"state": "active"}
    assert {"enabled": True} == rig.cdp.of("Emulation.setFocusEmulationEnabled")[-1] and page.lone_since is None


def test_a_tab_closed_before_it_is_drawn_ends_its_page_and_reloads_add_no_time(rig):
    """R2."""
    host, clock = rig.host, [1000.0]
    host.windows[TOKEN]._now = lambda: clock[0]
    rig.sync("w1", "w2")
    rig.came("T1")
    rig.came("T2")
    one, two = host.page_of("w1"), host.page_of("w2")
    token = TOKEN
    for n, nxt in enumerate(("c" * 32, "d" * 32, "e" * 32)):
        host.close_window(token)
        host.loop.run()
        _events, say = _window(host, nxt)
        host.windows[nxt]._now = lambda: clock[0]
        say(op="adopt", **{"from": token})
        if n == 0:
            say(op="drop", views=["w1", "nobody", 7])
            assert one.gone and not two.gone
        token = nxt
        clock[0] += bc.LEFT_S / 2
    assert two.lone_since == 1000.0
    host.windows[token]._expire_left()
    assert two.gone and not host.windows[token].left


@pytest.mark.parametrize("end", ["own", "dead", "alive"])
def test_a_system_that_will_not_list_its_processes(left, monkeypatch, end):
    """R3: PowerShell forbidden. What this server saw end has ended; so has
    a leftover whose recorded pid is gone; a live one is not guessed at."""
    proc, run = left
    monkeypatch.setattr(bc, "_command_lines", lambda: None)
    child = run()
    proc.launched(child.pid)
    if end == "own":
        proc._proc = child
        proc.stop = lambda **_k: (child.kill(), child.wait(), setattr(proc, "_proc", None))
    elif end == "dead":
        child.kill()
        child.wait()
        time.sleep(0.05)
    assert proc.quit() is (end != "alive")
    assert proc.left_traces() is (end == "alive")
    if end != "alive":
        assert proc.quit() is True and proc.quit(sure=True) is True  # and every time after


def test_only_a_browser_is_taken_for_one(home, monkeypatch, tmp_path):
    """R7, R6."""
    exe = tmp_path / "Google Chrome"
    exe.write_text("")
    where = "/Users/Jos\u00e9/x"
    switch = f"--user-data-dir={where} --no-first-run"
    rows = [(11, f"{exe} --headless=new {switch}"), (12, f"grep {switch}"), (13, f"/bin/zsh -c /opt/google/chrome/chrome --a {switch}"),
            (14, f"/opt/google/chrome/chrome {switch}"), (15, f"/some/chrome --type=gpu-process {switch}"), (16, f"vim {switch}"),
            (17, f'"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" {switch}'), (18, f"/some/chrome {switch}")]
    monkeypatch.setattr(bc, "_command_lines", lambda: rows)
    assert bc.holders(where) == [11, 14, 17, 18]


@pytest.mark.skipif(sys.platform != "darwin", reason="ps there")
def test_an_accented_folder_is_read_with_no_locale(left, monkeypatch, tmp_path):
    """R6: an app started from Finder has none."""
    proc, run = left
    where = str(tmp_path / "Jos\u00e9 \u6f22")
    child = run(where)
    for name in ("LANG", "LC_ALL", "LC_CTYPE"):
        monkeypatch.delenv(name, raising=False)
    assert bc.holders(where) == [child.pid]


def test_powershell_is_never_looked_for(monkeypatch):
    """R4."""
    ran = []
    monkeypatch.setattr(bc.sys, "platform", "win32")
    monkeypatch.setenv("SystemRoot", "C:\\Windows")
    monkeypatch.setattr(bc.subprocess, "run", lambda argv, **_k: ran.append(argv[0]) or SimpleNamespace(returncode=1, stdout=""))
    assert bc._command_lines() is None
    assert ran[0].startswith("C:\\Windows") and "WindowsPowerShell" in ran[0] and ran[0].endswith("powershell.exe")


def _jpeg(w, h):
    return (b"\xff\xd8\xff\xe0\x00\x04JF\xff\xc0\x00\x11\x08" + h.to_bytes(2, "big") + w.to_bytes(2, "big") + b"\x03")


def test_a_picture_of_the_last_size_is_asked_for_again(rig):
    """T1: seen at scale 2, 2682 wide for a page of 1353 by 747."""
    assert bc.fits(_jpeg(2706, 1494), 1353, 747) and bc.fits(_jpeg(1353, 747), 1353, 747) and bc.fits(b"JPEG", 1, 1)
    assert bc.fits(_jpeg(2460, 1358), 1230, 679.0909) and not bc.fits(_jpeg(2682, 1494), 1353, 747)
    rig.sync("w1")
    rig.came("T1")
    rig.view("w1")
    rig.host.loop.later.clear()

    def frame(w, h):
        rig.chrome._frame("ST1", {"data": base64.b64encode(_jpeg(w, h)).decode(), "sessionId": 1, "metadata": {"deviceWidth": 1353, "deviceHeight": 747}})

    frame(2706, 1494)
    assert not rig.host.loop.later
    for _ in range(bc.MISFITS + 3):
        frame(2682, 1494)
    assert len(rig.host.loop.later) == bc.MISFITS  # never without end
    n = len(rig.cdp.of("Page.startScreencast"))
    rig.host.loop.later[0]()
    assert len(rig.cdp.of("Page.startScreencast")) == n + 1
