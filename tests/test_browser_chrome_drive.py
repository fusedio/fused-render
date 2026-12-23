"""The chat's tools on Chrome-backed tabs (SPEC §58 BT-39, D1813): the owner
`browser_drive` talks to, over a fake DevTools socket. No Chrome is run."""
from __future__ import annotations

import json
import sys

import pytest

from fused_render import browser_chrome as bc
from fused_render import browser_drive as drive
from fused_render import browser_engine
from fused_render import browser_policy as bp
from test_browser_chrome import TOKEN, WEB, home, rig  # noqa: F401 — fixtures

OTHER = "b" * 32


@pytest.fixture
def tabs(rig, monkeypatch):  # noqa: F811
    """The rig's window with one tab `w1` on WEB, loaded; `drive` clean."""
    monkeypatch.setattr(bc, "HOST", rig.host)
    monkeypatch.delitem(sys.modules, "fused_render.browser_views", raising=False)
    for held in (drive._BOUND, drive._LAST_CALL, drive._TAKEN, drive._LOST, drive._GIVEN, drive._PREV, drive._BACKENDS):
        held.clear()
    rig.host.loop.on_loop = lambda: False
    rig.sync("w1")
    rig.came("T1")
    rig.owner = rig.host.windows[TOKEN]
    rig.page = rig.host.page_of("w1")
    rig.page.loading = False
    rig.main = lambda fn: (fn(), rig.host.loop.run())[0]
    return rig


def _sent(rig, method):  # noqa: F811
    return [p for m, p, _s in rig.cdp.sent if m == method]


def test_the_engine_is_the_host_whose_windows_are_there(tabs, monkeypatch):
    assert browser_engine.host() is bc
    assert browser_engine.on_screen_tab() == (tabs.owner, "w1")
    native = object()
    monkeypatch.setitem(sys.modules, "fused_render.browser_views", native)
    assert browser_engine.host() is bc        # a window is connected to ours
    monkeypatch.setattr(tabs.host, "windows", {})
    assert browser_engine.host() is native    # the desktop app's own views


def test_drive_is_offered_where_the_host_is_and_says_why_not(home, monkeypatch):  # noqa: F811
    monkeypatch.delenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", raising=False)
    assert drive.available() is None and bc.capabilities()["drive"] is True
    from fused_render.shell import prefs

    monkeypatch.setattr(sys, "platform", "darwin")    # a Mac app whose copy has no engine: the same words
    monkeypatch.setenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", "x")
    monkeypatch.setattr(prefs, "chromium_engine_in_use", lambda: False)
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: None)
    assert "Chrome" in drive.available()
    monkeypatch.setattr(bc, "_native_host", lambda: True)   # the Linux app's own views
    assert "cannot be driven" in drive.available()
    monkeypatch.setattr(prefs, "chromium_engine_in_use", lambda: True)
    assert drive.available() is None                  # its own Chromium windows
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert "off" in drive.available()


def test_the_agent_offers_the_tools_on_the_servers_word(home, monkeypatch):  # noqa: F811
    import importlib

    agent = importlib.import_module("fused_render.claude_agent.agent")
    monkeypatch.setattr(agent, "_origin", lambda: "http://127.0.0.1:1")
    monkeypatch.setattr(agent, "_home_dir", lambda: str(home))
    monkeypatch.delenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", raising=False)
    monkeypatch.delenv("FUSED_RENDER_BROWSER_HOST", raising=False)
    (home / "prefs.json").write_text(json.dumps({"browser_enabled": True}))
    assert agent._browser_tools_supported() is False
    monkeypatch.setenv("FUSED_RENDER_BROWSER_HOST", "chrome")
    assert agent._browser_tools_supported() is True
    (home / "prefs.json").write_text(json.dumps({"browser_enabled": False}))
    assert agent._browser_tools_supported() is False


def test_config_says_the_host_and_takes_it_back(home, monkeypatch):  # noqa: F811
    import os

    from fused_render.server.routers import config
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_BROWSER_HOST", "stale")
    assert config._browser_tabs_host() == "chrome" and os.environ["FUSED_RENDER_BROWSER_HOST"] == "chrome"
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert config._browser_tabs_host() is None and "FUSED_RENDER_BROWSER_HOST" not in os.environ


