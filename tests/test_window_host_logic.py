"""The decision logic of the Linux native-window host, with no GTK.

`window_host.py` splits into pure logic (this file: dispatch, focus-or-open,
navigation mapping, frame persistence, GTK/display detection) and a thin
GTK/WebKitGTK adapter that only runs on a Linux desktop. The fake backend here
exposes exactly the methods the adapter implements; nothing GTK is imported.
"""
import json
import signal
import sys
from types import SimpleNamespace

import pytest

from fused_render.supervisor._linux import window_host as wh

PORT = 8123
BASE = f"http://127.0.0.1:{PORT}"


class FakeBackend:
    """Mirrors `window_host.Backend`: handles are opaque ints."""

    def __init__(self):
        self.urls = {}
        self.presented = []
        self.presented_tokens = []
        self.closed = []
        self.external = []
        self.created = 0
        self.quit_called = False
        self.frames_saved = []

    def run_on_main(self, fn):
        return fn()

    def post_to_main(self, fn):
        fn()

    def main_loop_stalled(self):
        return False

    def new_window(self, url, frame_name):
        self.created += 1
        handle = self.created
        self.urls[handle] = url
        return handle

    def load(self, handle, url):
        self.urls[handle] = url
        self.loaded = getattr(self, "loaded", []) + [(handle, url)]

    def present(self, handle, activation_token=None):
        self.presented.append(handle)
        self.presented_tokens.append(activation_token)

    def save_frame(self, handle):
        self.frames_saved.append(handle)

    def close(self, handle):
        self.closed.append(handle)
        self.urls.pop(handle, None)

    def current_url(self, handle):
        return self.urls.get(handle)

    def open_external(self, url):
        self.external.append(url)

    def quit(self):
        self.quit_called = True


@pytest.fixture
def host():
    backend = FakeBackend()
    return wh.Host(PORT, backend, enabled=True), backend


def test_ping(host):
    h, _ = host
    assert h.dispatch({"cmd": "ping"}) == {"ok": True}


def test_open_creates_a_window_for_an_app_url(host):
    h, b = host
    assert h.dispatch({"cmd": "open", "url": BASE + "/"}) == {"ok": True}
    assert b.created == 1 and b.presented == [1]


def test_open_same_file_focuses_instead_of_duplicating(host):
    h, b = host
    url = BASE + "/explorer/view/home/me/a.csv"
    h.dispatch({"cmd": "open", "url": url})
    h.dispatch({"cmd": "open", "url": url})
    assert b.created == 1 and b.presented == [1, 1]


