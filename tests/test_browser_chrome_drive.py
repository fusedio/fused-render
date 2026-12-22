"""The chat's tools on Chrome-backed tabs (SPEC §58 BT-39, D1813): the owner
`browser_drive` talks to, over a fake DevTools socket. No Chrome is run."""
from __future__ import annotations

import json
import sys

import pytest

from fused_render import browser_chrome as bc
from fused_render import browser_drive as drive
from fused_render import browser_engine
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
    monkeypatch.setattr(bc.bots_browser, "found_chrome", lambda: None)
    assert "Chrome" in drive.available()
    monkeypatch.setattr(bc, "_native_host", lambda: True)   # the Linux app's own views
    assert "cannot be driven" in drive.available()
    from fused_render.shell import prefs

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
    doc = "d" * 32
    tabs.send(op="front", on=True, visible=True, doc=doc)
    drive._bind("c1", drive._Tab(tabs.owner, "w1", tabs.main))
    assert drive._bound_tab(tabs.main, "c1", "read").vid == "w1"
    tabs.host.close_window(TOKEN)
    tabs.host.open_window(OTHER, 1777, tabs.events.append, lambda: None)
    for msg in ({"op": "front", "on": True, "visible": True, "doc": doc}, {"op": "hello", "v": 1, "keys": []},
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


def test_the_window_the_person_is_in_is_the_one_meant(tabs):
    tabs.host.open_window(OTHER, 1777, tabs.events.append, lambda: None)
    other = tabs.host.windows[OTHER]
    for msg in ('{"op":"hello","v":1,"keys":[]}', json.dumps({"op": "sync", "dpr": 1, "views": [
            {"id": "w9", "url": WEB, "rect": [0, 0, 9, 9], "chat": "c9"}]}), '{"op":"front","on":true,"visible":true,"doc":""}'):
        tabs.host.window_message(OTHER, msg)
    tabs.host.loop.run()
    assert bc.on_screen_tab() == (other, "w9") and bc.front_window() is other
    assert bc.chat_tab("c9") == (other, "w9") and bc.chat_tab("nobody") is None
    tabs.host.window_message(OTHER, '{"op":"front","on":false,"visible":false,"doc":""}')
    tabs.host.loop.run()
    assert bc.on_screen_tab() == (tabs.owner, "w1") and bc.front_window() is tabs.owner


def test_a_picture_is_shrunk_without_quartz():
    import io

    from PIL import Image

    raw = io.BytesIO()
    Image.new("RGBA", (2800, 700), (1, 2, 3, 255)).save(raw, "PNG")
    data, w, h = drive._shrink_pillow(raw.getvalue(), 1400, 0.7)
    assert (w, h) == (1400, 350) and data[:2] == b"\xff\xd8"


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