def test_a_click_is_real_input_on_screen_and_off(tabs, monkeypatch):
    tab = drive._Tab(tabs.owner, "w1", tabs.main)
    drive._mouse(tab, {"x": 5, "y": 6})
    kinds = [p["type"] for p in _sent(tabs, "Input.dispatchMouseEvent")]
    assert kinds == ["mouseMoved", "mousePressed", "mouseReleased"]
    tabs.sync("w1", rect=None)
    assert tab.state()["shown"] is False and drive._takes_input(tab)


def test_a_failed_command_is_an_error_not_a_hang(tabs):
    tabs.cdp.call = lambda m, p=None, s=None, done=None: done(None, "No node with given id")
    out = tabs.owner.devtools_batch("w1", [("DOM.resolveNode", {})])
    assert isinstance(out[0], RuntimeError) and "No node" in str(out[0])
    with pytest.raises(RuntimeError, match="gone"):
        tabs.owner.devtools_batch("nope", [("DOM.resolveNode", {})])


def test_a_dialog_the_chats_call_opened_is_answered_for_it(tabs):
    _v, seen = tabs.view("w1")
    tabs.owner.catch_dialogs("w1", True)
    tabs.event("T1", "Page.javascriptDialogOpening", type="prompt", message="name?", defaultPrompt="bob", url=WEB)
    assert _sent(tabs, "Page.handleJavaScriptDialog") == [{"accept": True, "promptText": "bob"}]
    assert tabs.owner.release_dialogs("w1")["dialogs"] == [{"kind": "prompt", "text": "name?", "answer": "ok"}]
    assert not [m for m in seen if m.get("t") == "ask"]
    tabs.event("T1", "Page.javascriptDialogOpening", type="alert", message="yours", url=WEB)
    assert [m["text"] for m in seen if m.get("t") == "ask"] == ["yours"]   # the person's again


def test_the_tools_press_opens_one_tab_and_spares_the_persons(tabs):
    tabs.owner.note_input("w1", "button")
    tabs.owner.tool_pressed("w1")
    assert tabs.owner._spend_press("w1") and tabs.owner._views["w1"].touched > 0
    assert tabs.owner._spend_press("w1") and not tabs.owner._spend_press("w1")


def test_only_the_persons_input_is_told_and_never_what_they_typed(tabs):
    tabs.owner.take_person_log("w1")   # a chat drives it from now on
    tabs.cdp.sent.clear()
    tabs.cdp.answers["Runtime.evaluate"] = {"result": {"value": {"how": "type", "role": "field", "text": "Name"}}}
    v, _seen = tabs.view("w1")
    tabs.tell("w1", v, t="cdp", m="Input.dispatchKeyEvent", p={"type": "keyDown", "key": "z", "text": "z"})
    tabs.tell("w1", v, t="cdp", m="Input.insertText", p={"text": "s3cret"})
    tabs.tell("w1", v, t="cdp", m="Input.dispatchKeyEvent", p={"type": "keyDown", "key": "c", "modifiers": 2})
    asked = [p["expression"] for p in _sent(tabs, "Runtime.evaluate")]
    assert len(asked) == 2 and not any("s3cret" in e for e in asked)
    tabs.owner.devtools("w1", "Input.insertText", {"text": "by the chat"})
    assert tabs.owner.take_person_log("w1") == [{"how": "type", "role": "field", "text": "Name"}]
    assert tabs.owner.take_person_log("w1") == []


def test_a_chat_keeps_its_tab_across_a_dropped_socket_and_loses_a_closed_one(tabs):
    drive._bind("c1", drive._Tab(tabs.owner, "w1", tabs.main))
    assert drive._bound_tab(tabs.main, "c1", "read").vid == "w1"
    tabs.host.close_window(TOKEN)
    with pytest.raises(drive.Refused, match="reconnecting"):   # not lost for a dropped socket
        drive._bound_tab(tabs.main, "c1", "read")
    tabs.host.open_window(OTHER, 1777, tabs.events.append, lambda: None)
    for msg in ({"op": "front", "on": True, "visible": True}, {"op": "hello", "v": 1, "keys": []},
                {"op": "adopt", "from": TOKEN}, {"op": "adopt", "views": {"w1": "w1"}},
                {"op": "sync", "dpr": 1, "views": [{"id": "w1", "url": WEB, "rect": [0, 0, 9, 9]}]}):
        tabs.host.window_message(OTHER, json.dumps(msg, separators=(",", ":")))
    tabs.host.loop.run()
    again = drive._bound_tab(tabs.main, "c1", "read")
    assert again is not None and again.owner is tabs.host.windows[OTHER]
    assert again.key != (TOKEN, "w1")   # no ref of the page before is kept
    tabs.host.window_message(OTHER, json.dumps({"op": "sync", "dpr": 1, "views": []}))
    tabs.host.loop.run()
    with pytest.raises(drive.Refused, match="gone"):
        drive._bound_tab(tabs.main, "c1", "read")
    assert "c1" in drive._LOST