def test_open_same_key_different_view_is_a_separate_window(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/apps/home/me/app"})
    h.dispatch({"cmd": "open", "url": BASE + "/explorer/view/home/me/app"})
    assert b.created == 2


def test_identity_is_read_live_from_the_window(host):
    # The shell is an SPA: a window opened on Home may have navigated to an app.
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    b.urls[1] = BASE + "/apps/home/me/app"
    h.dispatch({"cmd": "open", "url": BASE + "/apps/home/me/app"})
    assert b.created == 1


def test_home_is_focus_or_open(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    assert b.created == 1


def test_home_matches_the_spa_home_rewrite(host):
    # The shell runs history.replaceState(null, "", "/home") right after first paint.
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    b.urls[1] = BASE + "/home"
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    h.dispatch({"cmd": "open", "url": BASE + "/home"})
    assert b.created == 1
    assert b.presented == [1, 1, 1]


def test_blank_popups_neither_open_nor_focus_a_window(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    b.urls[1] = BASE + "/home"
    for blank in ("about:blank", "about:srcdoc", "", None):
        h.popup(blank, "new_window")
    assert b.created == 1
    assert b.presented == [1]
    assert b.external == []


def test_keyless_non_home_url_does_not_reuse_the_home_window(host):
    # /tasks and /preferences have no window key, same as Home, but they are
    # not Home: ctrl-click / target=_blank on one must show that page, not
    # just raise whatever Home window is already open.
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    b.urls[1] = BASE + "/home"
    h.dispatch({"cmd": "open", "url": BASE + "/tasks"})
    assert b.created == 2
    assert b.urls[2] == BASE + "/tasks"
    assert b.presented == [1, 2]


def test_closed_windows_are_forgotten(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    h.window_closed(1)
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    assert b.created == 2


def test_external_url_goes_to_the_browser_not_a_window(host):
    h, b = host
    r = h.dispatch({"cmd": "open", "url": "https://example.com/x"})
    assert r == {"ok": True}
    assert b.created == 0 and b.external == ["https://example.com/x"]


def test_other_scheme_is_refused(host):
    h, b = host
    r = h.dispatch({"cmd": "open", "url": "javascript:alert(1)"})
    assert r["ok"] is False and b.created == 0 and b.external == []


def test_open_requires_a_string_url(host):
    h, _ = host
    assert h.dispatch({"cmd": "open"})["ok"] is False
    assert h.dispatch({"cmd": "open", "url": 5})["ok"] is False


def test_disabled_host_declines_so_the_caller_falls_back():
    b = FakeBackend()
    h = wh.Host(PORT, b, enabled=False)
    r = h.dispatch({"cmd": "open", "url": BASE + "/"})
    assert r["ok"] is False and r["reason"] == "disabled" and b.created == 0


def test_set_enabled_off_closes_every_window_and_declines_after(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    h.dispatch({"cmd": "open", "url": BASE + "/apps/home/me/app"})
    assert h.dispatch({"cmd": "set_enabled", "on": False}) == {"ok": True}
    assert sorted(b.closed) == [1, 2]
    assert h.dispatch({"cmd": "open", "url": BASE + "/"})["ok"] is False
    h.dispatch({"cmd": "set_enabled", "on": True})
    assert h.dispatch({"cmd": "open", "url": BASE + "/"})["ok"] is True


def test_set_enabled_requires_a_bool(host):
    h, _ = host
    assert h.dispatch({"cmd": "set_enabled", "on": "yes"})["ok"] is False


def test_quit_asks_the_backend_to_quit(host):
    h, b = host
    assert h.dispatch({"cmd": "quit"}) == {"ok": True}
    assert b.quit_called


def test_quit_saves_every_open_window_before_quitting(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    h.dispatch({"cmd": "open", "url": BASE + "/apps/home/me/app"})
    h.dispatch({"cmd": "quit"})
    assert sorted(b.frames_saved) == [1, 2]
    assert b.quit_called


def test_open_forwards_an_activation_token_to_present(host):
    h, b = host
    h.dispatch({"cmd": "open", "url": BASE + "/", "activation_token": "tok-1"})
    assert b.presented_tokens == ["tok-1"]
    h.dispatch({"cmd": "open", "url": BASE + "/"})  # no token: absence is old behavior
    assert b.presented_tokens == ["tok-1", None]


def test_open_rejects_a_non_string_activation_token(host):
    h, _ = host
    r = h.dispatch({"cmd": "open", "url": BASE + "/", "activation_token": 5})
    assert r["ok"] is False


def test_unknown_command(host):
    h, _ = host
    assert h.dispatch({"cmd": "frobnicate"})["ok"] is False


def test_dispatch_runs_window_work_on_the_main_thread():
    calls = []

    class B(FakeBackend):
        def post_to_main(self, fn):
            calls.append("main")
            fn()

    h = wh.Host(PORT, B(), enabled=True)
    h.dispatch({"cmd": "open", "url": BASE + "/"})
    assert calls == ["main"]


def test_open_answers_ok_before_a_busy_main_thread_gets_to_it():
    """A slow GTK thread still opens the window when it gets there, so the
    reply must not wait for it: a refusal past a deadline sent the caller to a
    browser tab for a page that then opened as a window too."""
    queued = []

    class B(FakeBackend):
        def post_to_main(self, fn):
            queued.append(fn)

    b = B()
    h = wh.Host(PORT, b, enabled=True)
    assert h.dispatch({"cmd": "open", "url": BASE + "/"}) == {"ok": True}
    assert b.created == 0
    for fn in queued:
        fn()
    assert b.created == 1


def test_post_to_main_logs_a_failure_instead_of_raising():
    from types import SimpleNamespace

    queued, logged = [], []
    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = SimpleNamespace(GLib=SimpleNamespace(idle_add=queued.append))
    backend._log = logged.append

    def boom():
        raise RuntimeError("no view")

    backend.post_to_main(boom)
    assert [fn() for fn in queued] == [False]
    assert len(logged) == 1 and "no view" in logged[0]


def test_open_is_refused_when_the_gtk_loop_is_wedged():
    """A hung GTK thread never runs the queued open; the ping still answers
    from the IPC thread, so the refusal is what sends the caller to a tab."""
    queued = []

    class B(FakeBackend):
        def post_to_main(self, fn):
            queued.append(fn)

        def main_loop_stalled(self):
            return True

    h = wh.Host(PORT, B(), enabled=True)
    reply = h.dispatch({"cmd": "open", "url": BASE + "/"})
    assert reply == {"ok": False, "reason": wh.window_host_ipc.MAIN_LOOP_STALLED}
    assert queued == []


def _heartbeat_backend(now):
    from types import SimpleNamespace

    timers = []
    glib = SimpleNamespace(timeout_add=lambda ms, fn: timers.append((ms, fn)))
    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = SimpleNamespace(GLib=glib)
    backend._beat = None
    return backend, timers


def test_heartbeat_marks_the_loop_stalled_only_once_it_goes_quiet(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(wh.time, "monotonic", lambda: clock[0])
    backend, timers = _heartbeat_backend(clock)
    assert backend.main_loop_stalled() is False  # no loop running yet
    backend.start_heartbeat()
    assert len(timers) == 1
    ms, tick = timers[0]
    assert ms == wh._HEARTBEAT_MS
    clock[0] += wh._MAIN_STALL_S - 1
    assert backend.main_loop_stalled() is False
    clock[0] += 2
    assert backend.main_loop_stalled() is True
    assert tick() is True  # GLib.SOURCE_CONTINUE: keeps beating
    assert backend.main_loop_stalled() is False


def test_a_refused_queued_open_is_logged(monkeypatch):
    from types import SimpleNamespace

    queued, logged = [], []
    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = SimpleNamespace(GLib=SimpleNamespace(idle_add=queued.append))
    backend._log = logged.append
    host = wh.Host(PORT, backend, enabled=True)
    backend.main_loop_stalled = lambda: False
    assert host.dispatch({"cmd": "open", "url": BASE + "/"}) == {"ok": True}
    host.enabled = False  # set_enabled(False) ran first on the GTK thread
    assert [fn() for fn in queued] == [False]
    assert len(logged) == 1 and "disabled" in logged[0]


# ---- navigation mapping ---------------------------------------------------

@pytest.mark.parametrize("url,nav,button,ctrl,expected", [
    (BASE + "/x", "LINK_CLICKED", 1, False, "allow"),
    (BASE + "/x", "LINK_CLICKED", 2, False, "new_window"),   # middle click
    (BASE + "/x", "LINK_CLICKED", 1, True, "new_window"),    # ctrl-click
    ("https://example.com/", "LINK_CLICKED", 1, False, "open_external"),
    ("https://example.com/", "OTHER", 0, False, "allow"),     # sub-frame foreign host: left to the page
    ("about:blank", "OTHER", 0, False, "allow"),
    ("fused-render://relaunch", "OTHER", 0, False, "open_external"),  # location.assign Restart
    ("mailto:a@b.com", "OTHER", 0, False, "open_external"),
])
def test_map_navigation(url, nav, button, ctrl, expected):
    assert wh.map_navigation(url, PORT, nav, button=button, ctrl=ctrl) == expected


@pytest.mark.parametrize("nav,user_gesture,expected", [
    ("BACK_FORWARD", True, "allow"),       # Alt+Left inside an external iframe: left in place
    ("RELOAD", True, "allow"),             # F5/Ctrl+R on an external iframe: never yanked out
    ("FORM_RESUBMITTED", True, "allow"),
    ("OTHER", True, "allow"),
    ("LINK_CLICKED", False, "allow"),      # no user gesture: not confident enough to hand off
    ("FORM_SUBMITTED", False, "allow"),
    ("LINK_CLICKED", True, "open_external"),
    ("FORM_SUBMITTED", True, "open_external"),
])
def test_map_navigation_external_handoff_needs_a_confident_user_gesture(nav, user_gesture, expected):
    # WebKit2 4.1 gives decide-policy no is_main_frame for NAVIGATION_ACTION,
    # so only a user-gesture link click or form submission is treated as
    # confident enough to pull the whole window out to the browser.
    assert wh.map_navigation("https://example.com/x", PORT, nav, user_gesture=user_gesture) == expected


def test_new_window_request_for_app_url_opens_a_window_external_goes_out():
    assert wh.map_new_window(BASE + "/x", PORT) == "new_window"
    assert wh.map_new_window("https://example.com", PORT) == "open_external"
    assert wh.map_new_window("about:blank", PORT) == "ignore"
    assert wh.map_new_window("", PORT) == "ignore"
    assert wh.map_new_window(None, PORT) == "ignore"


@pytest.mark.parametrize("url,expected", [
    ("fused-render://relaunch", "open_external"),  # launch-service scheme
    ("mailto:a@b.com", "open_external"),
    ("javascript:alert(1)", "ignore"),              # WebKit scheme, no popup possible
    ("data:text/plain,hi", "ignore"),
])
def test_new_window_request_for_non_http_scheme(url, expected):
    assert wh.map_new_window(url, PORT) == expected


def test_response_mapping_downloads_what_cannot_be_shown():
    assert wh.map_response(can_show=False, content_disposition=None) == "download"
    assert wh.map_response(can_show=True, content_disposition="attachment; filename=a") == "download"
    assert wh.map_response(can_show=True, content_disposition=None) == "allow"


# ---- frame store -----------------------------------------------------------

def test_frame_store_round_trip(tmp_path):
    store = wh.FrameStore(tmp_path / "frames.json")
    assert store.get("a") is None
    store.put("a", 800, 600, 10, 20)
    again = wh.FrameStore(tmp_path / "frames.json")
    assert again.get("a") == {"w": 800, "h": 600, "x": 10, "y": 20}


def test_frame_store_survives_corrupt_file(tmp_path):
    p = tmp_path / "frames.json"
    p.write_text("{not json")
    store = wh.FrameStore(p)
    assert store.get("a") is None
    store.put("a", 400, 300, None, None)
    assert json.loads(p.read_text())["a"]["w"] == 400


def test_frame_store_rejects_nonsense_sizes(tmp_path):
    store = wh.FrameStore(tmp_path / "f.json")
    store.put("a", 0, 0, 0, 0)
    store.put("b", 99999, 10, 0, 0)
    assert store.get("a") is None and store.get("b") is None


def test_frame_store_unwritable_dir_is_not_fatal(tmp_path):
    store = wh.FrameStore(tmp_path / "missing" / "deep" / "f.json")
    store.put("a", 400, 300, 0, 0)  # creates the dirs
    assert store.get("a")["w"] == 400
    blocked = tmp_path / "file"
    blocked.write_text("x")
    wh.FrameStore(blocked / "f.json").put("a", 400, 300, 0, 0)  # must not raise


# ---- toolkit / display detection -------------------------------------------

def test_load_toolkit_reports_missing_pygobject(monkeypatch):
    monkeypatch.setitem(sys.modules, "gi", None)  # makes `import gi` raise ImportError
    with pytest.raises(wh.ToolkitUnavailable) as e:
        wh.load_toolkit()
    assert "PyGObject" in str(e.value)


def test_load_toolkit_reports_missing_typelib(monkeypatch):
    class Gi:
        @staticmethod
        def require_version(name, version):
            raise ValueError(f"Namespace {name} not available")

    monkeypatch.setitem(sys.modules, "gi", Gi)
    with pytest.raises(wh.ToolkitUnavailable) as e:
        wh.load_toolkit()
    assert "WebKit2" in str(e.value) or "typelib" in str(e.value)


def test_pick_unix_signal_add_prefers_glib_unix_when_it_loads():
    glib_unix = SimpleNamespace(signal_add=lambda *a: "glib_unix")
    glib = SimpleNamespace(unix_signal_add=lambda *a: "glib")
    assert wh.pick_unix_signal_add(glib, lambda: glib_unix) is glib_unix.signal_add


def test_pick_unix_signal_add_falls_back_to_glib_when_glib_unix_is_absent():
    def loader():
        raise ValueError("Namespace GLibUnix not available")

    glib = SimpleNamespace(unix_signal_add=lambda *a: "glib")
    assert wh.pick_unix_signal_add(glib, loader) is glib.unix_signal_add


def test_pick_unix_signal_add_falls_back_on_import_error_too():
    def loader():
        raise ImportError("no module named 'gi.repository.GLibUnix'")

    glib = SimpleNamespace(unix_signal_add=lambda *a: "glib")
    assert wh.pick_unix_signal_add(glib, loader) is glib.unix_signal_add


def test_pick_unix_signal_add_is_none_when_neither_exists():
    def loader():
        raise ValueError("Namespace GLibUnix not available")

    glib = SimpleNamespace()  # no unix_signal_add attribute either
    assert wh.pick_unix_signal_add(glib, loader) is None


def test_main_exits_with_the_toolkit_code_when_unavailable(monkeypatch, capsys, tmp_path):
    def boom():
        raise wh.ToolkitUnavailable("no display")

    monkeypatch.setattr(wh, "load_toolkit", boom)
    code = wh.main(["--port", "1", "--socket", str(tmp_path / "s"), "--state", str(tmp_path)])
    assert code == wh.EXIT_UNAVAILABLE
    assert "no display" in capsys.readouterr().err


def test_timed_out_main_thread_request_never_runs_later(monkeypatch):
    """A request the host gave up on must not open a window afterwards: the
    caller already fell back to a browser tab."""
    from types import SimpleNamespace

    queued = []
    tk = SimpleNamespace(GLib=SimpleNamespace(idle_add=lambda fn: queued.append(fn)))
    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = tk
    monkeypatch.setattr(wh, "_MAIN_DEADLINE_S", 0.05)
    ran, errors = [], []

    def ipc_thread():  # run_on_main only queues when not on the main thread
        try:
            backend.run_on_main(lambda: ran.append(1))
        except TimeoutError as error:
            errors.append(error)

    import threading
    t = threading.Thread(target=ipc_thread)
    t.start()
    t.join(5)
    assert len(errors) == 1
    for fn in queued:  # the busy loop finally gets to it
        fn()
    assert ran == []


def test_host_deadline_is_shorter_than_every_client_timeout():
    from fused_render import window_host_ipc as ipc
    from fused_render.supervisor._linux import windows

    assert wh._MAIN_DEADLINE_S < windows._OPEN_TIMEOUT_S
    assert wh._MAIN_DEADLINE_S < ipc.CALLER_TIMEOUT_S


def test_open_external_never_raises_and_runs_off_the_gtk_thread(monkeypatch):
    """`open_external` is called straight from a GTK signal handler
    (`decide-policy`) and from queued IPC `open`s: a slow or
    failing `xdg-open` must neither block that thread nor unwind an
    exception into it."""
    import threading
    import time

    logged = []
    seen_from_main_thread = []

    def fake_open_url(url):
        seen_from_main_thread.append(threading.current_thread() is threading.main_thread())
        raise OSError(f"xdg-open exited with status 1 for {url}")

    monkeypatch.setattr("fused_render.supervisor._linux.ui.open_url", fake_open_url)

    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend._log = logged.append

    backend.open_external("https://example.com/x")  # must return immediately

    deadline = time.monotonic() + 3
    while not logged and time.monotonic() < deadline:
        time.sleep(0.01)
    assert logged and "example.com/x" in logged[0]
    assert seen_from_main_thread == [False]


def test_xdg_open_runs_detached_so_host_teardown_cannot_kill_it(monkeypatch):
    """`windows.WindowHost.stop`/`_give_up` `killpg` the host's whole process
    group; an opener spawned without its own session would die with it,
    taking a still-running (non-daemonizing) browser down too."""
    from fused_render.supervisor._linux import ui

    captured = {}

    class FakeProcess:
        def wait(self, timeout=None):
            return 0

    def fake_popen(argv, **kwargs):
        captured.update(kwargs)
        return FakeProcess()

    monkeypatch.setattr(ui.subprocess, "Popen", fake_popen)
    ui.open_url("https://example.com")
    assert captured.get("start_new_session") is True


# ---- app identity / activation token / SIGTERM -----------------------------

def test_on_sigterm_quits_the_host():
    saved = []

    class FakeHost:
        def quit(self):
            saved.append(True)

    assert wh._on_sigterm(FakeHost()) is False  # GLib.SOURCE_REMOVE
    assert saved == [True]


def test_main_sets_app_identity_and_a_sigterm_handler_before_serving(monkeypatch, tmp_path):
    from types import SimpleNamespace

    calls = []

    class FakeGLib:
        PRIORITY_DEFAULT = 0

        @staticmethod
        def set_prgname(name):
            calls.append(("prgname", name))

        @staticmethod
        def set_application_name(name):
            calls.append(("app_name", name))

        @staticmethod
        def unix_signal_add(priority, sig, fn):
            calls.append(("signal", sig))
            return 1

    class FakeWindowClass:
        @staticmethod
        def set_default_icon_name(name):
            calls.append(("icon", name))

    class FakeGtk:
        Window = FakeWindowClass

        @staticmethod
        def main():
            calls.append(("main",))

    fake_tk = SimpleNamespace(Gtk=FakeGtk, GLib=FakeGLib,
                             Gdk=SimpleNamespace(), WebKit2=SimpleNamespace(),
                             unix_signal_add=FakeGLib.unix_signal_add)
    monkeypatch.setattr(wh, "load_toolkit", lambda: fake_tk)
    monkeypatch.setattr(wh, "GtkBackend",
                        lambda *a, **k: SimpleNamespace(run_on_main=lambda fn: fn(), quit=lambda: None,
                                                       start_heartbeat=lambda: None))

    code = wh.main(["--port", "1", "--socket", str(tmp_path / "s"), "--state", str(tmp_path)])
    assert code == 0
    assert ("prgname", "fused-render") in calls
    assert ("app_name", "Fused Render") in calls
    assert ("icon", "fused-render") in calls
    assert ("signal", signal.SIGTERM) in calls
    assert ("main",) in calls
    # identity is set before GtkBackend/Host (and so any window) exist
    assert calls.index(("prgname", "fused-render")) < calls.index(("main",))


def test_main_runs_without_a_sigterm_handler_when_neither_api_exists(monkeypatch, capsys, tmp_path):
    """Neither GLibUnix.signal_add nor GLib.unix_signal_add existing must not
    crash the host into browser-tab fallback: it just runs with no SIGTERM
    handler, logging why."""
    from types import SimpleNamespace

    calls = []

    class FakeGLib:
        PRIORITY_DEFAULT = 0

        @staticmethod
        def set_prgname(name):
            calls.append(("prgname", name))

        @staticmethod
        def set_application_name(name):
            calls.append(("app_name", name))

    class FakeWindowClass:
        @staticmethod
        def set_default_icon_name(name):
            calls.append(("icon", name))

    class FakeGtk:
        Window = FakeWindowClass

        @staticmethod
        def main():
            calls.append(("main",))

    fake_tk = SimpleNamespace(Gtk=FakeGtk, GLib=FakeGLib, Gdk=SimpleNamespace(),
                             WebKit2=SimpleNamespace(), unix_signal_add=None)
    monkeypatch.setattr(wh, "load_toolkit", lambda: fake_tk)
    monkeypatch.setattr(wh, "GtkBackend",
                        lambda *a, **k: SimpleNamespace(run_on_main=lambda fn: fn(), quit=lambda: None,
                                                       start_heartbeat=lambda: None))

    code = wh.main(["--port", "1", "--socket", str(tmp_path / "s"), "--state", str(tmp_path)])
    assert code == 0
    assert ("main",) in calls
    assert "unix_signal_add" in capsys.readouterr().err


def test_present_with_activation_token_sets_startup_id_then_present():
    from types import SimpleNamespace

    calls = []

    class FakeWindow:
        def show_all(self):
            calls.append("show_all")

        def set_startup_id(self, token):
            calls.append(("startup_id", token))

        def present(self):
            calls.append("present")

        def present_with_time(self, t):
            calls.append(("present_with_time", t))

    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = SimpleNamespace(Gdk=SimpleNamespace(CURRENT_TIME=0))
    win = wh._Win(FakeWindow(), None, "frame")
    backend.present(win, "tok-xyz")
    assert calls == ["show_all", ("startup_id", "tok-xyz"), "present"]


def test_present_without_a_token_uses_present_with_time():
    from types import SimpleNamespace

    calls = []

    class FakeWindow:
        def show_all(self):
            calls.append("show_all")

        def present_with_time(self, t):
            calls.append(("present_with_time", t))

    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend.tk = SimpleNamespace(Gdk=SimpleNamespace(CURRENT_TIME=0))
    win = wh._Win(FakeWindow(), None, "frame")
    backend.present(win, None)
    assert calls == ["show_all", ("present_with_time", 0)]


def _fake_gtk_backend(tmp_path, gpu_rendering):
    from types import SimpleNamespace

    class FakeSettings:
        def __init__(self):
            self.calls = []

        def set_user_agent_with_application_details(self, *a):
            self.calls.append("ua")

        def set_enable_developer_extras(self, v):
            self.calls.append("dev")

        def set_enable_media_stream(self, v):
            self.calls.append(("media_stream", v))

        def set_enable_webrtc(self, v):
            self.calls.append(("webrtc", v))

    class FakeContentManager:
        def __init__(self):
            self.scripts = []
            self.handlers = []

        def add_script(self, script):
            self.scripts.append(script)

        def register_script_message_handler(self, name):
            self.handlers.append(name)

        def connect(self, *a):
            pass

    class FakeView:
        def __init__(self):
            self.settings = FakeSettings()
            self.content = FakeContentManager()

        def get_settings(self):
            return self.settings

        def get_user_content_manager(self):
            return self.content

        def connect(self, *a):
            pass

        def load_uri(self, url):
            pass

    class FakeWebView:
        @staticmethod
        def new_with_context(ctx):
            return FakeView()

    class FakeWindow:
        def set_title(self, t):
            pass

        def set_default_size(self, *a):
            pass

        def move(self, *a):
            pass

        def add(self, view):
            pass

        def connect(self, *a):
            pass

        connect_after = connect

    class FakeOverlay:
        def connect(self, *_args):
            pass

        def add(self, child):
            pass

    backend = wh.GtkBackend.__new__(wh.GtkBackend)
    backend._browsers = []
    backend._browser_contexts = None
    backend._state_dir = tmp_path
    backend._host = lambda: SimpleNamespace(port=1)
    backend._log = lambda *a, **k: None
    backend.open_external = lambda url: None
    backend.tk = SimpleNamespace(
        Gtk=SimpleNamespace(Window=FakeWindow, Overlay=FakeOverlay),
        WebKit2=SimpleNamespace(
            WebView=FakeWebView,
            UserScript=lambda source, frames, when, *_: (source, frames, when),
            UserContentInjectedFrames=SimpleNamespace(TOP_FRAME="top"),
            UserScriptInjectionTime=SimpleNamespace(START="start"),
        ),
    )
    backend._frames = wh.FrameStore(tmp_path / "frames.json")
    backend._version = "0.0.0"
    backend._context = None
    backend._gpu_rendering = gpu_rendering
    return backend


def test_new_window_registers_the_browser_tabs_handler_in_the_top_frame_only(tmp_path):
    win = _fake_gtk_backend(tmp_path, gpu_rendering=False).new_window("http://x/", "frame")
    assert win.view.content.handlers == ["fusedBrowser"]
    assert any("fusedBrowser" in x[0] and x[1] == "top" for x in win.view.content.scripts)


def test_new_window_enables_media_stream_and_webrtc_when_available(tmp_path):
    win = _fake_gtk_backend(tmp_path, gpu_rendering=False).new_window("http://x/", "frame")
    assert ("media_stream", True) in win.view.settings.calls
    assert ("webrtc", True) in win.view.settings.calls


@pytest.mark.parametrize("gpu_rendering", [True, False])
def test_new_window_marks_the_page_only_under_gpu_rendering(tmp_path, gpu_rendering):
    win = _fake_gtk_backend(tmp_path, gpu_rendering).new_window("http://x/", "frame")
    marks = [x for x in win.view.content.scripts if x[0] == wh._GPU_RENDERING_MARK]
    assert marks == ([(wh._GPU_RENDERING_MARK, "top", "start")] if gpu_rendering else [])


class _Tabs:
    def __init__(self, opens=True):
        self.messages, self.opened, self._opens = [], [], opens

    def message(self, body):
        self.messages.append(body)

    def open_tab(self, url, source=None):
        self.opened.append(url)
        return self._opens


def _gtk_backend():
    backend = object.__new__(wh.GtkBackend)
    backend._host = lambda: SimpleNamespace(port=PORT)
    return backend


def _shell_win(uri, tabs):
    return SimpleNamespace(view=SimpleNamespace(get_uri=lambda: uri), tabs=tabs)


def test_host_message_is_taken_only_from_the_apps_own_document():
    backend, tabs = _gtk_backend(), _Tabs()
    msg = SimpleNamespace(to_string=lambda: "nonce{}")
    backend._on_host_message(_shell_win(BASE + "/", tabs), "nonce", msg)
    assert tabs.messages == ["{}"]
    backend._on_host_message(_shell_win("https://evil.example/", tabs), "nonce", msg)
    backend._on_host_message(_shell_win(None, tabs), "nonce", msg)
    assert tabs.messages == ["{}"]


def test_external_links_open_a_browser_tab_when_tabs_are_on():
    tabs = _Tabs()
    win = _shell_win(BASE + "/", tabs)
    assert wh.GtkBackend._open_in_tab(win, "https://example.com/", "open_external")
    assert tabs.opened == ["https://example.com/"]
    assert not wh.GtkBackend._open_in_tab(win, "https://example.com/", "new_window")
    assert not wh.GtkBackend._open_in_tab(_shell_win(BASE, _Tabs(opens=False)),
                                          "mailto:a@b.c", "open_external")
    assert not wh.GtkBackend._open_in_tab(_shell_win(BASE, None), "https://e.com/", "open_external")


# ---- Ctrl+W: a tab, never a strip of them (SPEC §56 WS-6, D1820) ----------------

_GDK = SimpleNamespace(KEY_w=119, KEY_W=87, KEY_r=114, KEY_F5=1, KEY_Left=2, KEY_Right=3,
                       ModifierType=SimpleNamespace(SHIFT_MASK=1, CONTROL_MASK=4, MOD1_MASK=8))
STRIP = "http://127.0.0.1:1777/home?_tabs=%2Fhome,."
HOME = "http://127.0.0.1:1777/home"


def _ctrl_w(time, keyval=119, code=25, state=4):
    return SimpleNamespace(keyval=keyval, state=state, time=time, hardware_keycode=code)


def _ctrl_w_win(url):
    shell = object.__new__(wh.GtkBackend)
    shell.tk = SimpleNamespace(Gdk=_GDK)
    log = []
    win = wh._Win(SimpleNamespace(close=lambda: log.append("window closed")),
                  SimpleNamespace(get_uri=lambda: win.url), "f")
    win.url = url
    win.browser = SimpleNamespace(emit=lambda js: log.append("asked" if "fused:ws-native-close" in js else js))
    return shell, win, log


def _unused_press(shell, win, event):
    """A press the page did not use: WebKitGTK hands the same event back."""
    if not shell._on_key(win, event) and not shell._on_key(win, event):
        shell._on_key_after(win, event)


@pytest.mark.parametrize("keyval", [119, 87, 0x6C3])  # w, Caps Lock, Cyrillic
def test_ctrl_w_an_app_page_did_not_use_closes_one_tab_however_long_held(keyval):
    shell, win, log = _ctrl_w_win(STRIP)
    for time in (10, 500, 530):
        _unused_press(shell, win, _ctrl_w(time, keyval))
    assert log == ["asked"]
    # Still held once the last tab went: not the window's press…
    win.url = HOME
    _unused_press(shell, win, _ctrl_w(560, keyval))
    assert log == ["asked"]
    # …the next one is.
    shell._on_key_up(win, _ctrl_w(570, keyval))
    _unused_press(shell, win, _ctrl_w(900, keyval))
    assert log == ["asked", "window closed"]


def test_a_quick_ctrl_w_the_page_hands_back_late_leaves_the_next_one_alone():
    shell, win, log = _ctrl_w_win(STRIP)
    shell._on_key(win, _ctrl_w(10))
    shell._on_key_up(win, _ctrl_w(60))
    # Handed back only now, after the key went up.
    shell._on_key(win, _ctrl_w(10))
    shell._on_key_after(win, _ctrl_w(10))
    assert log == ["asked"]
    _unused_press(shell, win, _ctrl_w(400))
    assert log == ["asked", "asked"]


def test_a_repeat_the_page_hands_back_late_is_still_a_repeat():
    shell, win, log = _ctrl_w_win(STRIP)
    shell._on_key(win, _ctrl_w(10))
    shell._on_key(win, _ctrl_w(500))
    shell._on_key_up(win, _ctrl_w(520))
    for time in (10, 500):  # both handed back only after the key went up
        shell._on_key(win, _ctrl_w(time))
        shell._on_key_after(win, _ctrl_w(time))
    assert log == ["asked"]
    _unused_press(shell, win, _ctrl_w(900))
    assert log == ["asked", "asked"]


def test_ctrl_w_goes_to_the_page_of_a_strip_first():
    shell, win, log = _ctrl_w_win(STRIP)
    assert shell._on_key(win, _ctrl_w(10)) is False and log == []


def test_ctrl_shift_w_is_not_ctrl_w():
    shell, win, log = _ctrl_w_win(HOME)
    _unused_press(shell, win, _ctrl_w(10, 87, state=5))
    assert log == []


def test_ctrl_w_closes_a_window_with_no_strip():
    shell, win, log = _ctrl_w_win("http://127.0.0.1:1777/explorer/embed/home/me/a.html")
    assert shell._on_key(win, _ctrl_w(10)) is True and log == ["window closed"]


def test_ctrl_w_with_browser_tabs_on():
    shell, win, log = _ctrl_w_win(STRIP)
    shell.tk.Gdk.keyval_name = lambda _v: "w"
    repeats = []
    win.tabs = SimpleNamespace(enabled=True, active=lambda: None,
                               takes_key=lambda _c, repeat=False: repeats.append(repeat) or False)
    wh.browser_gtk.combo_of_event, real = (lambda *_a: "ctrl+w"), wh.browser_gtk.combo_of_event
    try:
        _unused_press(shell, win, _ctrl_w(10))
        shell._on_key(win, _ctrl_w(500))
        shell._on_key_up(win)
        win.url = HOME
        _unused_press(shell, win, _ctrl_w(900))
    finally:
        wh.browser_gtk.combo_of_event = real
    assert repeats == [False, False, True, False, False]
    assert log == ["asked", "window closed"]
