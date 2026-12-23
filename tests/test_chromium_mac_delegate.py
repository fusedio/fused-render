"""`fused_render.chromium.mac._ChromiumDelegate` answers Chromium's questions
with the same `window_policy` verdicts `_WebDelegate` gives WebKit. The
module needs `objc`/`AppKit`; here they are stubbed so the mapping is
checked on every OS (the real framework cannot be loaded off macOS)."""
import sys
import types

import pytest

from fused_render import window_policy

PORT = 1777


@pytest.fixture
def mac(monkeypatch):
    """Import `fused_render.chromium.mac` against stub `objc` / `AppKit`."""
    objc = types.ModuleType("objc")
    objc.selector = lambda fn, selector=None, signature=None: fn
    objc.super = super
    objc.loadBundle = lambda *a, **k: None
    objc.lookUpClass = lambda name: None

    class NSObject:
        @classmethod
        def alloc(cls):
            return cls()

        def init(self):
            return self

    appkit = types.ModuleType("AppKit")
    appkit.NSObject = NSObject
    appkit.NSEventModifierFlagCommand = 1 << 20
    for name in ("NSAlert", "NSAlertFirstButtonReturn", "NSMakeRect", "NSModalResponseOK",
                 "NSOpenPanel", "NSTextField", "NSDistributedNotificationCenter"):
        setattr(appkit, name, object())
    for name, mod in (("objc", objc), ("AppKit", appkit)):
        monkeypatch.setitem(sys.modules, name, mod)
    # mac_window imports WebKit; the delegate only needs these names from it
    mw = types.ModuleType("fused_render.mac_window")
    mw.THEME_HANDLER_NAME = "fusedTheme"
    mw.THEME_PREFS = ("light", "dark", "system")
    mw.USER_AGENT_MARKER = "FusedRender/0"
    mw.opened_external = []
    mw._open_external = mw.opened_external.append
    mw._downloads_dir = lambda: "/Users/x/Downloads"
    mw.follow_page = lambda manager, window, key, view: window.followed.append(key)
    monkeypatch.setitem(sys.modules, "fused_render.mac_window", mw)
    monkeypatch.delitem(sys.modules, "fused_render.chromium.mac", raising=False)
    # `from fused_render.chromium import mac` elsewhere must not get this
    # stub-backed module after the test: the package attribute is restored too.
    import fused_render.chromium as pkg

    monkeypatch.delattr(pkg, "mac", raising=False)
    import importlib

    import fused_render.chromium.mac as m

    importlib.reload(m)
    # Registered through monkeypatch so teardown removes the stub-backed module
    # (delitem/delattr above record nothing when the key was absent).
    monkeypatch.setitem(sys.modules, "fused_render.chromium.mac", m)
    monkeypatch.setattr(pkg, "mac", m, raising=False)
    m._loaded.clear()
    m._mw = mw
    return m


def _url(s):
    return None if s is None else types.SimpleNamespace(
        absoluteString=lambda: s, host=lambda: s.split("//")[1].split(":")[0].split("/")[0],
        port=lambda: (int(s.split(":")[2].split("/")[0]) if s.count(":") >= 2 else None),
        path=lambda: s)


def _action(url, main=True, target=True, download=False, flags=0, button=0):
    return types.SimpleNamespace(
        URL=lambda: _url(url), isMainFrame=lambda: main, hasTargetFrame=lambda: target,
        isDownload=lambda: download, modifierFlags=lambda: flags, buttonNumber=lambda: button)


def _delegate(mac, host=False):
    opened = []
    popups = []
    manager = types.SimpleNamespace(port=PORT, open=opened.append,
                                    open_chromium_popup=lambda u: popups.append(u) or
                                    types.SimpleNamespace(webview="popup-view"),
                                    _forget=lambda w: None, _touch=lambda w: None)
    # `WindowManager.open_from` (mac_window): a tab of a host origin, else a
    # window — here, recorded with the origin it was asked from.
    manager.tabs = []
    manager.open_from = lambda u, w: (manager.tabs if w.workspace_host else opened).append(u)
    manager.send_to_host = lambda w, u: bool(w is not None and w.workspace_host) and (manager.tabs.append(u) or True)
    manager.messages = []
    manager.workspace_message = lambda w, body: manager.messages.append((w, body))
    window = types.SimpleNamespace(key="/a", view="embed", ns=None, followed=[],
                                   loads=[], themes=[], workspace_host=host)
    window.current_url = lambda: "http://127.0.0.1:1777/x"
    window.load = window.loads.append
    window.set_theme_pref = window.themes.append
    d = mac._ChromiumDelegate.alloc().initWithManager_window_(manager, window)
    return d, manager, window, opened, popups