def _reloaded(rig, views):  # noqa: F811
    """The window's page reloaded: a new document, the old one's token, and
    ``views`` {its view: the view that was}."""
    rig.host.close_window(TOKEN)
    rig.host.loop.run()
    rig.host.open_window(OTHER, 1777, rig.events.append, lambda: None)
    for msg in ({"op": "hello", "v": 1, "keys": []}, {"op": "adopt", "from": TOKEN}, *([{"op": "adopt", "views": views}] if views else []),
                {"op": "sync", "dpr": 1, "views": [{"id": v, "url": WEB, "rect": [0, 0, 9, 9]} for v in views]}):
        rig.host.window_message(OTHER, json.dumps(msg, separators=(",", ":")))
    rig.host.loop.run()
    return rig.host.windows[OTHER]


def test_a_chat_and_a_calls_notes_follow_their_tab_over_a_reload(tabs):
    from fused_render import browser_call_chat as cc

    drive._bind("c1", drive._Tab(tabs.owner, "w1", tabs.main))
    cc.remember_owner(tabs.owner, "w1", "c1")
    now = _reloaded(tabs, {"n1": "w1"})
    mine = drive._bound_tab(tabs.main, "c1", "read")
    assert (mine.owner, mine.vid) == (now, "n1") and tabs.host.page_of("n1") is tabs.page
    assert cc.owner_of("w1") is now and cc.owner_of("n1") is now and cc._CHATS["n1"] == "c1"


def test_a_frozen_page_refuses_at_once_and_never_hangs_a_call(tabs):
    import threading
    import time

    assert tabs.owner.devtools_batch("w1", [("DOM.enable", {})]) == [{}]
    real, tabs.cdp.call = tabs.cdp.call, lambda *a, **k: None   # asked, and never answered
    threading.Timer(0.1, lambda: setattr(tabs.page, "frozen", True)).start()
    t0 = time.monotonic()
    for _ in range(2):                                # under way as the window went; then asked after
        with pytest.raises(RuntimeError, match="try again"):
            tabs.owner.devtools_batch("w1", [("DOM.enable", {})])
    assert time.monotonic() - t0 < 3
    tabs.cdp.call, tabs.page.frozen = real, False
    assert tabs.owner.devtools_batch("w1", [("DOM.enable", {})]) == [{}]


def test_a_tab_not_drawn_again_yet_is_not_gone(tabs):
    drive._bind("c1", drive._Tab(tabs.owner, "w1", tabs.main))
    _reloaded(tabs, {})
    with pytest.raises(drive.Refused, match="not drawn"):
        drive._bound_tab(tabs.main, "c1", "read")
    assert "c1" not in drive._LOST
    assert drive._bound_tab(tabs.main, "c1", "open") is None and "c1" in drive._LOST   # it may have a new one


def test_the_window_the_person_is_in_is_the_one_meant(tabs):
    tabs.host.open_window(OTHER, 1777, tabs.events.append, lambda: None)
    other = tabs.host.windows[OTHER]
    for msg in ('{"op":"hello","v":1,"keys":[]}', json.dumps({"op": "sync", "dpr": 1, "views": [
            {"id": "w9", "url": WEB, "rect": [0, 0, 9, 9], "chat": "c9"}]}), '{"op":"front","on":true,"visible":true}'):
        tabs.host.window_message(OTHER, msg)
    tabs.host.loop.run()
    assert bc.on_screen_tab() == (other, "w9") and bc.front_window() is other
    assert bc.chat_tab("c9") == (other, "w9") and bc.chat_tab("nobody") is None
    tabs.host.window_message(OTHER, '{"op":"front","on":false,"visible":false}')
    tabs.host.loop.run()
    assert bc.on_screen_tab() == (tabs.owner, "w1") and bc.front_window() is tabs.owner


