"""`fused_render.chromium.mac`'s browser-tab half: the web tab delegate's answers,
the engine's tab rules at start, and shutdown order. The module needs
`objc`/`AppKit`; they are stubbed here (as in test_chromium_mac_delegate.py)
so the decisions are checked on every OS. Whether CEF calls these selectors
with these signatures is only provable on a Mac."""
import importlib
import sys
import types

import pytest

TAB = "bt_0123456789ab"


@pytest.fixture
def mac(monkeypatch):
    objc = types.ModuleType("objc")
    objc.selector = lambda fn, selector=None, signature=None: fn
    objc.super = super
    objc.loadBundle = lambda *a, **k: None
    objc.classes = {}
    objc.lookUpClass = lambda name: objc.classes.get(name)

    class NSObject:
        @classmethod
        def alloc(cls):
            return cls()

        def init(self):
            return self

    class Forbidden:
        """A dialog class a tab must never touch (a modal would block the app)."""

        def __getattr__(self, name):
            raise AssertionError(f"tab delegate used {name}")

    appkit = types.ModuleType("AppKit")
    appkit.NSObject = NSObject
    appkit.NSEventModifierFlagCommand = 1 << 20
    appkit.NSAlert = Forbidden()
    appkit.NSTextField = Forbidden()
    appkit.NSModalResponseOK = 1
    for name in ("NSAlertFirstButtonReturn", "NSMakeRect", "NSDistributedNotificationCenter"):
        setattr(appkit, name, object())
    panel = types.SimpleNamespace(runs=0)

    class OpenPanel:
        def setCanChooseFiles_(self, v): pass
        def setCanChooseDirectories_(self, v): pass
        def setAllowsMultipleSelection_(self, v): pass

        def runModal(self):
            panel.runs += 1
            return 1

        def URLs(self):
            return [types.SimpleNamespace(path=lambda: "/Users/x/a.txt")]
    appkit.NSOpenPanel = types.SimpleNamespace(openPanel=OpenPanel)
    for name, mod in (("objc", objc), ("AppKit", appkit)):
        monkeypatch.setitem(sys.modules, name, mod)
    mw = types.ModuleType("fused_render.mac_window")
    mw.THEME_HANDLER_NAME = "fusedTheme"
    mw.THEME_PREFS = ("light", "dark", "system")
    mw.USER_AGENT_MARKER = "FusedRender/0"
    mw._open_external = lambda u: (_ for _ in ()).throw(AssertionError("a tab sent a URL out"))
    monkeypatch.setitem(sys.modules, "fused_render.mac_window", mw)
    monkeypatch.delitem(sys.modules, "fused_render.chromium.mac", raising=False)
    import fused_render.chromium as pkg

    monkeypatch.delattr(pkg, "mac", raising=False)
    import fused_render.chromium.mac as m

    importlib.reload(m)
    monkeypatch.setitem(sys.modules, "fused_render.chromium.mac", m)
    monkeypatch.setattr(pkg, "mac", m, raising=False)
    m._loaded.clear()
    m._server_port.clear()
    m._objc, m._panel = objc, panel
    return m


class Sink:
    """What the tab host's TabCore gets from the delegate."""

    def __init__(self, shown=False, broken=False):
        self.calls = []
        self.shown = shown
        self.broken = broken

    def __getattr__(self, name):
        def record(tab_id, *args):
            if self.broken:
                raise RuntimeError("sink bug")
            self.calls.append((name, tab_id) + args)
            return self.shown if name == "may_open_panel" else None
        return record


def _url(s):
    return None if s is None else types.SimpleNamespace(absoluteString=lambda: s)


def _delegate(mac, **kw):
    sink = Sink(**kw)
    return mac.make_tab_delegate(sink, TAB), sink


def _action(url):
    return types.SimpleNamespace(URL=lambda: _url(url), isMainFrame=lambda: True,
                                 hasTargetFrame=lambda: True, isDownload=lambda: False,
                                 modifierFlags=lambda: 0, buttonNumber=lambda: 0)


# ---- the delegate's answers ---------------------------------------------------------

@pytest.mark.parametrize("url", ["https://example.com/", "http://127.0.0.1:1777/", "about:blank"])
def test_a_tab_navigates_in_place(mac, url):
    d, sink = _delegate(mac)
    assert d.chromiumView_decidePolicyForNavigationAction_(None, _action(url)) == mac.POLICY_ALLOW
    assert sink.calls == []


def test_an_attachment_response_downloads_and_a_page_shows(mac):
    d, _ = _delegate(mac)
    f = d.chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_
    assert f(None, "text/html", True, True, None) == mac.POLICY_ALLOW
    assert f(None, "application/zip", True, True, "attachment; filename=a.zip") == mac.POLICY_DOWNLOAD
    assert f(None, "application/x-parquet", True, False, None) == mac.POLICY_DOWNLOAD