# ---- navigation ----------------------------------------------------------------

def test_own_origin_navigation_is_allowed(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action(f"http://127.0.0.1:{PORT}/view/x")) == mac.POLICY_ALLOW


def test_external_link_goes_to_the_browser_and_is_cancelled(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action("https://example.com/")) == mac.POLICY_CANCEL
    assert mac._mw.opened_external == ["https://example.com/"]


def test_target_blank_opens_a_new_window(mac):
    d, manager, window, opened, _ = _delegate(mac)
    url = f"http://127.0.0.1:{PORT}/app"
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action(url, target=False)) == mac.POLICY_CANCEL
    assert opened == [url]


def test_command_click_opens_a_new_window(mac):
    d, manager, window, opened, _ = _delegate(mac)
    url = f"http://127.0.0.1:{PORT}/app"
    flags = sys.modules["AppKit"].NSEventModifierFlagCommand
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action(url, flags=flags)) == mac.POLICY_CANCEL
    assert opened == [url]


def test_download_disposition_becomes_a_download(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action(f"http://127.0.0.1:{PORT}/f.zip", download=True)) == mac.POLICY_DOWNLOAD


def test_response_policy_mirrors_window_policy(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
        None, "application/zip", True, False, None) == mac.POLICY_DOWNLOAD
    assert d.chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
        None, "text/html", True, True, "attachment; filename=x") == mac.POLICY_DOWNLOAD
    assert d.chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
        None, "text/html", True, True, None) == mac.POLICY_ALLOW


# ---- popups ---------------------------------------------------------------------

def test_window_open_of_our_page_gets_a_popup_view(mac):
    d, manager, window, opened, popups = _delegate(mac)
    url = f"http://127.0.0.1:{PORT}/view/p"
    assert d.chromiumView_createViewForPopupWithURL_(None, _url(url)) == "popup-view"
    assert popups == [url]


def test_in_a_workspace_host_a_page_popup_is_a_tab_of_that_window(mac):
    # Tabs mode (SPEC §56 WS-52): window.open / target=_blank / "Open Link in
    # New Tab" of an in-app page — no popup view, a tab of this window.
    d, manager, window, opened, popups = _delegate(mac, host=True)
    url = f"http://127.0.0.1:{PORT}/explorer/view/p"
    assert d.chromiumView_createViewForPopupWithURL_(None, _url(url)) is None
    assert manager.tabs == [url] and popups == []
    # Same-origin but no page (an OAuth start): still a real popup.
    api = f"http://127.0.0.1:{PORT}/api/connect/x/start"
    assert d.chromiumView_createViewForPopupWithURL_(None, _url(api)) == "popup-view"
    assert popups == [api]


def test_in_a_workspace_host_command_click_is_a_tab(mac):
    d, manager, window, opened, _ = _delegate(mac, host=True)
    url = f"http://127.0.0.1:{PORT}/tasks"
    flags = sys.modules["AppKit"].NSEventModifierFlagCommand
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action(url, flags=flags)) == mac.POLICY_CANCEL
    assert manager.tabs == [url] and opened == []