def test_chrome_sizes_the_picture_itself(tabs, monkeypatch):
    """No imaging library: the JPEG comes at its final size, private fields
    still looked at and covered first."""
    import base64

    jpeg = b"\xff\xd8\xff\xe0\x00\x04ab\xff\xc0\x00\x0b\x08" + (350).to_bytes(2, "big") + (1400).to_bytes(2, "big") + b"\0" * 8
    asked: list = []

    def call(method, params=None, session=None, done=None):
        asked.append(method)
        if method == "Page.captureScreenshot":
            tabs.shot = params
            done({"data": base64.b64encode(jpeg).decode()}, None)
        elif done is not None:
            value = {"innerWidth": {"w": 2800, "h": 700, "sx": 0, "sy": 90}}.get(params.get("expression", "")[5:15])
            done({"result": {"value": value}, "root": {}}, None)

    tabs.cdp.call = call
    monkeypatch.setattr(drive._Tab, "snapshot", lambda self, *a, **k: {})
    tab = drive._Tab(tabs.owner, "w1", tabs.main)
    monkeypatch.setattr(tab, "eval", lambda js: {"w": 2800, "h": 700, "sx": 0, "sy": 90} if "innerWidth" in js
                        else {"held": 0, "covered": 0})
    monkeypatch.setattr(drive, "_closed_field_holds_value", lambda _t: False)
    out = drive._screenshot(tab, {})
    assert tabs.shot["format"] == "jpeg" and tabs.shot["clip"] == {
        "x": 0.0, "y": 90.0, "width": 2800.0, "height": 700.0, "scale": 0.25}
    assert "1400×350 image pixels" in out["image_note"]


# ---- listening --------------------------------------------------------------------------

class _Rec:
    """A recogniser that hands back what it was given."""

    made: list = []
    problem = staticmethod(lambda: None)

    def __init__(self, on_segment, on_state, locale=None):
        self.on_segment, self.on_state, self.pcm, self.closed = on_segment, on_state, b"", False
        _Rec.made.append(self)

    def start(self):
        self.on_state("ready", None)

    def write(self, pcm):
        self.pcm += pcm

    def close(self):
        self.closed = True

    kill = close


class _Src:
    def __init__(self, owner, vid, site, feed, left, info=None):
        self.stopped = False

    def start(self):
        pass

    def stop(self):
        self.stopped = True


@pytest.fixture
def hears(tabs, monkeypatch):
    """`tabs` with a recogniser and a tab source of stubs; `until` waits."""
    import time

    from fused_render import browser_caps
    from fused_render import browser_listen as bl

    _Rec.made = []
    monkeypatch.setitem(bl.FACTORIES, "recognizer", _Rec)
    monkeypatch.setitem(bl.FACTORIES, "tab", _Src)
    monkeypatch.setattr(browser_caps, "_known", None)
    monkeypatch.setattr(bl, "END_SPAWN", lambda fn: fn())
    monkeypatch.setattr(bl, "_main", lambda fn: fn())

    def until(ok, s=3.0):
        end = time.time() + s
        while time.time() < end:
            tabs.host.loop.run()
            if ok():
                return True
            time.sleep(0.01)
        return False

    tabs.bl, tabs.until = bl, until
    yield tabs
    bl.stop_all("test", hard=True)


def _states(rig):  # noqa: F811
    return [e["state"] for e in rig.events if e.get("type") == "listen"]


def test_the_ear_starts_the_tabs_side_and_the_shell_captures_the_person(hears):
    assert bc.capabilities()["listen"] is True
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: "listening" in _states(hears))
    assert hears.until(lambda: {"type": "mic", "on": True} in hears.events)
    assert len(_Rec.made) == 1                       # no recogniser for a microphone nobody gave yet
    hears.host.window_pcm(TOKEN, b"\1\0")            # before the shell's yes: dropped
    hears.host.window_message(TOKEN, '{"op":"mic","on":true}')
    assert hears.until(lambda: len(_Rec.made) == 2)
    hears.host.window_pcm(TOKEN, b"\2\0" * 8)
    assert hears.until(lambda: _Rec.made[1].pcm == b"\2\0" * 8)
    hears.host.window_message(TOKEN, '{"op":"mic","on":true}')   # said again for another tab
    hears.host.window_pcm("c" * 32, b"\3\0")         # another window's
    hears.send(op="listen", id="w1", on=False)
    assert hears.until(lambda: {"type": "mic", "on": False} in hears.events)
    assert _states(hears)[-1] == "off" and len(_Rec.made) == 2 and all(r.closed for r in _Rec.made)
    hears.host.window_pcm(TOKEN, b"\4\0")
    assert _Rec.made[1].pcm == b"\2\0" * 8


