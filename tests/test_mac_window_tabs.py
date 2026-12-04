"""Tabs mode in the macOS windows (mac_window.py, SPEC §56 WS-52, D1557): which
window is a workspace host, how a new-window open of an in-app page becomes a
tab of it, and File → New Window turning into New Tab. The decisions are
window_policy's (test_window_policy_tabs.py); this pins the manager's enacting
of them against stand-in windows."""
import sys
import types

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="AppKit only")

PORT = 1777
APP = f"http://127.0.0.1:{PORT}"


def _mw():
    pytest.importorskip("AppKit")
    pytest.importorskip("WebKit")
    from fused_render import mac_window

    return mac_window


def _win(host=False):
    w = types.SimpleNamespace(ns=object(), workspace_host=host, scripts=[], shown=0)
    w.webview = types.SimpleNamespace(
        evaluateJavaScript_completionHandler_=lambda js, done: w.scripts.append(js))
    w.show = lambda: setattr(w, "shown", w.shown + 1)
    return w


def _manager(mw, *windows):
    m = types.SimpleNamespace(port=PORT, enabled=True, home_url=APP + "/", opened=[],
                              _windows=list(windows))
    m.open = m.opened.append
    m.key = lambda: None
    m.front = lambda: None
    for name in ("_pick", "host_window", "send_to_host", "open_from", "open_page",
                 "workspace_message"):
        setattr(m, name, getattr(mw.WindowManager, name).__get__(m))
    return m


def test_the_page_says_whether_its_window_is_a_host():
    mw = _mw()
    w = _win()
    m = _manager(mw, w)
    m.workspace_message(w, "host")
    assert w.workspace_host is True
    m.workspace_message(w, "dark")  # not ours: ignored
    assert w.workspace_host is True
    m.workspace_message(w, "page")
    assert w.workspace_host is False


def test_a_new_window_open_from_a_host_is_a_tab_of_that_window():
    mw = _mw()
    origin, other = _win(host=True), _win(host=True)
    m = _manager(mw, other, origin)
    m.open_from(APP + "/explorer/view/Users/me/a.csv", origin)
    assert m.opened == []
    assert len(origin.scripts) == 1 and other.scripts == []
    assert '"/explorer/view/Users/me/a.csv"' in origin.scripts[0]
    assert origin.shown == 1


def test_a_new_window_open_from_a_page_or_of_no_page_is_a_window():
    mw = _mw()
    page, host = _win(), _win(host=True)
    m = _manager(mw, host, page)
    # From a window that is no host: a window, even with a host open elsewhere.
    m.open_from(APP + "/tasks", page)
    # From a host, but no in-app page (raw bytes): a window.
    m.open_from(APP + "/api/fs/raw?path=x", host)
    assert m.opened == [APP + "/tasks", APP + "/api/fs/raw?path=x"]
    assert host.scripts == [] and page.scripts == []


def test_a_native_door_opens_in_the_front_host_else_a_window():
    mw = _mw()
    m = _manager(mw)
    m.open_page(APP + "/tasks")
    assert m.opened == [APP + "/tasks"]
    host = _win(host=True)
    m._windows.append(host)
    m.open_page(APP + "/tasks")
    assert m.opened == [APP + "/tasks"] and len(host.scripts) == 1
    # Windows switched off: never a host.
    m.enabled = False
    assert m.host_window() is None


def test_a_launcher_pick_skips_the_host_and_opens_a_window():
    # D1571: the ⌥Space launcher passes as_tab=False — a window, never a tab
    # of the front host; the default (the Dock, Window → Tasks) keeps the tab.
    mw = _mw()
    host = _win(host=True)
    host.current_url = lambda: APP + "/"
    m = _manager(mw, host)
    m.show_page = mw.WindowManager.show_page.__get__(m)
    m.show_page("/tasks", as_tab=False)
    assert m.opened == [APP + "/tasks"] and host.scripts == []
    m.show_page("/tasks")
    assert m.opened == [APP + "/tasks"] and len(host.scripts) == 1


def test_a_launcher_bot_pick_skips_a_hosts_bots_tab(monkeypatch):
    mw = _mw()
    host = _win(host=True)
    host.current_url = lambda: APP + "/"
    m = _manager(mw, host)
    m.show_bot = mw.WindowManager.show_bot.__get__(m)
    monkeypatch.setattr(mw, "_host_has_bots_tab", lambda _url: True)
    m.show_bot("b1", as_tab=False)
    assert len(m.opened) == 1 and m.opened[0].startswith(APP + "/bots")
    assert host.scripts == []
    m.show_bot("b1")
    assert len(m.opened) == 1 and len(host.scripts) == 1


def test_an_unheard_tab_hands_back_a_window_and_drops_the_flag(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _win(host=True)
    m = _manager(mw, w)
    m.workspace_message(w, "open:/tasks?x=1")
    assert w.workspace_host is False
    assert m.opened == [APP + "/tasks?x=1"]
    m.workspace_message(w, "open:")
    assert m.opened[-1] == APP + "/"


def test_file_new_window_is_the_hosts_new_tab_menu(monkeypatch):
    mw = _mw()
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(activateIgnoringOtherApps_=lambda f: None))
    host = _win(host=True)
    m = _manager(mw, host)
    target = mw._MenuTarget.alloc().initWithManager_(m)
    target.newWindow_(None)
    assert m.opened == [] and host.scripts and host.scripts[0].endswith("})(null);")
    item = types.SimpleNamespace(title=None, action=lambda: "newWindow:")
    item.setTitle_ = lambda t: setattr(item, "title", t)
    assert target.validateMenuItem_(item) is True
    assert item.title == "New Tab"
    host.workspace_host = False
    target.validateMenuItem_(item)
    assert item.title == "New Window"
    target.newWindow_(None)
    assert m.opened == [APP + "/"]
