"""Browser tabs in the macOS windows (mac_window.py, SPEC §58): which window
gets web views, and the window's own chrome — Reload, Back, Forward, Print,
Copy URL, Open in Browser — acting on the web page of the browser tab on
screen. The views themselves are browser_views.py's (test_browser_views.py)."""
import sys
import types

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="AppKit only")


def _mw():
    pytest.importorskip("AppKit")
    pytest.importorskip("WebKit")
    from fused_render import mac_window

    return mac_window


def _web(url="https://github.com/x", back=False, forward=False):
    w = types.SimpleNamespace(calls=[])
    w.URL = lambda: types.SimpleNamespace(absoluteString=lambda: url)
    w.canGoBack, w.canGoForward = (lambda: back), (lambda: forward)
    for name in ("reload", "goBack", "goForward", "printPage"):
        setattr(w, name, (lambda n: lambda: w.calls.append(n))(name))
    return w


def _window(mw, web=None, back=False, forward=False):
    own = _web("http://127.0.0.1:1777/browser?url=x", back, forward)
    w = types.SimpleNamespace(webview=own, browser=None)
    if web is not None:
        w.browser = types.SimpleNamespace(active=lambda: web)
    w.current_url = lambda: "http://127.0.0.1:1777/browser?url=x"
    w.shown_web_view = mw._Window.shown_web_view.__get__(w)
    w.page_url = mw._Window.page_url.__get__(w)
    return w


def _target(mw, window):
    manager = types.SimpleNamespace(key=lambda: window, home_url="http://127.0.0.1:1777/")
    return mw._MenuTarget.alloc().initWithManager_(manager)


def test_only_a_chromium_window_that_is_no_popup_gets_web_views(monkeypatch):
    mw = _mw()
    built = []

    class Views:
        def __init__(self, manager, window):
            built.append(window)
            self.got = []

        def message(self, body):
            self.got.append(body)

    views_module = types.ModuleType("fused_render.browser_views")
    views_module.BrowserViews = Views
    monkeypatch.setitem(sys.modules, "fused_render.browser_views", views_module)
    manager = types.SimpleNamespace()
    post = mw.WindowManager.browser_message.__get__(manager)

    def win(**over):
        return types.SimpleNamespace(**dict(dict(engine="chromium", _popup=False, webview=object(),
                                                  browser=None, workspace_host=True), **over))

    hello = '{"op":"hello","v":1,"keys":["meta+t"]}'
    for w in (win(engine="webkit"), win(_popup=True), win(webview=None),
              win(workspace_host=False)):       # …nor a window whose page is no host
        post(w, hello)
        assert w.browser is None
    # Nothing is built for anything but a hello: a window with the feature off
    # says `bye` at every boot and carries nothing of it.
    quiet = win()
    for body in ('{"op":"bye"}', '{"op":"sync","views":[]}', "not json", None, 7):
        post(quiet, body)
    assert quiet.browser is None and built == []
    host = win()
    post(host, hello)
    post(host, '{"op":"sync","views":[]}')
    assert built == [host] and host.browser.got == [hello, '{"op":"sync","views":[]}']


def test_with_no_browser_tab_shown_the_chrome_acts_on_the_window():
    mw = _mw()
    for w in (_window(mw), _window(mw, web=None)):
        assert w.shown_web_view() is None and w.page_url() == "http://127.0.0.1:1777/browser?url=x"
        t = _target(mw, w)
        t.reload_(None), t.goBack_(None), t.goForward_(None)
        assert w.webview.calls == ["reload", "goBack", "goForward"]


def test_reload_print_and_the_address_are_the_web_pages():
    mw = _mw()
    web = _web()
    w = _window(mw, web)
    t = _target(mw, w)
    t.reload_(None)
    t.printDocument_(None)
    assert web.calls == ["reload", "printPage"] and w.webview.calls == []
    assert w.page_url() == "https://github.com/x"


def test_a_view_that_has_not_said_where_it_is_answers_with_the_address_asked_of_it():
    """Copy URL right after a tab opens: the web address, never the shell's
    own `/browser?url=…` (the view reports its address a moment later)."""
    mw = _mw()
    web = _web()
    web.URL = lambda: None
    w = _window(mw, web)
    w.browser.active_url = lambda: "https://github.com/asked"
    assert w.page_url() == "https://github.com/asked"
    # Nothing was asked of it (a popup native made): the window's own, as before.
    w.browser.active_url = lambda: None
    assert w.page_url() == "http://127.0.0.1:1777/browser?url=x"


def test_back_and_forward_walk_the_web_page_first_then_the_window():
    mw = _mw()
    web = _web(back=True, forward=False)
    w = _window(mw, web)
    t = _target(mw, w)
    t.goBack_(None)       # the page can go back: its history
    t.goForward_(None)    # it cannot go forward: the window's own
    assert web.calls == ["goBack"] and w.webview.calls == ["goForward"]


def test_a_broken_views_object_never_breaks_the_chrome():
    mw = _mw()
    w = _window(mw)

    def boom():
        raise RuntimeError("gone")

    w.browser = types.SimpleNamespace(active=boom)
    assert w.shown_web_view() is None and w.page_url() == "http://127.0.0.1:1777/browser?url=x"