@pytest.mark.parametrize("kind", ["camera", "microphone", "geolocation", "notifications", "clipboard",
                                  "midi", "multiple_downloads", "local_network", "loopback_network",
                                  "other"])
def test_every_permission_is_denied(mac, kind):
    d, _ = _delegate(mac)
    assert d.chromiumView_allowPermission_forOrigin_(None, kind, _url("https://example.com")) is False
    assert d.chromiumView_allowPermission_forOrigin_(None, kind, None) is False


def test_script_messages_are_ignored(mac):
    d, sink = _delegate(mac)
    assert d.chromiumView_didReceiveScriptMessage_body_(None, "fusedWorkspace", "host") is None
    assert d.chromiumView_didReceiveScriptMessage_body_(None, "fusedTheme", "dark") is None
    assert sink.calls == []


def test_dialogs_answer_at_once_without_a_panel(mac):
    d, _ = _delegate(mac)
    assert d.chromiumView_runJavaScriptAlert_(None, "hi") is None
    assert d.chromiumView_runJavaScriptConfirm_(None, "sure?") is False
    assert d.chromiumView_runJavaScriptPrompt_defaultText_(None, "name?", "x") is None


def test_the_file_picker_opens_only_on_a_shown_tab(mac):
    d, sink = _delegate(mac, shown=False)
    assert d.chromiumView_runOpenPanelAllowingMultiple_directories_(None, False, False) is None
    assert mac._panel.runs == 0
    d, _ = _delegate(mac, shown=True)
    assert d.chromiumView_runOpenPanelAllowingMultiple_directories_(None, True, False) == ["/Users/x/a.txt"]
    assert mac._panel.runs == 1


def test_a_popup_goes_to_the_host_with_its_gesture(mac):
    d, sink = _delegate(mac)
    d.chromiumView_didRequestPopupWithURL_userGesture_(None, _url("https://b.test/"), True)
    d.chromiumView_didRequestPopupWithURL_userGesture_(None, _url("https://c.test/"), 0)
    assert sink.calls == [("on_popup", TAB, "https://b.test/", True),
                          ("on_popup", TAB, "https://c.test/", False)]
    assert d.chromiumView_createViewForPopupWithURL_(None, _url("https://b.test/")) is None


def test_devtools_events_detach_close_crash_kvo_and_failures_reach_the_host(mac):
    d, sink = _delegate(mac)
    d.chromiumView_didReceiveDevToolsEvent_paramsJSON_(None, "Page.loadEventFired", '{"timestamp":1}')
    d.chromiumViewDevToolsAgentDidDetach_(None)
    d.chromiumViewDidRequestClose_(None)
    d.chromiumViewRenderProcessDidTerminate_(None)
    d.observeValueForKeyPath_ofObject_change_context_("title", None, None, None)
    d.chromiumView_didFailNavigationWithCode_URL_description_(None, -105, _url("https://x.test/"), "nope")
    assert sink.calls == [
        ("on_event", TAB, "Page.loadEventFired", '{"timestamp":1}'),
        ("on_detach", TAB),
        ("on_close_request", TAB),
        ("on_crash", TAB),
        ("on_view_changed", TAB),
        ("on_nav_failed", TAB, -105, "https://x.test/", "nope"),
    ]


def test_a_failing_host_never_raises_into_the_engine(mac):
    d, _ = _delegate(mac, broken=True)
    d.chromiumView_didReceiveDevToolsEvent_paramsJSON_(None, "X.y", "{}")
    d.chromiumViewRenderProcessDidTerminate_(None)
    d.observeValueForKeyPath_ofObject_change_context_("URL", None, None, None)
    d.chromiumView_didRequestPopupWithURL_userGesture_(None, _url("https://b.test/"), True)
    assert d.chromiumView_runOpenPanelAllowingMultiple_directories_(None, False, False) is None
    d._sink = None  # detached: still answers
    d.chromiumViewDidRequestClose_(None)


def test_the_context_menu_says_new_tab(mac):
    d, _ = _delegate(mac)
    f = d.chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_
    assert f(None, "WKMenuItemIdentifierOpenLinkInNewWindow", _url("https://a.test/"), None, None,
             "Open Link in New Window") == "Open Link in New Tab"
    assert f(None, "WKMenuItemIdentifierOpenImageInNewWindow", None, _url("data:image/png;base64,x"),
             None, "Open Image in New Window") is None
    assert f(None, "WKMenuItemIdentifierCopy", None, None, None, "Copy") == "Copy"