def test_off_while_it_still_starts_leaves_nothing_running(hears, monkeypatch):
    import threading

    gate, made = threading.Event(), []

    class Slow(_Rec):
        def start(self):
            gate.wait(5)

    class Src(_Src):
        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            made.append(self)

    monkeypatch.setitem(hears.bl.FACTORIES, "recognizer", Slow)
    monkeypatch.setitem(hears.bl.FACTORIES, "tab", Src)
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: _Rec.made)
    hears.send(op="listen", id="w1", on=False)
    assert _states(hears)[-1] == "off"
    gate.set()
    assert hears.until(lambda: not any(t.name == "listen-start" for t in threading.enumerate()))
    assert all(s.stopped for s in made) and _Rec.made[0].closed and not hears.owner.mics


def test_a_refused_microphone_leaves_the_tabs_side_and_says_so(hears):
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: hears.owner.mics)
    hears.host.window_message(TOKEN, '{"op":"mic","on":false,"why":"denied"}')
    assert hears.until(lambda: any("allow it for this page" in str(e.get("detail")) for e in hears.events))
    assert _states(hears)[-1] == "listening" and len(_Rec.made) == 1


def test_a_closed_tab_and_a_dropped_window_stop_listening(hears):
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: hears.owner.mics)
    hears.host.close_window(TOKEN)
    assert hears.until(lambda: hears.bl.session_of(hears.owner, "w1") is None and not hears.owner.mics)
    assert hears.owner._views                         # the page itself waits for a reload; the tap was told to stop
    assert any(p["expression"] == hears.bl.STOP_JS for p in _sent(hears, "Runtime.evaluate"))
    assert all(r.closed for r in _Rec.made)


def test_listening_is_absent_with_browser_off(hears):
    from fused_render.shell import prefs

    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: _Rec.made)
    prefs.write_pref(prefs.BROWSER_KEY, False)
    assert hears.bl.stop_if_disabled() == 1 and _Rec.made[0].closed
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: _states(hears)[-1] == "error")


def test_a_chat_whose_tab_was_closed_or_taken_neither_hears_nor_starts(hears, monkeypatch):
    """The harness rules (D1765, D1814) on this host's own windows."""
    monkeypatch.setattr(drive, "available", lambda: None)
    drive._bind("c1", drive._Tab(hears.owner, "w1", hears.main))
    out = hears.bl.tool({"op": "on", "chat": "c1"}, hears.main)
    assert out["state"] in ("starting", "listening")
    hears.sync()                                      # its tab closes
    hears.host.loop.run()
    for op in ("on", "transcript"):
        with pytest.raises(hears.bl.Refused):
            hears.bl.tool({"op": op, "chat": "c1"}, hears.main)
    hears.sync("w2")                                  # the person opens another
    hears.host.loop.run()
    with pytest.raises(hears.bl.Refused, match="gone"):
        hears.bl.tool({"op": "on", "chat": "c1"}, hears.main)


def test_a_failed_side_of_the_persons_lets_their_microphone_go(hears):
    hears.send(op="listen", id="w1", on=True)
    assert hears.until(lambda: hears.owner.mics)
    hears.host.window_message(TOKEN, '{"op":"mic","on":true}')
    assert hears.until(lambda: len(_Rec.made) == 2)
    _Rec.made[1].on_state("error", "it broke")
    assert hears.until(lambda: {"type": "mic", "on": False} in hears.events and not hears.owner.mics)
    assert _states(hears)[-1] == "listening"


def test_a_pull_takes_no_more_sound_than_the_page_can_hold_and_a_hung_page_ends_it(tabs, monkeypatch):
    import base64
    import threading

    from fused_render import browser_listen as bl

    monkeypatch.setattr(bl, "PULL_S", 0.0)
    monkeypatch.setattr(bl, "_main", lambda fn: fn())
    fed, left, step = [], threading.Event(), [0]
    src = bl.TabSource(tabs.owner, "w1", "example.com", lambda pcm: fed.append(len(pcm)), lambda why: left.set())
    src._inject = lambda: True
    src._page_check = lambda: True
    src._speakers = lambda: None

    def ev(expression):
        step[0] += 1
        if step[0] == 1:
            return {"result": {"value": {"pcm": "A" * (bl.MAX_PULL + 4)}}}
        if step[0] == 2:
            return {"result": {"value": {"pcm": base64.b64encode(b"\0" * 320).decode()}}}
        raise TimeoutError("no answer")

    src._eval = ev
    src.start()
    assert left.wait(10) and fed == [320]
    src.stop()


