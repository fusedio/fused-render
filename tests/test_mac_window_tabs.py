"""Tabs mode in the macOS windows (mac_window.py, SPEC §56 WS-52, D1557): which
window is a workspace host, how a new-window open of an in-app page becomes a
tab of it, and File → New Window staying a window (D1580). The decisions are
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
    w.set_workspace_host = lambda on: setattr(w, "workspace_host", on)
    return w


def _manager(mw, *windows):
    m = types.SimpleNamespace(port=PORT, enabled=True, home_url=APP + "/", opened=[],
                              _windows=list(windows), _closing_all=False)
    m.open = m.opened.append
    m.key = lambda: None
    m.front = lambda: None
    for name in ("_pick", "host_window", "send_to_host", "open_from", "open_page",
                 "workspace_message", "open_page_when_ready", "_flush_queued_tabs",
                 "open_reopened_window"):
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


def test_file_new_window_opens_a_window_even_with_a_host(monkeypatch):
    mw = _mw()
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(activateIgnoringOtherApps_=lambda f: None))
    host = _win(host=True)
    m = _manager(mw, host)
    target = mw._MenuTarget.alloc().initWithManager_(m)
    target.newWindow_(None)
    assert m.opened == [APP + "/"] and not host.scripts


# ---- save as you go + recently closed (SPEC §56 WS-57, WS-60, WS-61, D1593) ----


def _reopen_manager(mw, *windows):
    m = _manager(mw, *windows)
    for name in ("reopen_closed_tab", "reopen_closed_window", "reopen_closed_as_window",
                 "can_reopen", "session_changed", "host_snapshot_urls", "host_snapshot",
                 "_host_url", "_forget"):
        setattr(m, name, getattr(mw.WindowManager, name).__get__(m))
    m._closing_all = False
    m.saves = []
    m.on_session_change = lambda closed=False, closed_url=None, closed_frame=None: m.saves.append(
        (closed, closed_url))
    return m


def test_a_host_reopening_a_closed_window_opens_a_new_one(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _win(host=True)
    m = _reopen_manager(mw, w)
    m.workspace_message(w, "window:/home?_tabs=%2Fhome,%2Ftasks")
    assert m.opened == [APP + "/home?_tabs=%2Fhome,%2Ftasks"]
    assert w.workspace_host is True  # the asking window stays a host


def test_a_host_reopened_window_that_fails_to_open_goes_back_on_the_list(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from PyObjCTools import AppHelper

    from fused_render.shell import recently_closed as rc

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _win(host=True)
    m = _reopen_manager(mw, w)

    def _fail(url, html=None):
        raise RuntimeError("no window")

    m.open = _fail
    m.workspace_message(w, "window:/home?_tabs=%2Fhome,%2Ftasks")
    assert [e["path"] for e in rc.entries()] == ["/home?_tabs=%2Fhome,%2Ftasks"]


def test_reopen_goes_to_the_front_host_else_opens_the_newest_as_a_window(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    host = _win(host=True)
    m = _reopen_manager(mw, host)
    rc.push({"kind": "tab", "url": "/apps/x", "index": 2, "pinned": False})
    m.reopen_closed_tab()
    # The host takes it (and pops the entry itself, through the API).
    assert len(host.scripts) == 1 and "fused:ws-native-reopen" in host.scripts[0]
    assert m.opened == [] and rc.has()
    # No host window: the newest entry opens as a window.
    m2 = _reopen_manager(mw)
    m2.reopen_closed_tab()
    assert m2.opened == [APP + "/apps/x"] and not rc.has()
    m2.reopen_closed_tab()  # nothing left: nothing opens
    assert m2.opened == [APP + "/apps/x"]


def test_reopen_closed_window_skips_tab_entries(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    m = _reopen_manager(mw)
    rc.push_window("/home?_tabs=%2Fhome,.")
    rc.push({"kind": "tab", "url": "/apps/x", "index": 2, "pinned": False})
    assert m.can_reopen("reopenClosedWindow:") and m.can_reopen("reopenClosedTab:")
    m.reopen_closed_window()
    assert m.opened == [APP + "/home?_tabs=%2Fhome,."]
    assert not m.can_reopen("reopenClosedWindow:") and m.can_reopen("reopenClosedTab:")
    assert m.can_reopen("newWindow:")  # every other item stays enabled


def _closing_win(url, host=True):
    w = _win(host=host)
    w._popup = False
    w.role_known = True
    w.current_url = lambda: url
    w.torn = 0
    w.teardown = lambda: setattr(w, "torn", w.torn + 1)
    return w


def test_a_user_closed_host_goes_on_the_list_and_saves_the_session(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    w = _closing_win(APP + "/home?_tabs=%2Fhome,%2Ftasks")
    m = _reopen_manager(mw, w)
    m._forget(w)
    assert w.torn == 1 and m._windows == []
    assert rc.entries()[0]["path"] == "/home?_tabs=%2Fhome,%2Ftasks"
    assert m.saves == [(True, APP + "/home?_tabs=%2Fhome,%2Ftasks")]
    # An app's run window (no host): saved, never listed.
    page = _closing_win(APP + "/explorer/embed/Users/me/a.html", host=False)
    m = _reopen_manager(mw, page)
    m._forget(page)
    assert len(rc.entries()) == 1 and m.saves == [(True, None)]


def test_a_user_closed_booting_window_that_could_be_a_host_counts_as_one(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    booting = _closing_win(APP + "/tasks", host=False)
    booting.role_known = False
    m = _reopen_manager(mw, booting)
    m._forget(booting)
    assert rc.entries()[0]["path"] == "/tasks"
    assert m.saves == [(True, APP + "/tasks")]


def test_a_reopen_whose_window_fails_to_open_keeps_its_entry(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    m = _reopen_manager(mw)

    def _fail(url, html=None):
        raise RuntimeError("no window")

    m.open = _fail
    rc.push({"kind": "tab", "url": "/apps/x", "index": 2, "pinned": True})
    assert m.reopen_closed_as_window() is None
    kept = rc.entries()
    assert len(kept) == 1 and kept[0]["url"] == "/apps/x" and kept[0]["pinned"] is True


def test_the_apps_own_teardown_lists_and_saves_nothing(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from fused_render.shell import recently_closed as rc

    w = _closing_win(APP + "/tasks")
    m = _reopen_manager(mw, w)
    m._closing_all = True  # quit, relaunch, the windows preference off
    m._forget(w)
    assert rc.entries() == [] and m.saves == []


def test_a_booting_window_counts_toward_the_session():
    mw = _mw()
    host = _closing_win(APP + "/home?_tabs=%2Fhome,.")
    booting = _closing_win(APP + "/tasks", host=False)
    booting.role_known = False
    app_window = _closing_win(APP + "/explorer/embed/Users/me/a.html", host=False)
    app_window.role_known = False
    page = _closing_win(APP + "/apps", host=False)  # said "page": not a strip
    m = _reopen_manager(mw, host, booting, app_window, page)
    assert m.host_snapshot_urls() == [APP + "/home?_tabs=%2Fhome,.", APP + "/tasks"]
    # Booting with no URL yet: the address it was opened at stands in.
    fresh = _closing_win(None, host=False)
    fresh.role_known = False
    fresh.opened_url = APP + "/home?_tabs=%2Fhome,%2Fa"
    m = _reopen_manager(mw, host, fresh)
    assert m.host_snapshot_urls() == [APP + "/home?_tabs=%2Fhome,.", APP + "/home?_tabs=%2Fhome,%2Fa"]


def test_file_menu_has_the_reopen_items_and_cmd_shift_t(monkeypatch):
    mw = _mw()
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(
        setWindowsMenu_=lambda m: None, setHelpMenu_=lambda m: None))
    m = _reopen_manager(mw)
    target = mw._MenuTarget.alloc().initWithManager_(m)
    main = mw._build_main_menu(target)
    file_menu = next(i.submenu() for i in main.itemArray() if i.submenu() and i.submenu().title() == "File")
    items = {i.title(): i for i in file_menu.itemArray() if not i.isSeparatorItem()}
    tab, win = items["Reopen Closed Tab"], items["Reopen Closed Window"]
    assert tab.action() == "reopenClosedTab:" and win.action() == "reopenClosedWindow:"
    # ⌘⇧T, Chrome's key; Window → Tasks moved to ⌥⇧T (D1720).
    assert tab.keyEquivalent() == "T"
    assert tab.keyEquivalentModifierMask() == (1 << 20) | mw._SHIFT  # NSEventModifierFlagCommand
    assert win.keyEquivalent() == ""
    tasks = next(i for w in main.itemArray() if w.submenu() for i in w.submenu().itemArray()
                 if i.title() == "Tasks")
    assert tasks.keyEquivalent() == "T"
    assert tasks.keyEquivalentModifierMask() == mw._ALT | mw._SHIFT


def test_view_menu_zooms_the_web_page_with_the_keyboard(monkeypatch):
    """SPEC §58 BT-12: Zoom In (⌘+, and ⌘= hidden) / Zoom Out (⌘−) act on the
    key window's browser tab that has the keyboard; greyed without one."""
    mw = _mw()
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(
        setWindowsMenu_=lambda m: None, setHelpMenu_=lambda m: None))
    m = _reopen_manager(mw)
    target = mw._MenuTarget.alloc().initWithManager_(m)
    main = mw._build_main_menu(target)
    view = next(i.submenu() for i in main.itemArray() if i.submenu() and i.submenu().title() == "View")
    zoom = [(i.title(), i.action(), i.keyEquivalent(), bool(i.isHidden()))
            for i in view.itemArray() if i.title().startswith("Zoom")]
    assert zoom == [("Zoom In", "zoomIn:", "+", False), ("Zoom In", "zoomIn:", "=", True),
                    ("Zoom Out", "zoomOut:", "-", False)]
    steps = []

    class Win:
        can = False

        def zoom_page(self, step, dry=False):
            if not dry:
                steps.append(step)
            return self.can

    win = Win()
    m.key = lambda: None
    item_in = next(i for i in view.itemArray() if i.action() == "zoomIn:")
    assert target.validateMenuItem_(item_in) is False          # no window
    m.key = lambda: win
    assert target.validateMenuItem_(item_in) is False          # no web page has the keyboard
    win.can = True
    assert target.validateMenuItem_(item_in) is True and steps == []
    target.zoomIn_(None)
    target.zoomOut_(None)
    assert steps == [1, -1]