def test_downloads_have_no_destination_method_so_the_engine_uses_the_profile_folder(mac):
    assert not hasattr(mac._TabDelegate, "chromiumView_destinationForDownloadWithSuggestedFilename_URL_")


# ---- engine start: the tab rules, then the host -----------------------------------------

class Engine:
    def __init__(self, tabs=True):
        self.tabs = tabs
        self.port = None
        self.schemes = None
        self.shut = False
        self.log = None

    def respondsToSelector_(self, sel):
        return self.tabs

    def setTabBlockedLoopbackPort_(self, port):
        self.port = port

    def setTabBlockedSchemes_(self, schemes):
        self.schemes = list(schemes)

    def isProfileInUse_(self, path):
        return path == "/busy"

    def shutdown(self):
        self.shut = True
        if self.log is not None:
            self.log.append("engine")


class ViewClass:
    def __init__(self, tabs=True):
        self.tabs = tabs
        self.made = []

    def instancesRespondToSelector_(self, sel):
        return self.tabs and sel == b"initWithFrame:engine:profilePath:downloadsPath:"

    def alloc(self):
        outer = self

        class Alloc:
            def initWithFrame_engine_profilePath_downloadsPath_(self, frame, eng, path, dl):
                outer.made.append((frame, eng, path, dl))
                return None if "Default" in path else ("view", path)
        return Alloc()


@pytest.fixture
def installs(monkeypatch):
    from fused_render.browser_tabs import mac_host

    seen = []
    monkeypatch.setattr(mac_host, "install", lambda: seen.append("install"))
    return seen


@pytest.mark.parametrize("port_first", [True, False])
def test_the_tab_rules_are_set_once_engine_and_port_are_known_then_the_host_installs(
        mac, installs, port_first):
    eng = Engine()
    mac._objc.classes["FRChromiumView"] = ViewClass()
    if port_first:
        mac.set_server_port(1777)
        assert installs == []
        mac._loaded["engine"] = eng
        mac._apply_tab_rules()  # what _load does once the engine is up
    else:
        mac._loaded["engine"] = eng
        mac._apply_tab_rules()
        assert installs == [] and eng.port is None
        mac.set_server_port(1777)
    assert eng.port == 1777
    assert eng.schemes == ["file", "fused-render"]
    assert installs == ["install"]


def test_an_engine_without_tab_views_gets_no_host(mac, installs):
    eng = Engine(tabs=False)
    mac._objc.classes["FRChromiumView"] = ViewClass(tabs=False)
    mac._loaded["engine"] = eng
    mac.set_server_port(1777)
    assert installs == [] and eng.port is None and mac.tabs_supported() is False


def test_tab_views_and_the_profile_probe_go_to_the_engine(mac):
    assert mac.make_tab_view("frame", "/root/tab-bp_x", "/dl") is None  # no engine yet
    assert mac.profile_in_use("/busy") is None
    eng, views = Engine(), ViewClass()
    mac._objc.classes["FRChromiumView"] = views
    mac._loaded["engine"] = eng
    assert mac.make_tab_view("frame", "/root/tab-bp_x", "/dl") == ("view", "/root/tab-bp_x")
    assert mac.make_tab_view("frame", "/root/Default", "/dl") is None  # the engine refused it
    assert views.made[0] == ("frame", eng, "/root/tab-bp_x", "/dl")
    assert mac.profile_in_use("/busy") is True and mac.profile_in_use("/free") is False


def test_shutdown_closes_the_tabs_before_the_engine(mac, monkeypatch):
    from fused_render.browser_tabs import mac_host

    log = []
    monkeypatch.setattr(mac_host, "uninstall", lambda: log.append("tabs"))
    monkeypatch.setitem(sys.modules, "fused_render.browser_tabs.mac_host", mac_host)
    eng = Engine()
    eng.log = log
    mac._loaded["engine"] = eng
    from fused_render.browser_tabs import profiles

    monkeypatch.setattr(profiles, "seal_at_quit", lambda *a, **k: log.append("seal"))
    mac.shutdown()
    # Encrypted profiles are sealed once the engine has let go of their folders.
    assert log == ["tabs", "engine", "seal"] and mac.engine() is None


def test_shutdown_seals_nothing_when_no_tab_host_ever_ran(mac, monkeypatch):
    from fused_render.browser_tabs import profiles

    log = []
    monkeypatch.delitem(sys.modules, "fused_render.browser_tabs.mac_host", raising=False)
    monkeypatch.setattr(profiles, "seal_at_quit", lambda *a, **k: log.append("seal"))
    mac._loaded["engine"] = Engine()
    mac.shutdown()
    assert log == []