def test_every_document_carries_the_dormant_registry(hears):
    from fused_render import browser_caps
    from fused_render.browser_listen import HOOK_JS

    def scripts():
        return [p["source"] for p in _sent(hears, "Page.addScriptToEvaluateOnNewDocument")]

    hears.sync("w1", "w3")
    hears.came("T2")
    assert HOOK_JS in scripts()
    hears.cdp.sent.clear()
    browser_caps._known = False                       # no recogniser: nothing to hear for
    hears.sync("w1", "w3", "w4")
    hears.came("T3")
    assert scripts() and HOOK_JS not in scripts()


def test_the_host_socket_takes_only_the_microphones_pcm(home, monkeypatch):  # noqa: F811
    from test_browser_chrome import ORIGIN, _client

    from fused_render.server.routers import browser_chrome as route

    got: list = []
    monkeypatch.setattr(bc.HOST, "window_pcm", lambda token, pcm: got.append((token, len(pcm))))
    with _client().websocket_connect("/api/browser/chrome/host", headers=dict(ORIGIN),
                                     subprotocols=["fused." + TOKEN]) as ws:
        for piece in (b"\0" * 3, b"\0" * (route.MAX_PCM + 2), b"\0" * 3200):
            ws.send_bytes(piece)
        ws.send_text('{"op":"hello","v":1,"keys":[]}')
        assert ws.receive_json()["type"] == "hello"
    assert got == [(TOKEN, 3200)]


# ---- the page's camera and microphone ------------------------------------------------------

from fused_render import browser_chrome_media as media  # noqa: E402

ORIGIN_OF_WEB = "https://example.com"


@pytest.fixture
def cams(tabs):
    """`tabs`, its page asking for devices; `asks` = what the viewer saw."""
    media._HINTED.clear()
    tabs.viewer, tabs.seen = tabs.view("w1")

    def wants(*kinds, n=1, origin=ORIGIN_OF_WEB, own=None, ctx=7, session="T1"):
        tabs.cdp.answers["Runtime.evaluate"] = {"result": {"value": origin}}
        tabs.event(session, "Runtime.bindingCalled", name=media._BIND, executionContextId=ctx,
                   payload=json.dumps({"n": n, "o": own or origin, **{k: True for k in kinds}}))

    def replies():
        return [p["expression"].split("](")[1] for p in _sent(tabs, "Runtime.evaluate") if media._ANSWER in p["expression"]]

    def grants():
        return [(p["origin"], p["permission"]["name"], p["setting"]) for p in _sent(tabs, "Browser.setPermission")]

    tabs.wants, tabs.replies, tabs.grants = wants, replies, grants
    tabs.asks = lambda: [m for m in tabs.seen if m.get("t") == "ask"]
    return tabs


def test_a_page_gets_the_camera_only_after_the_persons_yes_and_is_not_asked_again(cams):
    cams.wants("camera", "microphone")
    [ask] = cams.asks()
    assert ask["kind"] == "permission" and ask["title"] == "example.com wants to use your camera and microphone"
    assert cams.replies() == [] and cams.grants() == []
    cams.tell("w1", cams.viewer, t="answer", key=ask["key"], ok=True)
    assert cams.grants() == [(ORIGIN_OF_WEB, "camera", "granted"), (ORIGIN_OF_WEB, "microphone", "granted")]
    assert cams.replies() == ["1, true)"]
    cams.wants("microphone", n=2)                     # remembered: no question, one quiet line
    assert len(cams.asks()) == 1 and cams.replies()[-1] == "2, true)"
    assert [e["kinds"] for e in cams.events if e.get("type") == "perm-hint"] == [["microphone"]]


def test_only_a_mac_is_said_to_ask_too(cams, monkeypatch):
    for n, (system, words) in enumerate((("win32", ""), ("linux", ""), ("darwin", "macOS may ask you too, once."))):
        monkeypatch.setattr(media.sys, "platform", system)
        cams.wants("camera", n=n)
        assert cams.asks()[-1]["text"] == words