def test_window_open_of_external_url_goes_to_the_browser_no_popup(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_createViewForPopupWithURL_(None, _url("https://x.test/")) is None
    assert mac._mw.opened_external == ["https://x.test/"]


def test_window_open_of_blob_url_gets_nothing(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_createViewForPopupWithURL_(None, _url("blob:abc")) is None
    assert mac._mw.opened_external == []


# ---- downloads, permissions, menu -------------------------------------------------

def test_download_destination_is_in_downloads_and_unique(mac, tmp_path):
    d, *_ = _delegate(mac)
    mac._mw._downloads_dir = lambda: str(tmp_path)
    (tmp_path / "a.txt").write_text("x")
    dest = d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(None, "a.txt", None)
    assert dest == str(tmp_path / "a (1).txt")
    # A second download of the same file before the first finishes gets its
    # own name; once a download ends its name is given back.
    again = d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(None, "a.txt", None)
    assert again == str(tmp_path / "a (2).txt")
    d.chromiumView_downloadDidFail_error_(None, again, "interrupted (40)")
    assert d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(None, "a.txt", None) == again


def test_permissions_granted_for_our_origin_only(mac):
    d, *_ = _delegate(mac)
    assert d.chromiumView_allowPermission_forOrigin_(None, "camera", _url(f"http://127.0.0.1:{PORT}/"))
    assert not d.chromiumView_allowPermission_forOrigin_(None, "camera", _url("https://evil.test/"))
    assert not d.chromiumView_allowPermission_forOrigin_(None, "geolocation", None)


def test_multiple_downloads_granted_for_any_origin(mac):
    # A denial latches Chromium's download limiter for the page, so a framed
    # workbench (another origin) could download once and then never again.
    d, *_ = _delegate(mac)
    assert d.chromiumView_allowPermission_forOrigin_(None, "multiple_downloads", _url("https://www.fused.io/"))
    assert d.chromiumView_allowPermission_forOrigin_(None, "multiple_downloads", _url(f"http://127.0.0.1:{PORT}/"))
    assert d.chromiumView_allowPermission_forOrigin_(None, "multiple_downloads", None)


def test_context_menu_items_follow_window_policy(mac):
    d, *_ = _delegate(mac)
    f = d.chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_
    own = _url(f"http://127.0.0.1:{PORT}/x")
    # our page: kept with its title; external: retitled; blob: dropped; others untouched
    assert f(None, "WKMenuItemIdentifierOpenLinkInNewWindow", own, None, None, "Open Link in New Window") == "Open Link in New Window"
    assert f(None, "WKMenuItemIdentifierOpenLinkInNewWindow", _url("https://e.test/"), None, None, "Open Link in New Window") == "Open Link in Browser"
    assert f(None, "WKMenuItemIdentifierOpenImageInNewWindow", None, _url("blob:x"), None, "Open Image in New Window") is None
    assert f(None, "WKMenuItemIdentifierCopy", None, None, None, "Copy") == "Copy"


def test_context_menu_link_says_new_tab_in_a_workspace_host(mac):
    d, *_ = _delegate(mac, host=True)
    f = d.chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_
    page = _url(f"http://127.0.0.1:{PORT}/explorer/view/p")
    assert f(None, "WKMenuItemIdentifierOpenLinkInNewWindow", page, None, None, "Open Link in New Window") == "Open Link in New Tab"


# ---- bridge, crash, close, KVO -------------------------------------------------------

def test_theme_message_reaches_the_window(mac):
    d, manager, window, *_ = _delegate(mac)
    d.chromiumView_didReceiveScriptMessage_body_(None, "fusedTheme", "dark")
    d.chromiumView_didReceiveScriptMessage_body_(None, "fusedTheme", "purple")
    d.chromiumView_didReceiveScriptMessage_body_(None, "other", "dark")
    assert window.themes == ["dark"]


def test_workspace_message_reaches_the_manager(mac):
    d, manager, window, *_ = _delegate(mac)
    d.chromiumView_didReceiveScriptMessage_body_(None, window_policy.WORKSPACE_HANDLER_NAME, "host")
    assert manager.messages == [(window, "host")]
    assert window.themes == []


def test_script_messages_reach_the_delegate_only_from_the_main_frame():
    """The workspace flag (`fusedWorkspace`: host / page / open:) is the TOP
    document's word: a tab's frame or an app page posting on it must never
    clear a host window's flag or open a window. Chromium hands the delegate
    no frame, so the framework drops a sub-frame's message itself — pinned
    here against its source, as WebKit's bridge checks `isMainFrame`."""
    import inspect
    import pathlib

    src = (pathlib.Path(inspect.getsourcefile(window_policy)).parent
           / "chromium" / "native" / "FRChromiumView.mm").read_text()
    at = src.index("message->GetName() != fused::kScriptMessage")
    guard = src.index("if (!frame || !frame->IsMain()) return true;", at)
    deliver = src.index("didReceiveScriptMessage:name body:body", at)
    assert at < guard < deliver


def test_a_view_outlives_its_browsers_creation():
    """CEF parents a browser it creates asynchronously under the view through
    a raw pointer (SetAsChild): a tab closed before its browser existed freed
    the view, and CEF's CreateHostWindow then retained the dead view and the
    app crashed (2026-12-22, after a call's tabs were closed). The view holds
    itself from CreateBrowser / OnBeforePopup until the browser exists, or is
    gone again when it was closed meanwhile, or its creation failed — pinned
    here against its source (the engine needs a real CEF to run)."""
    import inspect
    import pathlib
    import re

    src = (pathlib.Path(inspect.getsourcefile(window_policy)).parent
           / "chromium" / "native" / "FRChromiumView.mm").read_text()

    def body(signature: str) -> str:
        # The definition, never a forward declaration (`…;`).
        at = re.search(re.escape(signature) + r"[^;{]*\{", src).start()
        return src[at:src.index("\n}\n", at)]

    create = body("- (void)createBrowserWithURL:")
    assert create.index("[self holdUntilCreated]") < create.index("CefBrowserHost::CreateBrowser(")
    failed = create[create.index("CefBrowserHost::CreateBrowser("):]
    assert "[self releaseCreationHold]" in failed
    assert "[self holdUntilCreated]" in body("- (void)popupCreationStarted")
    assert "[self releaseCreationHold]" in body("- (void)popupAborted")
    assert "[self releaseCreationHold]" in body("- (void)browserClosed")
    created = body("- (void)browserCreated:")
    # Closed before it existed: the hold stays until browserClosed.
    assert created.index("[self closeBrowser]") < created.index("return;") < created.index("[self releaseCreationHold]")
    release = body("- (void)releaseCreationHold")
    # Never the view's last release inside a CEF callback.
    assert re.search(r"dispatch_async\(dispatch_get_main_queue\(\), \^\{\s*\(void\)held;", release)


def test_renderer_crash_reloads_once(mac):
    d, manager, window, *_ = _delegate(mac)
    d.chromiumViewRenderProcessDidTerminate_(None)
    d.chromiumViewRenderProcessDidTerminate_(None)
    assert window.loads == ["http://127.0.0.1:1777/x"]


def test_a_host_that_died_takes_its_browser_views_with_it(mac):
    """SPEC §58: left over a dead host page the views would cover it and keep
    the window's Reload — after the second crash (no automatic reload) ⌘R
    could never bring the host back. Both crashes drop them; the reloaded
    host's hello builds them again."""
    d, manager, window, *_ = _delegate(mac, host=True)
    closed = []
    window.browser = types.SimpleNamespace(close_all=lambda: closed.append("first"))
    d.chromiumViewRenderProcessDidTerminate_(None)
    assert closed == ["first"] and window.browser is None
    assert window.loads == ["http://127.0.0.1:1777/x"]

    def boom():
        closed.append("second")
        raise RuntimeError("view already gone")

    window.browser = types.SimpleNamespace(close_all=boom)   # the reloaded host's views
    d.chromiumViewRenderProcessDidTerminate_(None)            # no reload this time…
    assert closed == ["first", "second"] and window.browser is None   # …and still dropped
    assert window.loads == ["http://127.0.0.1:1777/x"]


def test_kvo_goes_through_the_shared_follow_page(mac):
    d, manager, window, *_ = _delegate(mac)
    d.observeValueForKeyPath_ofObject_change_context_("URL", None, None, None)
    assert window.followed == ["URL"]


def test_delegate_methods_carry_explicit_objc_signatures():
    """PyObjC infers `id` returns for Python methods; Chromium expects
    NSInteger / BOOL from the policy and permission answers. Every delegate
    method must be declared through `_sig`."""
    import ast
    import inspect
    import pathlib

    src = pathlib.Path(inspect.getsourcefile(window_policy)).parent / "chromium" / "mac.py"
    tree = ast.parse(src.read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "_ChromiumDelegate")
    missing = [n.name for n in cls.body if isinstance(n, ast.FunctionDef)
               and n.name.startswith("chromiumView") and not n.decorator_list]
    assert missing == []


# ---- availability -------------------------------------------------------------------

def test_available_is_false_and_sticky_when_the_engine_is_not_on_disk(mac, monkeypatch):
    from fused_render import chromium

    monkeypatch.setattr(chromium, "is_ready", lambda *a, **k: False)
    assert mac.available() is False
    assert "not on disk" in mac.load_error()
    # sticky: a later call does not retry (CEF init is once per process)
    monkeypatch.setattr(chromium, "is_ready", lambda *a, **k: (_ for _ in ()).throw(AssertionError("retried")))
    assert mac.available() is False


def test_loading_the_framework_does_not_scan_every_class(mac, monkeypatch, tmp_path):
    """PyObjC's `loadBundle` defaults to `scan_classes=True`, which builds a
    Python proxy for every Objective-C class in the process (~215 MB in the
    desktop app). The engine and view classes are fetched by name instead."""
    from fused_render import chromium

    calls, looked_up = [], []
    engine = types.SimpleNamespace(cefVersion=lambda: "139")
    engine_cls = types.SimpleNamespace(
        startWithEngineDirectory_cachePath_userAgentProduct_scriptMessageHandlerNames_=lambda *a: engine,
        lastError=lambda: None)
    monkeypatch.setattr(chromium, "is_ready", lambda *a, **k: True)
    monkeypatch.setattr(chromium, "engine_dir", lambda *a, **k: str(tmp_path))
    monkeypatch.setattr(chromium, "framework_path", lambda *a, **k: str(tmp_path / "FusedChromium.framework"))
    monkeypatch.setattr(chromium, "profile_dir", lambda *a, **k: str(tmp_path / "profile"))
    monkeypatch.setattr(mac.objc, "loadBundle", lambda *a, **k: calls.append((a, k)))
    monkeypatch.setattr(mac.objc, "lookUpClass", lambda name: looked_up.append(name) or engine_cls)

    assert mac.available() is True
    assert mac.engine() is engine
    (args, kwargs), = calls
    assert kwargs.get("scan_classes") is False
    assert looked_up == ["FRChromiumEngine"]


def test_the_start_log_says_whether_the_helpers_are_sandboxed(mac):
    """D1761: one line at engine start: on, OFF with the engine's reason, or
    unknown for an engine that predates the report."""
    def eng(sandboxed, note=None):
        return types.SimpleNamespace(respondsToSelector_=lambda sel: sel == mac.SANDBOX_SEL,
                                     sandboxed=lambda: sandboxed, sandboxNote=lambda: note)

    assert mac.sandbox_line(eng(True)) == "sandbox on"
    assert mac.sandbox_line(eng(False, "the engine /x is not inside the main bundle /y")) == \
        "sandbox OFF (the engine /x is not inside the main bundle /y)"
    assert mac.sandbox_line(types.SimpleNamespace(respondsToSelector_=lambda sel: False)).startswith("sandbox unknown")
    assert mac.sandbox_line(types.SimpleNamespace()).startswith("sandbox unknown")


def test_an_older_mac_never_loads_the_framework(mac, monkeypatch):
    """D1761: below the engine's macOS the framework is not even dlopen'd;
    windows stay WebKit and the reason is kept."""
    from fused_render import chromium

    loads = []
    monkeypatch.setattr(chromium, "macos_supported", lambda *a, **k: False)
    monkeypatch.setattr(chromium, "min_macos", lambda: "13.0")
    monkeypatch.setattr(mac.objc, "loadBundle", lambda *a, **k: loads.append(a))
    assert mac.available() is False
    assert mac.load_error() == "engine needs macOS 13.0"
    assert loads == []


# ---- browser tabs (SPEC §58) ------------------------------------------------------

def test_an_external_link_is_a_browser_tab_while_the_window_has_them(mac):
    """A window whose host turned browser tabs on (`BrowserViews.open_tab`
    answers True) keeps its external links; one that has not, or whose
    views say no, sends them to the default browser as ever."""
    d, _manager, window, *_ = _delegate(mac)
    tabs = []
    window.browser = types.SimpleNamespace(open_tab=lambda url: tabs.append(url) or True)
    assert d.chromiumView_decidePolicyForNavigationAction_(
        None, _action("https://github.com/x")) == mac.POLICY_CANCEL
    assert d.chromiumView_createViewForPopupWithURL_(None, _url("https://example.com/")) is None
    assert tabs == ["https://github.com/x", "https://example.com/"]
    assert mac._mw.opened_external == []
    # A deep link is another app's, never a tab.
    d.chromiumView_decidePolicyForNavigationAction_(None, _action("fused-render://relaunch"))
    assert tabs == ["https://github.com/x", "https://example.com/"]
    assert mac._mw.opened_external == ["fused-render://relaunch"]
    # Browser tabs off in that window: the default browser.
    window.browser = types.SimpleNamespace(open_tab=lambda url: False)
    d.chromiumView_decidePolicyForNavigationAction_(None, _action("https://github.com/y"))
    assert mac._mw.opened_external[-1] == "https://github.com/y"
    # A tab that could not be asked for must not cost the link.
    def boom(url):
        raise RuntimeError("host gone")
    window.browser = types.SimpleNamespace(open_tab=boom)
    d.chromiumView_decidePolicyForNavigationAction_(None, _action("https://github.com/z"))
    assert mac._mw.opened_external[-1] == "https://github.com/z"


def test_the_browser_channel_goes_to_the_manager(mac):
    from fused_render import browser_policy

    d, manager, window, *_ = _delegate(mac)
    got = []
    manager.browser_message = lambda w, body: got.append((w, body))
    d.chromiumView_didReceiveScriptMessage_body_(None, browser_policy.HANDLER_NAME, '{"op":"hello"}')
    assert got == [(window, '{"op":"hello"}')]
    assert manager.messages == [] and window.themes == []


def test_every_page_gets_the_browser_channel(mac, monkeypatch, tmp_path):
    from fused_render import browser_policy, chromium

    started = []
    engine = types.SimpleNamespace(cefVersion=lambda: "139")
    engine_cls = types.SimpleNamespace(
        startWithEngineDirectory_cachePath_userAgentProduct_scriptMessageHandlerNames_=(
            lambda *a: started.append(a) or engine),
        lastError=lambda: None)
    monkeypatch.setattr(chromium, "is_ready", lambda *a, **k: True)
    monkeypatch.setattr(chromium, "engine_dir", lambda *a, **k: str(tmp_path))
    monkeypatch.setattr(chromium, "framework_path", lambda *a, **k: str(tmp_path / "FusedChromium.framework"))
    monkeypatch.setattr(chromium, "profile_dir", lambda *a, **k: str(tmp_path / "profile"))
    monkeypatch.setattr(mac.objc, "lookUpClass", lambda name: engine_cls)
    assert mac.available() is True
    assert browser_policy.HANDLER_NAME in started[0][3]


def test_the_user_agent_names_a_current_chrome_when_the_engine_lets_it(mac, monkeypatch):
    """D1751: an engine that says its Chromium major takes the whole product
    (a current Chrome token, then the marker); an older one gets the marker
    alone and adds its own token, as before."""
    from fused_render import browser_policy

    monkeypatch.setattr(browser_policy, "user_agent_chrome_major", lambda major, today=None: max(major, 155))
    new = types.SimpleNamespace(respondsToSelector_=lambda sel: sel == b"chromeMajorVersion",
                                chromeMajorVersion=lambda: 139)
    assert mac._user_agent_product(new, "FusedRender/1") == "Chrome/155.0.0.0 FusedRender/1"
    old = types.SimpleNamespace(respondsToSelector_=lambda sel: False)
    assert mac._user_agent_product(old, "FusedRender/1") == "FusedRender/1"
    assert mac._user_agent_product(types.SimpleNamespace(), "FusedRender/1") == "FusedRender/1"


def test_the_sandbox_is_on_only_when_the_hosts_own_bundle_holds_the_engine():
    """D1761: a sandboxed helper may read only the BROWSER PROCESS's own
    bundle (`[NSBundle mainBundle]`), whatever `main_bundle_path` says. A
    non-.app host (a dev venv's python) whose engine sits in some other .app
    borrows that .app as `main_bundle_path`; checking the engine against the
    borrowed path turned the sandbox on, the helpers could not open the
    framework and the GPU process failing took the whole process down
    (engine-by-os layout L4, 2026-12-22). The containment check must use the
    host's real bundle — pinned here against the source."""
    import inspect
    import pathlib

    src = (pathlib.Path(inspect.getsourcefile(window_policy)).parent
           / "chromium" / "native" / "FRChromiumEngine.mm").read_text()
    at = src.index("if (!settings.no_sandbox) {")
    end = src.index("settings.no_sandbox = 1;", at)
    check = src[at:end]
    assert "FRRealPath([[NSBundle mainBundle] bundlePath])" in check
    assert "FRRealPath(mainBundle)" not in check