def test_the_reopen_items_grey_with_nothing_to_reopen(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    mw = _mw()
    from AppKit import NSMenuItem

    from fused_render.shell import recently_closed as rc

    m = _reopen_manager(mw)
    target = mw._MenuTarget.alloc().initWithManager_(m)

    def item(action):
        return NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("x", action, "")

    assert target.validateMenuItem_(item(b"reopenClosedTab:")) is False
    assert target.validateMenuItem_(item(b"reopenClosedWindow:")) is False
    assert target.validateMenuItem_(item(b"newWindow:")) is True
    rc.push({"kind": "tab", "url": "/a", "index": 1, "pinned": False})
    assert target.validateMenuItem_(item(b"reopenClosedTab:")) is True
    assert target.validateMenuItem_(item(b"reopenClosedWindow:")) is False


# ---- a launch's queued doors go into the restored window (SPEC §56 WS-57) ----


def _booting_win(url):
    w = _win(host=False)
    w._popup = False
    w.role_known = False
    w.opened_url = url
    w.queued_tabs = []
    w.current_url = lambda: None  # still loading

    def said(on):
        w.workspace_host = on
        w.role_known = True

    w.set_workspace_host = said
    return w


def test_a_launch_door_waits_for_the_restored_window_then_is_its_tab(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    later = []
    monkeypatch.setattr(AppHelper, "callLater", lambda s, fn: later.append(fn))
    restored = _booting_win(APP + "/explorer/view/Users/me/a.md?_tabs=%2Fhome,.")
    m = _manager(mw, restored)
    m.open_page_when_ready(APP + "/explorer/view/Users/me/b.md")
    assert m.opened == [] and restored.queued_tabs == [APP + "/explorer/view/Users/me/b.md"]
    m.workspace_message(restored, "host")  # its page booted as a host: a tab of it
    assert m.opened == [] and len(restored.scripts) == 1
    assert '"/explorer/view/Users/me/b.md"' in restored.scripts[0]
    later[0]()  # the fallback finds nothing left to open
    assert m.opened == []


def test_a_launch_door_opens_a_window_when_the_restored_one_is_no_host(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    later = []
    monkeypatch.setattr(AppHelper, "callLater", lambda s, fn: later.append(fn))
    restored = _booting_win(APP + "/tasks")
    m = _manager(mw, restored)
    m.open_page_when_ready(APP + "/explorer/view/Users/me/b.md")
    m.workspace_message(restored, "page")
    assert m.opened == [APP + "/explorer/view/Users/me/b.md"] and restored.scripts == []
    # Never says anything: the fallback opens it as a window.
    quiet = _booting_win(APP + "/tasks")
    m2 = _manager(mw, quiet)
    m2.open_page_when_ready(APP + "/apps")
    later[-1]()
    assert m2.opened == [APP + "/apps"] and quiet.queued_tabs == []


def test_a_launch_door_with_a_host_up_or_no_window_at_all():
    mw = _mw()
    host = _win(host=True)
    m = _manager(mw, host)
    m.open_page_when_ready(APP + "/tasks")
    assert len(host.scripts) == 1 and m.opened == []
    m2 = _manager(mw)  # nothing restored, nothing open: a window as before
    m2.open_page_when_ready(APP + "/tasks")
    assert m2.opened == [APP + "/tasks"]


def test_a_move_notes_the_normal_frame_that_full_screen_then_keeps():
    mw = _mw()
    rect = types.SimpleNamespace(origin=types.SimpleNamespace(x=10, y=20),
                                 size=types.SimpleNamespace(width=800, height=600))
    ns = types.SimpleNamespace(mask=0, frame=lambda: rect)
    ns.styleMask = lambda: ns.mask
    w = types.SimpleNamespace(ns=ns)
    m = types.SimpleNamespace(saves=0)
    m.session_changed = lambda: setattr(m, "saves", m.saves + 1)
    mw.frame_moved(m, w)  # moved, then full screen before any save
    assert m.saves == 1
    ns.mask = mw._FULL_SCREEN_MASK
    rect.size.width, rect.size.height = 1920, 1080
    assert mw._frame_of(w) == [10, 20, 800, 600]


def test_an_explorer_window_on_an_app_entry_page_counts_the_app_running(tmp_path):
    # D1595: File → Open on an app folder lands on its entry page's explorer
    # view; the launcher's running dot keys on the FOLDER.
    mw = _mw()
    app = tmp_path / "app"
    app.mkdir()
    (app / "index.html").write_text('<!doctype html><html><head><meta name="fused-app"></head></html>')
    (app / "notes.html").write_text("<p>plain</p>")
    m = _manager(mw)
    m.open_keys = mw.WindowManager.open_keys.__get__(m)
    entry = types.SimpleNamespace(key=str(app / "index.html"), view="view")
    other = types.SimpleNamespace(key=str(app / "notes.html"), view="view")
    m._windows = [entry]
    assert m.open_keys() == {str(app / "index.html"), str(app)}
    m._windows = [other]
    assert m.open_keys() == {str(app / "notes.html")}


def test_edit_in_an_app_window_opens_a_host_tab_and_closes_the_app_window():
    mw = _mw()
    host = _win(host=True)
    app = _win()
    app.closed = 0
    app.close = lambda: setattr(app, "closed", app.closed + 1)
    app.edit_path = lambda: "/explorer/view/Users/me/Fused/app/x/index.html"
    m = _manager(mw, host, app)
    m.edit = mw.WindowManager.edit.__get__(m)
    m.leave_to = m.load_here = lambda win, url: pytest.fail("no fallback with a host open")
    assert m.edit(app) is host
    assert len(host.scripts) == 1 and "/explorer/view/Users/me/Fused/app/x/index.html" in host.scripts[0]
    assert host.shown == 1 and app.closed == 1


def test_edit_with_no_host_window_switches_the_app_window_itself():
    mw = _mw()
    app = _win()
    app.close = lambda: pytest.fail("the only window never closes")
    app.edit_path = lambda: "/explorer/view/Users/me/Fused/app/x/index.html"
    m = _manager(mw, app)
    m.edit = mw.WindowManager.edit.__get__(m)
    left = []
    m.load_here = lambda win, url: left.append((win, url)) or win
    assert m.edit(app) is app
    assert left == [(app, APP + "/explorer/view/Users/me/Fused/app/x/index.html")]


def test_edit_whose_host_handoff_fails_loads_here_and_keeps_the_window():
    mw = _mw()
    host = _win(host=True)

    def boom(js, done):
        raise RuntimeError("gone")

    host.webview = types.SimpleNamespace(evaluateJavaScript_completionHandler_=boom)
    app = _win()
    app.close = lambda: pytest.fail("a failed handoff never closes the app window")
    app.edit_path = lambda: "/explorer/view/Users/me/Fused/app/x/index.html"
    m = _manager(mw, host, app)
    m.edit = mw.WindowManager.edit.__get__(m)
    m.leave_to = lambda win, url: pytest.fail("no second try at the host")
    left = []
    m.load_here = lambda win, url: left.append(win) or win
    assert m.edit(app) is app and left == [app]


# ---- File → Close Tab, ⌘W (SPEC §56 WS-6, D1820) ------------------------------


def _close_manager(mw, key, *windows):
    m = _manager(mw, *windows)
    m.key = lambda: key
    for name in ("close_shown_tab", "_perform_close", "_host_url"):
        setattr(m, name, getattr(mw.WindowManager, name).__get__(m))
    return m


def _keyed_win(url, host=False, role_known=True, popup=False):
    w = _win(host=host)
    w.closed = 0
    w.ns = types.SimpleNamespace(performClose_=lambda _s: setattr(w, "closed", w.closed + 1))
    w.role_known, w._popup, w.current_url = role_known, popup, lambda: url
    return w


def test_close_tab_asks_the_host_and_never_closes_its_window_itself(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _keyed_win(APP + "/home?_tabs=%2Fhome,.", host=True)
    m = _close_manager(mw, w, w)
    m.close_shown_tab()
    assert len(w.scripts) == 1 and "fused:ws-native-close" in w.scripts[0]
    assert w.closed == 0
    # Home alone: its page hands the press back, and the window closes.
    w.current_url = lambda: APP + "/home"
    m.workspace_message(w, "close")
    assert w.closed == 1


def test_close_tab_never_closes_a_strip_still_booting(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _keyed_win(None, role_known=False)  # no address yet: the one it was opened on
    w.opened_url = APP + "/tasks?_tabs=%2Fhome,."
    m = _close_manager(mw, w, w)
    m.close_shown_tab()
    assert len(w.scripts) == 1
    m.workspace_message(w, "close")  # the blank document's answer
    assert w.closed == 0


def test_close_tab_never_closes_a_host_whose_address_is_unreadable_or_a_popup():
    mw = _mw()
    for w in (_keyed_win(None, host=True),
              _keyed_win(APP + "/home?_tabs=%2Fhome,.", host=True, popup=True)):
        _close_manager(mw, w, w).close_shown_tab()
        assert len(w.scripts) == 1 and w.closed == 0


def test_a_popup_that_got_a_tab_meanwhile_is_not_closed(monkeypatch):
    mw = _mw()
    from PyObjCTools import AppHelper

    monkeypatch.setattr(AppHelper, "callAfter", lambda fn, *a: fn(*a))
    w = _keyed_win(APP + "/home?_tabs=%2Fhome,.", host=True, popup=True)
    m = _close_manager(mw, w, w)
    m.workspace_message(w, "close")
    assert w.closed == 0
    w.current_url = lambda: APP + "/home"
    m.workspace_message(w, "close")
    assert w.closed == 1


def test_close_tab_closes_a_window_with_no_strip():
    mw = _mw()
    for w in (_keyed_win(APP + "/explorer/embed/Users/me/a.html"),  # an app's own window
              _keyed_win(APP + "/explorer/embed/Users/me/a.html", role_known=False),
              _keyed_win(APP + "/tasks", popup=True)):
        _close_manager(mw, w, w).close_shown_tab()
        assert w.scripts == [] and w.closed == 1


def test_close_tab_with_a_panel_in_front_is_the_standard_close(monkeypatch):
    mw = _mw()
    sent = []
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(
        sendAction_to_from_=lambda *a: sent.append(a)))
    host = _keyed_win(APP + "/home?_tabs=%2Fhome,.", host=True)
    _close_manager(mw, None, host).close_shown_tab("item")
    assert sent == [(b"performClose:", None, "item")]
    assert host.scripts == [] and host.closed == 0


def test_file_menu_close_tab_is_cmd_w_and_a_held_key_is_one_press(monkeypatch):
    mw = _mw()
    event = types.SimpleNamespace(type=lambda: mw.NSEventTypeKeyDown, isARepeat=lambda: event.held, held=False)
    monkeypatch.setattr(mw, "NSApp", types.SimpleNamespace(
        setWindowsMenu_=lambda m: None, setHelpMenu_=lambda m: None, currentEvent=lambda: event))
    asked = []
    target = mw._MenuTarget.alloc().initWithManager_(
        types.SimpleNamespace(close_shown_tab=asked.append))
    main = mw._build_main_menu(target)
    keys = [(i.title(), i.action(), i.keyEquivalent(), i.keyEquivalentModifierMask())
            for w in main.itemArray() for i in w.submenu().itemArray() if i.keyEquivalent().lower() == "w"]
    cmd = mw.NSEventModifierFlagCommand
    assert keys == [("Close Tab", "closeTab:", "w", cmd),
                    ("Close Window", "performClose:", "W", cmd | mw._SHIFT)]
    target.closeTab_("item")
    event.held = True
    target.closeTab_("item")
    assert asked == ["item"]