def test_a_no_is_kept_and_a_closed_dialog_keeps_nothing(cams):
    cams.wants("microphone")
    cams.tell("w1", cams.viewer, t="answer", key=cams.asks()[-1]["key"], ok=False)
    assert cams.replies() == ["1, false)"] and cams.grants() == []
    cams.wants("microphone", n=2)                     # again at once: not put to the person
    assert len(cams.asks()) == 1 and cams.replies() == ["1, false)", "2, false)"]
    cams.tell("w1", cams.viewer, t="cdp", m="Input.dispatchMouseEvent", p={"type": "mousePressed", "x": 1, "y": 1})
    cams.wants("microphone", n=4)
    cams.tell("w1", cams.viewer, t="answer", key=cams.asks()[-1]["key"], ok=False, no=True)
    assert cams.grants() == [(ORIGIN_OF_WEB, "microphone", "denied")]
    cams.wants("microphone", n=3)
    assert len(cams.asks()) == 2 and cams.replies() == ["1, false)", "2, false)", "4, false)", "3, false)"]


def test_another_sites_frame_is_never_the_one_asking(cams):
    for i, bad in enumerate(("https://evil.test", "null", None, "https://example.com:444")):
        cams.wants("camera", n=i, origin=bad)
    cams.wants("camera", n=9, own="null")             # a sandboxed frame of the site's own address
    assert cams.asks() == [] and cams.grants() == [] and cams.replies() == [f"{i}, false)" for i in (0, 1, 2, 3, 9)]


def test_another_sites_frame_has_what_the_tabs_site_was_given_after_a_restart_too(cams):
    from fused_render.shell import browser_site_permissions as sp

    sp.set_state(cams.chrome.profile_id, bp.origin_key(WEB), ["camera"], "allow")
    cams.wants("camera", origin="https://widget.test")
    assert cams.asks() == [] and cams.replies() == ["1, true)"]
    assert cams.grants() == [(bp.origin_key(WEB), "camera", "granted")]   # told to this Chrome first


def test_a_request_asked_again_is_one_question(cams):
    cams.wants("camera")
    cams.wants("camera")                              # a frame moved: the script says it again
    assert len(cams.asks()) == 1 and cams.replies() == []
    cams.event("T1", "Page.frameNavigated", frame={"id": "F2", "parentId": "T1", "url": "https://ad.test/"})
    assert cams.page.media_asking and len(cams.page.permission_asks) == 1


def test_a_message_can_only_ask(cams):
    for payload in ("{", "[]", json.dumps({"n": True, "camera": True}), json.dumps({"n": "1", "camera": True}),
                    json.dumps({"n": 1, "screen": True, "geolocation": True}), json.dumps({"n": 1, "camera": "yes"})):
        cams.event("T1", "Runtime.bindingCalled", name=media._BIND, executionContextId=7, payload=payload)
    cams.event("T1", "Runtime.bindingCalled", name="other", executionContextId=7, payload='{"n":1,"camera":true}')
    assert cams.asks() == [] and cams.grants() == [] and cams.replies() == []


def test_the_chats_tools_never_answer_for_the_person(cams):
    cams.owner.catch_dialogs("w1", True)              # a click with accept: true
    cams.wants("camera")
    assert len(cams.asks()) == 1 and cams.grants() == []


def test_a_question_dies_with_its_page(cams):
    cams.wants("camera")
    key = cams.asks()[-1]["key"]
    cams.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://other.test/"})
    cams.tell("w1", cams.viewer, t="answer", key=key, ok=True)
    assert "granted" not in [s for _o, _k, s in cams.grants()] and cams.page.permission_asks == {}


def test_a_page_let_to_the_camera_goes_with_its_window_not_ten_seconds_later(cams):
    """A reload keeps the pages alive (BT-38), never a capture."""
    def closed():
        return [p["targetId"] for p in _sent(cams, "Target.closeTarget")]

    cams.host.close_window(TOKEN)
    cams.host.loop.run()
    assert closed() == [] and TOKEN in cams.host.parked            # a page with no device waits
    cams.host.parked.clear()
    cams.host.windows[TOKEN] = cams.owner
    cams.wants("camera")
    cams.tell("w1", cams.viewer, t="answer", key=cams.asks()[-1]["key"], ok=True)
    cams.host.close_window(TOKEN)
    cams.host.loop.run()
    assert closed() == ["T1"] and cams.owner._views == {}          # closed, not frozen: Chrome lets go of the device
    assert not [p for p in _sent(cams, "Page.setWebLifecycleState") if p["state"] == "frozen"][1:]


