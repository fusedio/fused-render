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