def test_the_marks_follow_what_the_page_holds(cams, monkeypatch):
    def told():
        return [(e["camera"], e["microphone"]) for e in cams.events if e.get("type") == "capture"]

    def uses(**k):
        cams.event("T1", "Runtime.bindingCalled", name=media._BIND, executionContextId=7, payload=json.dumps(k))

    uses(camera=True, microphone=True)
    uses(camera=True, microphone=True)
    uses(camera=False, microphone=True)
    assert told() == [(True, True), (False, True)]
    monkeypatch.setattr(media, "USE_S", -1.0)         # silent for too long
    answer: list = [None]

    def call(method, params=None, session=None, done=None):
        if done is not None and params.get("expression") == "1":
            done(None, answer[0]) if answer[0] else None

    real, cams.cdp.call = cams.cdp.call, call
    cams.owner._still(cams.page)                      # an alert() is up: no answer, still in use
    assert told()[-1] == (False, True)
    answer[0] = "Cannot find context with specified id"
    cams.page.uses_watched = False
    cams.owner._still(cams.page)                      # its frame is gone
    assert told()[-1] == (False, False)
    cams.cdp.call = real
    uses(camera=True, microphone=False)
    cams.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://other.test/"})
    assert told()[-1] == (False, False)


def test_the_bars_control_changes_the_answer_and_chrome_with_it(cams):
    def last():
        return [e for e in cams.events if e.get("type") == "site-perms"][-1]

    cams.send(op="perm", id="w1", do="get")
    assert last()["perms"]["camera"] == "ask" and last()["reload"] is False
    cams.event("T1", "Runtime.bindingCalled", name=media._BIND, executionContextId=7,
               payload='{"camera":true,"microphone":false}')
    cams.send(op="perm", id="w1", do="set", kind="camera", state="block")
    assert last()["perms"]["camera"] == "block" and last()["reload"] is True
    cams.send(op="perm", id="w1", do="reset")
    assert last()["perms"]["camera"] == "ask"
    assert [s for _o, k, s in cams.grants() if k == "camera"] == ["denied", "prompt"]


def test_every_new_document_gets_the_way_to_ask(cams):
    cams.cdp.sent.clear()
    cams.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": "https://example.com/next"})
    names = [m for m, p, _s in cams.cdp.sent if p.get("name") == media._BIND]
    assert names == ["Runtime.removeBinding", "Runtime.addBinding"]


def test_a_site_never_answered_reads_ask_and_a_blocked_one_denied(cams):
    """Chrome's own kept "denied" would stop a call page from ever asking."""
    def opened():
        cams.cdp.sent.clear()
        cams.event("T1", "Page.frameNavigated", frame={"id": "T1", "url": WEB})
        return [(k, s) for _o, k, s in cams.grants()]

    assert opened() == [("camera", "prompt"), ("microphone", "prompt")]
    cams.wants("camera")
    cams.tell("w1", cams.viewer, t="answer", key=cams.asks()[-1]["key"], ok=True)
    cams.send(op="perm", id="w1", do="set", kind="microphone", state="block")
    assert opened() == [("microphone", "denied")]     # the granted one is left as it is


def test_block_offers_a_reload_wherever_there_was_a_grant(cams):
    """Whatever the page's own mark says."""
    cams.wants("microphone")
    cams.tell("w1", cams.viewer, t="answer", key=cams.asks()[-1]["key"], ok=True)
    cams.send(op="perm", id="w1", do="set", kind="microphone", state="block")
    [told] = [e for e in cams.events if e.get("type") == "site-perms"]
    assert told["in_use"]["microphone"] is False and told["reload"] is True
    assert cams.grants()[-1][1:] == ("microphone", "denied")


def test_a_popups_id_is_never_used_twice(tabs):
    def popup(owner):
        owner.tool_pressed("w1")
        return owner.popup("w1", WEB).vid

    first = popup(tabs.owner)
    tabs.host.close_window(TOKEN)
    tabs.host.open_window(OTHER, 1777, tabs.events.append, lambda: None)
    for msg in ({"op": "hello", "v": 1, "keys": []}, {"op": "sync", "dpr": 1, "views": [{"id": "w1", "url": WEB, "rect": [0, 0, 9, 9]}]}):
        tabs.host.window_message(OTHER, json.dumps(msg))
    tabs.host.loop.run()
    again = popup(tabs.host.windows[OTHER])
    assert again != first and int(again[1:]) > int(first[1:])


def test_only_a_test_gets_a_fake_camera(monkeypatch):
    monkeypatch.delenv(media.FAKE_ENV, raising=False)
    assert media.launch_flags() == []
    monkeypatch.setenv(media.FAKE_ENV, "1")
    assert media.launch_flags() == ["--use-fake-device-for-media-stream"]
