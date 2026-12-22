"""Browser tabs (SPEC §58), the AppKit half (fused_render/browser_views.py):
what `BrowserViews` does with the host document's messages and with what its
web views report. The module needs `objc`/`AppKit`/`Quartz` and the Chromium
framework; here they are stand-ins, so the rules are pinned on every OS — the
real thing is exercised in a window by hand."""
import base64
import importlib
import json
import sys
import types

import pytest

from fused_render import browser_policy as bp

PORT = 1777
CMD = 1 << 20


class _Size:
    def __init__(self, w, h):
        self.width, self.height = w, h


class _Rect:
    def __init__(self, x, y, w, h):
        self.x, self.y, self.size = x, y, _Size(w, h)

    def tuple(self):
        return (self.x, self.y, self.size.width, self.size.height)


class _Layer:
    def __init__(self):
        self.mask = "unset"
        self.background = None

    def setMask_(self, mask):
        self.mask = mask

    def setBackgroundColor_(self, colour):
        self.background = colour


class _View:
    """NSView stand-in: a frame, a hidden flag, a place in a tree."""

    name = "NSView"

    def __init__(self):
        self.frame = _Rect(0, 0, 0, 0)
        self.hidden = False
        self.subs = []
        self.parent = None
        self.win = None
        self._layer = _Layer()

    @classmethod
    def alloc(cls):
        return cls()

    def initWithFrame_(self, rect):
        self.frame = rect
        return self

    def className(self):
        return self.name

    def bounds(self):
        return _Rect(0, 0, self.frame.size.width, self.frame.size.height)

    def setFrame_(self, rect):
        self.frame = rect

    def setHidden_(self, hidden):
        self.hidden = bool(hidden)

    def isHidden(self):
        return self.hidden

    def setAlphaValue_(self, alpha):
        self.alpha = float(alpha)

    def alphaValue(self):
        return getattr(self, "alpha", 1.0)

    def setWantsLayer_(self, _on):
        pass

    def setAutoresizingMask_(self, _mask):
        pass

    def layer(self):
        return self._layer

    def subviews(self):
        return list(self.subs)

    def superview(self):
        return self.parent

    def window(self):
        node = self
        while node is not None:
            if node.win is not None:
                return node.win
            node = node.parent
        return None

    def addSubview_(self, view):
        view.parent = self
        self.subs.append(view)

    def addSubview_positioned_relativeTo_(self, view, _place, _other):
        self.addSubview_(view)

    def removeFromSuperview(self):
        if self.parent is not None:
            self.parent.subs.remove(self)
            self.parent = None

    def convertPoint_fromView_(self, point, _view):
        return types.SimpleNamespace(x=point.x - self.frame.x, y=point.y - self.frame.y)

    def hitTest_(self, point):
        return self


class _Widget(_View):
    name = "RenderWidgetHostViewCocoa"


class _Web(_View):
    """FRChromiumView stand-in. Its widget view (what takes keys) appears
    when its browser comes up: `up()`."""

    name = "FRChromiumView"

    def __init__(self):
        super().__init__()
        self.loads, self.scripts, self.calls, self.observed = [], [], [], set()
        self.delegate = None
        self.url, self.title_, self.loading, self.back, self.fwd = None, "", False, False, False
        self.closed_in_window = None

    def up(self):
        self.addSubview_(_Widget())

    def setDelegate_(self, d):
        self.delegate = d

    def addObserver_forKeyPath_options_context_(self, _obs, key, _opts, _ctx):
        self.observed.add(key)

    def removeObserver_forKeyPath_(self, _obs, key):
        self.observed.discard(key)

    def loadRequest_(self, request):
        self.loads.append(request)

    def evaluateJavaScript_completionHandler_(self, script, _done):
        self.scripts.append(script)

    def URL(self):
        return None if self.url is None else types.SimpleNamespace(absoluteString=lambda: self.url)

    def title(self):
        return self.title_

    def isLoading(self):
        return self.loading

    def canGoBack(self):
        return self.back

    def canGoForward(self):
        return self.fwd

    def closeBrowser(self):
        self.closed_in_window = self.window() is not None
        self.calls.append("closeBrowser")

    def __getattr__(self, name):
        if name in ("goBack", "goForward", "reload", "stopLoading", "showDevTools"):
            return lambda: self.calls.append(name)
        raise AttributeError(name)


class _NSWindow:
    def __init__(self):
        self.responder = None

    def firstResponder(self):
        return self.responder

    def makeFirstResponder_(self, view):
        self.responder = view
        return True

    def backingScaleFactor(self):
        return 2.0

    def isVisible(self):
        return True

    def windowNumber(self):
        return 7

    def contentView(self):
        return self.content


@pytest.fixture
def env(monkeypatch, tmp_path):
    """`fused_render.browser_views` imported against stand-in AppKit."""
    # Remembered site permissions (D1750) live under the home: one per test.
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    objc = types.ModuleType("objc")
    objc.selector = lambda fn, selector=None, signature=None: fn
    objc.python_method = lambda fn: fn
    objc.super = super

    class NSObject:
        @classmethod
        def alloc(cls):
            return cls()

        def init(self):
            return self

    alerts = types.SimpleNamespace(shown=[], offered=[], answer=1000, tick_stop=False, sheets=[])

    class NSAlert:
        @classmethod
        def alloc(cls):
            return cls()

        def init(self):
            self.text = ""
            return self

        def setMessageText_(self, text):
            self.text = text

        def setInformativeText_(self, _text):
            pass

        def addButtonWithTitle_(self, _title):
            pass

        def setAccessoryView_(self, _view):
            pass

        def window(self):
            return types.SimpleNamespace(setInitialFirstResponder_=lambda v: None)

        def setShowsSuppressionButton_(self, on):
            self.offers_stop = bool(on)

        def suppressionButton(self):
            return types.SimpleNamespace(setTitle_=lambda t: None,
                                         state=lambda: 1 if alerts.tick_stop else 0)

        def runModal(self):
            alerts.shown.append(self.text)
            alerts.offered.append(getattr(self, "offers_stop", False))
            return alerts.answer

        def beginSheetModalForWindow_completionHandler_(self, window, handler):
            # A sheet: answered later, when the test says (`answer_sheets`).
            alerts.shown.append(self.text)
            alerts.sheets.append((self.text, handler))

    menu = types.SimpleNamespace(performed=[])
    menu.performKeyEquivalent_ = menu.performed.append
    monitors = []
    appkit = types.ModuleType("AppKit")
    appkit.NSObject, appkit.NSView, appkit.NSAlert = NSObject, _View, NSAlert
    appkit.NSAlertFirstButtonReturn = 1000
    appkit.NSEventModifierFlagCommand = CMD
    appkit.NSApp = types.SimpleNamespace(mainMenu=lambda: menu)
    appkit.NSEvent = types.SimpleNamespace(
        addLocalMonitorForEventsMatchingMask_handler_=lambda mask, handler: monitors.append(handler) or "monitor")
    appkit.NSMakeRect = _Rect
    appkit.NSTextField = types.SimpleNamespace(alloc=lambda: types.SimpleNamespace(
        initWithFrame_=lambda r: types.SimpleNamespace(setStringValue_=lambda v: None,
                                                       stringValue=lambda: "typed")))
    foundation = types.ModuleType("Foundation")
    foundation.NSKeyValueObservingOptionNew = 1
    foundation.NSURL = types.SimpleNamespace(URLWithString_=lambda s: s)
    foundation.NSURLRequest = types.SimpleNamespace(requestWithURL_=lambda u: u)

    quartz = types.ModuleType("Quartz")
    quartz.CATransaction = types.SimpleNamespace(
        begin=lambda: None, commit=lambda: None, setDisableActions_=lambda on: None)
    quartz.CGRectMake = lambda x, y, w, h: (x, y, w, h)
    quartz.CGPathCreateMutable = lambda: []
    quartz.CGPathAddRect = lambda path, _t, rect: path.append(("rect", rect))
    quartz.CGPathAddPath = lambda path, _t, other: path.append(("path", other))
    quartz.CGPathCreateWithRoundedRect = lambda rect, rx, ry, _t: ("hole", rect, rx)
    quartz.CGPathCreateCopyByUnioningPath = lambda a, b, _eo: ("union", a, b)
    quartz.kCAFillRuleEvenOdd = "even-odd"
    quartz.CGColorCreateGenericRGB = lambda r, g, b, a: (r, g, b, a)

    class Shape:
        @classmethod
        def layer(cls):
            return cls()

        def __init__(self):
            self.path = None

        def setFillRule_(self, rule):
            self.rule = rule

        def setFrame_(self, frame):
            self.frame = frame

        def setPath_(self, path):
            self.path = path

    quartz.CAShapeLayer = Shape

    queue = types.SimpleNamespace(soon=[], later=[])
    helper = types.ModuleType("PyObjCTools.AppHelper")
    helper.callAfter = lambda fn, *a: queue.soon.append((fn, a))
    helper.callLater = lambda delay, fn, *a: queue.later.append((delay, fn, a))
    tools = types.ModuleType("PyObjCTools")
    tools.AppHelper = helper

    made = []
    cmac = types.ModuleType("fused_render.chromium.mac")
    cmac.profiles = False      # the engine keeps browser profiles apart (D1741)
    cmac.profiles_supported = lambda: cmac.profiles

    def make_view(frame, profile_path=None):
        if profile_path == "/refused":
            raise RuntimeError("the engine refused the profile store")
        view = _Web().initWithFrame_(frame)
        view.store = profile_path
        made.append(view)
        return view

    cmac.make_view = make_view
    mw = types.ModuleType("fused_render.mac_window")
    mw.opened_external = []
    mw._open_external = mw.opened_external.append

    for name, mod in (("objc", objc), ("AppKit", appkit), ("Foundation", foundation),
                      ("Quartz", quartz), ("PyObjCTools", tools),
                      ("PyObjCTools.AppHelper", helper), ("fused_render.chromium.mac", cmac),
                      ("fused_render.mac_window", mw)):
        monkeypatch.setitem(sys.modules, name, mod)
    import fused_render.chromium as pkg

    monkeypatch.setattr(pkg, "mac", cmac, raising=False)
    monkeypatch.delitem(sys.modules, "fused_render.browser_views", raising=False)
    import fused_render.browser_views as bv

    bv = importlib.reload(bv)
    monkeypatch.setitem(sys.modules, "fused_render.browser_views", bv)
    monkeypatch.setattr(bv, "_switch_on", lambda: True)   # Browser on; off: test_browser_off.py
    # A recogniser that runs here, known at once (never this machine's own, D1810).
    monkeypatch.setattr(bv.bc, "recogniser_runs", lambda then=None: True)
    monkeypatch.setattr("fused_render.browser_drive.available", lambda: "not in the app")

    ns = _NSWindow()
    host = _View().initWithFrame_(_Rect(0, 0, 1280, 840))
    host.win = ns
    ns.content = host
    host.scripts = []
    host.evaluateJavaScript_completionHandler_ = lambda script, _done: host.scripts.append(script)
    host_widget = _Widget()
    host.addSubview_(host_widget)
    window_delegate = types.SimpleNamespace()
    window = types.SimpleNamespace(ns=ns, webview=host, delegate=window_delegate, synced=0,
                                   workspace_host=True)
    window.sync_nav_buttons = lambda: setattr(window, "synced", window.synced + 1)
    manager = types.SimpleNamespace(port=PORT)
    views = bv.BrowserViews(manager, window)

    def events(kind=None):
        out = []
        for script in host.scripts:
            payload = script[script.index("{detail:") + len("{detail:"):-len("}));")]
            detail = json.loads(payload)
            if kind is None or detail["type"] == kind:
                out.append(detail)
        return out

    def flush():
        while queue.soon:
            fn, args = queue.soon.pop(0)
            fn(*args)

    def post(**msg):
        views.message(json.dumps(msg))

    def sync(*specs):
        post(op="sync", dpr=2, views=[dict({"rect": [200, 36, 800, 600], "holes": [],
                                            "block": False, "dim": None, "url": None}, **s)
                                      for s in specs])

    def press(vid, kind=1):
        """The reader presses a mouse button (1 left, 3 right) in web view `vid`."""
        entry = views._views[vid]
        host.hitTest_ = lambda point: entry.view
        take = monitors[0]
        event = types.SimpleNamespace(
            type=lambda: kind, window=lambda: types.SimpleNamespace(windowNumber=lambda: 7),
            locationInWindow=lambda: types.SimpleNamespace(x=600, y=400))
        assert take(event) is event           # never kept from where it was going

    return types.SimpleNamespace(
        press=press,
        bv=bv, views=views, window=window, ns=ns, host=host, host_widget=host_widget,
        made=made, events=events, flush=flush, post=post, sync=sync, queue=queue, cmac=cmac,
        alerts=alerts, menu=menu, monitors=monitors, mw=mw, monkeypatch=monkeypatch)


CAPS = {"drive": False, "listen": True, "perm": True, "media": True, "share": True}


def _hello(env, keys=("meta+t", "meta+w")):
    env.post(op="hello", v=1, keys=list(keys))


# ---- hello / bye ----------------------------------------------------------------

def test_nothing_happens_before_hello(env):
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.post(op="external", url="https://example.com/")
    assert env.made == [] and env.mw.opened_external == [] and env.views.open_tab("https://x.example/") is False


def test_hello_turns_the_window_on_and_answers(env):
    _hello(env)
    assert env.views.enabled and env.events() == [
        {"type": "hello", "v": bp.PROTOCOL_VERSION, "profiles": False, "pick": True, "caps": CAPS}]
    assert len(env.monitors) == 1
    _hello(env)  # a reload: one monitor for the process, ever
    assert len(env.monitors) == 1


def test_hello_says_again_when_the_recognisers_answer_changes(env):
    """The recogniser is asked off the main thread (D1810): the last word
    goes at once, a different fresh one in a second hello, and an answer for
    a document that is gone in none."""
    asked = []
    env.monkeypatch.setattr(env.bv.bc, "recogniser_runs", lambda then=None: asked.append(then) or False)
    env.monkeypatch.setattr("fused_render.browser_drive.available", lambda: None)
    _hello(env)
    assert [e["caps"] for e in env.events("hello")] == [{**CAPS, "drive": True, "listen": False}]
    asked[0](True)
    env.flush()
    assert [e["caps"]["listen"] for e in env.events("hello")] == [False, True]
    asked[0](True)      # nothing new
    env.flush()
    _hello(env)
    asked[0](True)      # the earlier document's
    env.post(op="bye")
    asked[1](True)      # the window has none
    env.flush()
    assert len(env.events("hello")) == 3


def test_a_new_host_document_starts_from_no_views(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    _hello(env)
    assert "closeBrowser" in web.calls and env.views.active() is None
    env.post(op="bye")
    assert env.views.enabled is False and env.views.open_tab("https://x.example/") is False


# ---- sync -----------------------------------------------------------------------

def test_sync_makes_places_hides_and_closes(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://github.com/login"})
    web = env.made[0]
    box = web.superview()
    assert web.loads == ["https://github.com/login"] and box.superview() is env.host
    assert box.frame.tuple() == (200, 36, 800, 600) and not box.isHidden()
    assert web.observed == {"title", "URL", "canGoBack", "canGoForward", "isLoading"}
    assert env.views.active() is web

    # The same view again: moved, never loaded twice (the url is the create's).
    env.sync({"id": "w1", "url": "https://other.example/", "rect": [300, 36, 700, 600]})
    assert len(env.made) == 1 and web.loads == ["https://github.com/login"]
    assert box.frame.tuple() == (300, 36, 700, 600)

    env.sync({"id": "w1", "rect": None})          # its tab is not the shown one
    assert box.isHidden() and env.views.active() is None and "closeBrowser" not in web.calls

    env.sync()                                    # its tab closed
    assert "closeBrowser" in web.calls and web.observed == set() and web.delegate is None


def test_a_view_a_chat_uses_stays_awake_backstage_out_of_sight(env):
    """D1745: a background view a chat's tools use is never hidden for that
    stretch (a hidden view's renderer is backgrounded and starves): it stays
    in the window, transparent and blind to the pointer, in the slot's place;
    it never counts as shown; once the stretch ends it is hidden again."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://a.example/"}, {"id": "w2", "url": "https://b.example/", "rect": None})
    shown, back = (env.views._views[v] for v in ("w1", "w2"))
    assert back.clip.isHidden()
    env.views.keep_awake("w2", True)
    assert not back.clip.isHidden() and back.clip.alphaValue() == 0.0 and back.backstage
    assert back.clip.frame.tuple() == shown.clip.frame.tuple()
    assert back.clip.hitTest_(types.SimpleNamespace(x=500, y=300)) is None
    assert env.views.shown_id() == "w1" and env.views.active() is shown.view
    assert env.views.view_state("w2")["shown"] is False
    env.sync({"id": "w1", "url": "https://a.example/"}, {"id": "w2", "rect": None})   # still in the background
    assert back.backstage and not back.clip.isHidden()
    env.sync({"id": "w1", "rect": None}, {"id": "w2"})                                 # the person shows it
    assert not back.backstage and back.clip.alphaValue() == 1.0 and env.views.shown_id() == "w2"
    env.sync({"id": "w1"}, {"id": "w2", "rect": None})                                 # and leaves it again
    assert back.backstage and shown.clip.alphaValue() == 1.0
    env.views.keep_awake("w2", False)
    assert back.clip.isHidden() and not back.backstage and back.clip.alphaValue() == 1.0
    env.views.keep_awake("w1", True)                                                   # a shown view: untouched
    env.views.keep_awake("w1", False)
    assert not shown.clip.isHidden() and shown.clip.alphaValue() == 1.0


def test_tab_list_and_show_view(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://a.example/", "profile": None},
             {"id": "w2", "url": "https://b.example/", "rect": None})
    rows = env.views.tab_list()
    assert [(r["vid"], r["shown"]) for r in rows] == [("w1", True), ("w2", False)]
    assert env.views.show_view("w2") is True and env.views.show_view("nope") is False


def test_the_shown_view_remembers_the_address_asked_of_it(env):
    """A view starts asynchronously: until it says where it is, the window's
    Copy URL / Open in Browser mean the address it was asked to load."""
    _hello(env)
    assert env.views.active_url() is None
    env.sync({"id": "w1", "url": "https://github.com/login"})
    assert env.views.active_url() == "https://github.com/login"
    env.post(op="nav", id="w1", do="load", url="http://localhost:5173/")   # a typed address
    assert env.views.active_url() == "http://localhost:5173/"
    env.sync({"id": "w1", "rect": None})          # not the shown one: no address of the window's
    assert env.views.active_url() is None


def test_a_view_leaves_the_window_before_its_browser_closes(env):
    """CEF's standard close sends performClose: to the window its view is in:
    closed while still inside, a tab's view would take the whole window."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.sync()
    assert env.made[0].closed_in_window is False


def test_holes_mask_the_box_and_give_up_the_pointer(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/",
              "holes": [[180, 120, 260, 180, 12], [420, 30, 200, 240, 8]]})
    box = env.made[0].superview()
    mask = box.layer().mask
    assert mask.rule == "even-odd"
    # One path: the box, then the UNION of the holes (two overlapping holes
    # added one by one would paint the page back where they overlap).
    assert mask.path[0] == ("rect", (0, 0, 800, 600))
    assert mask.path[1] == ("path", ("union", ("hole", (-20, 84, 260, 180), 12), ("hole", (220, -6, 200, 240), 8)))
    at = lambda x, y: box.hitTest_(types.SimpleNamespace(x=x, y=y))  # noqa: E731 — window coords
    assert at(250, 200) is None            # on the card
    assert at(900, 500) is box             # on the page

    env.sync({"id": "w1", "block": True, "dim": [0, 0, 0, 0.5]})    # a modal's scrim
    assert at(900, 500) is None and box.layer().mask is None
    dim = [v for v in box.subviews() if isinstance(v, env.bv._BrowserDim)][0]
    assert not dim.isHidden() and dim.layer().background == (0, 0, 0, 0.5)
    env.sync({"id": "w1"})
    assert dim.isHidden() and at(900, 500) is box


def test_nav_and_the_other_ops(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    for do in ("back", "forward", "reload", "stop"):
        env.post(op="nav", id="w1", do=do)
    env.post(op="nav", id="w1", do="load", url="http://localhost:3000/")
    env.post(op="nav", id="nope", do="reload")
    env.post(op="nav", id="w1", do="load", url="file:///etc/passwd")
    assert web.calls == ["goBack", "goForward", "reload", "stopLoading"]
    assert web.loads == ["https://example.com/", "http://localhost:3000/"]
    env.post(op="devtools", id="w1")
    env.post(op="external", url="https://example.org/")
    env.post(op="external", url="fused-render://relaunch")
    assert web.calls[-1] == "showDevTools" and env.mw.opened_external == ["https://example.org/"]



def test_a_picture_is_always_answered(env):
    """`shot` (D1708): the view's picture over DevTools, or `data` None — no
    such view, or an engine without DevTools — so the page never waits."""
    import fused_render.canvas_layout_shot_mac as shot_mac

    env.monkeypatch.setattr(shot_mac, "_register_metadata", lambda: None)
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    env.post(op="shot", id="nope", n=1)
    web.respondsToSelector_ = lambda sel: False
    env.post(op="shot", id="w1", n=2)
    asked = []
    web.respondsToSelector_ = lambda sel: sel == shot_mac.DEVTOOLS_SEL
    web.callDevToolsMethod_paramsJSON_completionHandler_ = (
        lambda method, params, done: asked.append((method, json.loads(params), done)))
    env.post(op="shot", id="w1", n=3)
    assert [a[:2] for a in asked] == [("Page.captureScreenshot", {"format": "png"})]
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\0" * 8).decode()
    asked[0][2](json.dumps({"data": png}), None)
    assert [(e["n"], e["data"]) for e in env.events("shot")] == [
        (1, None), (2, None), (3, "data:image/png;base64," + png)]


def test_zoom_steps_the_web_page_but_never_the_apps_own_host(env):
    """⌘+ / ⌘− (BT-12): one step of the engine's page zoom. Chromium keeps
    the level per host, so a page on the app's own host is not zoomed (the
    app's pages would zoom with it); an engine without zoom does nothing."""
    env.host.URL = lambda: types.SimpleNamespace(absoluteString=lambda: f"http://127.0.0.1:{PORT}/browser")
    _hello(env)
    env.sync({"id": "w1", "url": "http://localhost:3000/"})
    web = env.made[0]
    web.respondsToSelector_ = lambda sel: sel in (b"zoomIn", b"zoomOut")
    web.zoomIn = lambda: web.calls.append("zoomIn")
    web.zoomOut = lambda: web.calls.append("zoomOut")
    env.post(op="nav", id="w1", do="zoom_in")
    env.post(op="nav", id="w1", do="zoom_out")
    web.url = "http://127.0.0.1:8000/"
    env.post(op="nav", id="w1", do="zoom_in")
    web.url = "https://example.com/"
    web.respondsToSelector_ = lambda sel: False
    env.post(op="nav", id="w1", do="zoom_in")
    assert web.calls == ["zoomIn", "zoomOut"]


def test_the_menus_zoom_acts_on_the_web_page_with_the_keyboard_and_says_if_it_did(env):
    """View → Zoom In / Zoom Out (BT-12): the menu sees a press only after the
    web page let it through; it zooms the view with the keyboard and answers
    False — nothing done, the item greyed — when none has it or it cannot
    zoom (the app's own host, an engine without zoom). The monitor never
    takes ⌘+ / ⌘−: the web page sees them first."""
    env.host.URL = lambda: types.SimpleNamespace(absoluteString=lambda: f"http://127.0.0.1:{PORT}/browser")
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.up()
    web.url = "https://example.com/"
    web.respondsToSelector_ = lambda sel: sel in (b"zoomIn", b"zoomOut")
    web.zoomIn = lambda: web.calls.append("zoomIn")
    web.zoomOut = lambda: web.calls.append("zoomOut")
    take = env.monitors[0]
    env.ns.responder = env.host_widget                       # the shell has the keyboard
    assert env.views.zoom_keyboard_view(1) is False and "zoomIn" not in web.calls
    env.ns.responder = web.subviews()[0]                     # the web page has it
    assert take(_key(env, "=")) is not None and take(_key(env, "-")) is not None
    assert env.views.zoom_keyboard_view(1, dry=True) is True and "zoomIn" not in web.calls
    assert env.views.zoom_keyboard_view(1) is True and env.views.zoom_keyboard_view(-1) is True
    assert web.calls[-2:] == ["zoomIn", "zoomOut"]
    web.url = f"http://127.0.0.1:{PORT}/"                    # the app's own host
    assert env.views.zoom_keyboard_view(1) is False
    web.url = "https://example.com/"
    web.respondsToSelector_ = lambda sel: False              # an engine without zoom
    assert env.views.zoom_keyboard_view(1) is False
    assert web.calls[-2:] == ["zoomIn", "zoomOut"]


# ---- what a view reports ---------------------------------------------------------

def test_state_is_sent_once_per_turn_and_only_when_it_changes(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.url, web.title_, web.loading = "https://example.com/", "Example", True
    for _ in range(4):                      # four KVO keys in one turn
        env.views.view_changed("w1")
    env.flush()
    assert env.events("state") == [{"type": "state", "id": "w1", "url": "https://example.com/",
                                    "title": "Example", "loading": True, "back": False, "forward": False}]
    # The page is asked for its icon as soon as the view is on its address,
    # not when its last image has arrived.
    # …and for a video it cannot play (the media probe).
    assert web.scripts == [bp.FAVICON_SCRIPT, bp.MEDIA_SCRIPT]
    env.views.view_changed("w1")
    env.flush()
    assert len(env.events("state")) == 1 and len(web.scripts) == 2    # nothing changed
    web.loading = False
    env.views.view_changed("w1")
    env.flush()
    assert len(env.events("state")) == 2 and len(web.scripts) == 4    # …and once more, loaded
    web.url, web.loading = "https://example.com/next", True
    env.views.view_changed("w1")
    env.flush()
    assert len(web.scripts) == 6


def test_a_web_page_can_only_report_its_icon(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    for _ in range(2):      # told twice (the two probes), sent on once
        d.chromiumView_didReceiveScriptMessage_body_(web, bp.HANDLER_NAME, json.dumps({"favicon": "https://example.com/i.png"}))
    assert env.events("icon") == [{"type": "icon", "id": "w1", "href": "https://example.com/i.png"}]
    before = len(env.host.scripts)
    for name, body in ((bp.HANDLER_NAME, json.dumps({"op": "bye"})),
                       (bp.HANDLER_NAME, json.dumps({"op": "external", "url": "https://evil.example/"})),
                       ("fusedWorkspace", "open:/home"), ("fusedTheme", "dark"),
                       (bp.HANDLER_NAME, {"favicon": "https://example.com/i.png"})):
        d.chromiumView_didReceiveScriptMessage_body_(web, name, body)
    assert len(env.host.scripts) == before and env.views.enabled and env.mw.opened_external == []


def test_a_video_that_cannot_play_is_told_once_per_address(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    web.url = "https://example.com/watch"
    env.views.view_changed("w1")
    env.flush()
    for _ in range(3):
        d.chromiumView_didReceiveScriptMessage_body_(web, bp.HANDLER_NAME, json.dumps({"media": "unsupported"}))
    assert env.events("media") == [{"type": "media", "id": "w1"}]
    web.url = "https://example.com/next"                    # another address: told afresh
    env.views.view_changed("w1")
    env.flush()
    d.chromiumView_didReceiveScriptMessage_body_(web, bp.HANDLER_NAME, json.dumps({"media": "unsupported"}))
    assert len(env.events("media")) == 2


def test_failures_crashes_and_closes_reach_the_host(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.views.view_failed("w1", bp.ERR_ABORTED, "https://example.com/", "ERR_ABORTED")
    env.views.view_failed("w1", -105, "https://nope.example/", "ERR_NAME_NOT_RESOLVED")
    env.views.view_crashed("w1")
    env.views.view_wants_close("w1")
    assert [e["type"] for e in env.events()[1:]] == ["fail", "crash", "close"]
    assert env.events("fail")[0]["code"] == -105


def _action(url, main=True, target=True, download=False, flags=0, button=0, gesture=True):
    return types.SimpleNamespace(
        URL=lambda: types.SimpleNamespace(absoluteString=lambda: url), isMainFrame=lambda: main,
        hasTargetFrame=lambda: target, isDownload=lambda: download, modifierFlags=lambda: flags,
        buttonNumber=lambda: button, isUserGesture=lambda: gesture)


def test_a_web_views_navigations(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    decide = lambda *a, **k: d.chromiumView_decidePolicyForNavigationAction_(web, _action(*a, **k))  # noqa: E731
    assert decide("https://github.com/") == 0                       # allow
    assert decide("https://x.example/a.zip", download=True) == 2    # download
    assert decide("file:///etc/passwd") == 1                        # refused
    env.press("w1")
    assert decide("https://example.org/", flags=CMD) == 1           # ⌘-click: a tab instead
    assert env.events("open") == [{"type": "open", "url": "https://example.org/", "view": None,
                                   "from": "w1", "profile": None}]
    # The question for another app's link is asked on a turn of its own,
    # never inside the engine's callback.
    env.alerts.answer = 1001                                        # Cancel
    assert decide("mailto:a@b.c") == 1 and env.alerts.shown == []
    env.flush()
    assert len(env.alerts.shown) == 1 and env.mw.opened_external == []
    env.alerts.answer = 1000                                        # Open
    assert decide("mailto:a@b.c") == 1
    env.flush()
    assert env.mw.opened_external == ["mailto:a@b.c"] and len(env.alerts.shown) == 2


# ---- popups ----------------------------------------------------------------------

def test_a_popup_gets_its_view_at_once_and_a_tab_adopts_it(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    opener = env.made[0].delegate
    env.press("w1")
    view = opener.chromiumView_createViewForPopupWithURL_(
        env.made[0], types.SimpleNamespace(absoluteString=lambda: "https://accounts.example/oauth"))
    assert view is env.made[1] and view.loads == []          # the engine loads it, with its opener
    assert view.superview().isHidden()
    assert env.events("open") == [{"type": "open", "url": "https://accounts.example/oauth",
                                   "view": "p1", "from": "w1", "profile": None}]
    # A sync that does not name it yet does not close it…
    env.sync({"id": "w1"})
    assert "closeBrowser" not in view.calls
    # …the tab's page adopts it by id…
    env.sync({"id": "w1", "rect": None}, {"id": "p1"})
    assert not view.superview().isHidden() and env.views.active() is view
    # …and from then on it lives and dies like any other view.
    env.sync({"id": "w1"})
    assert "closeBrowser" in view.calls


def test_a_page_opens_a_tab_only_after_a_press_and_once_per_press(env):
    """The engine has no popup blocker and its popup door no "user gesture"
    flag: a page calling window.open from a timer would open browsers
    without end."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    assert env.views.popup("w1", "https://ads.example/1") is None       # nobody pressed anything
    assert env.views.open_tab("https://ads.example/2", "w1") is False
    env.press("w1")
    assert env.views.popup("w1", "https://ok.example/") is not None
    assert env.views.popup("w1", "https://ads.example/3") is None       # the press is spent
    env.press("w1", kind=3)                                              # a right-click: its menu's item
    assert env.views.open_tab("https://ok.example/link", "w1") is True
    assert env.views.open_tab("https://ads.example/4", "w1") is False
    assert [e["url"] for e in env.events("open")] == ["https://ok.example/", "https://ok.example/link"]
    # The app's own links need no press: they are the reader's.
    assert env.views.open_tab("https://github.com/x") is True


def test_popups_waiting_for_a_tab_are_few(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    made = 0
    for i in range(env.bv.MAX_WAITING_POPUPS + 3):
        env.press("w1")
        made += env.views.popup("w1", f"https://x.example/{i}") is not None
    assert made == env.bv.MAX_WAITING_POPUPS


def test_a_popup_that_is_gone_is_never_made_again(env):
    """It closed itself before its tab was ready: a sync naming it must not
    load the page again without its opener. The tab is told to close."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.press("w1")
    view = env.views.popup("w1", "https://accounts.example/oauth")
    env.views.view_wants_close("p1")                      # window.close() at once
    assert "closeBrowser" in view.calls
    before = len(env.made)
    env.sync({"id": "w1"}, {"id": "p1", "url": "https://accounts.example/oauth"})
    assert len(env.made) == before
    assert env.events("close") == [{"type": "close", "id": "p1"}, {"type": "close", "id": "p1"}]


def test_a_popup_nobody_adopts_is_closed(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    clock = [1000.0]
    env.monkeypatch.setattr(env.bv.time, "monotonic", lambda: clock[0])
    env.press("w1")
    view = env.views.popup("w1", "https://ads.example/")
    clock[0] += env.bv.ADOPT_TTL_S + 5
    for _delay, fn, args in env.queue.later:
        fn(*args)
    assert "closeBrowser" in view.calls
    env.press("w1")
    assert env.views.popup("w1", "javascript:alert(1)") is None


# ---- keys ------------------------------------------------------------------------

def _key(env, chars, flags=CMD, repeat=False, number=7):
    return types.SimpleNamespace(
        type=lambda: 10,   # NSEventTypeKeyDown
        window=lambda: types.SimpleNamespace(windowNumber=lambda: number),
        charactersIgnoringModifiers=lambda: chars, modifierFlags=lambda: flags,
        isARepeat=lambda: repeat)


def test_the_hosts_keys_are_taken_only_from_a_web_view(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.up()
    take = env.monitors[0]
    env.ns.responder = env.host_widget                       # the shell has the keyboard
    assert take(_key(env, "t")) is not None                  # → the press goes on as ever
    env.ns.responder = web.subviews()[0]                     # the web page has it
    assert take(_key(env, "t")) is None                      # → taken
    assert env.events("key") == [{"type": "key", "n": 1, "combo": "meta+t"}]
    assert take(_key(env, "c")) is not None                  # not a combo the host named
    assert take(_key(env, "t", flags=0)) is not None         # a plain letter
    assert take(_key(env, "t", number=9)) is not None        # another window's press
    assert take(_key(env, "t", repeat=True)) is None and len(env.events("key")) == 1


def test_an_unused_key_falls_to_the_menu_and_an_unanswered_one_is_let_go(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.up()
    env.ns.responder = web.subviews()[0]
    take = env.monitors[0]
    used, unused, silent = _key(env, "t"), _key(env, "w"), _key(env, "w")
    take(used), take(unused), take(silent)
    env.post(op="key", n=1, handled=True)
    env.post(op="key", n=2, handled=False)                   # ⌘W with one tab left
    assert env.menu.performed == [unused]
    # The host never answered n=3 (busy for seconds): no default — a late ⌘W
    # must not close the window while the host also closes the tab.
    for _delay, fn, args in env.queue.later:
        fn(*args)
    assert env.menu.performed == [unused] and env.views._pending_keys == {}


# ---- the keyboard ------------------------------------------------------------------

def test_focus_waits_for_the_views_browser(env):
    _hello(env)
    env.ns.responder = env.host_widget
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    env.post(op="focus", id="w1")                            # asked before the browser is up
    assert env.ns.responder is env.host_widget
    web.up()
    env.views.view_changed("w1")
    env.flush()
    assert env.ns.responder is web.subviews()[0]
    env.post(op="focus", id=None)
    assert env.ns.responder is env.host_widget


def test_a_view_that_takes_the_keyboard_by_itself_gives_it_back(env):
    _hello(env)
    env.ns.responder = env.host_widget
    env.sync({"id": "w1", "url": "https://example.com/", "rect": None})   # a tab in the background
    web = env.made[0]
    web.up()
    env.ns.responder = web.subviews()[0]                     # the framework's own doing
    env.views.view_changed("w1")
    env.flush()
    assert env.ns.responder is env.host_widget


def test_closing_the_view_with_the_keyboard_hands_it_to_the_shell(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.up()
    env.post(op="focus", id="w1")
    assert env.ns.responder is web.subviews()[0]
    env.sync()
    assert env.ns.responder is env.host_widget


# ---- prompts -----------------------------------------------------------------------

def _gate(env, refused=()):
    """macOS's own camera / microphone gate, stood in: ``refused`` kinds are
    refused, the rest granted (never the real TCC)."""
    from fused_render import browser_media_access as bma

    env.monkeypatch.setattr(bma, "status", lambda kind: "denied" if kind in refused else "granted")
    opened = []
    env.mw._open_external = opened.append
    return opened


def _ask(env, kinds, origin, vid=None):
    """One permission request; its answers so far (the engine waits)."""
    got = []
    env.views.request_permissions(kinds, origin, vid, got.append)
    return got


def _answer_sheets(env, response):
    sheets, env.alerts.sheets = env.alerts.sheets, []
    for _text, handler in sheets:
        handler(response)


def test_a_permission_request_waits_for_the_answer_no_try_again(env):
    _hello(env)
    _gate(env)
    # getUserMedia({video, audio}): ONE question for both, on the next turn
    # (never inside the engine's callback), and the page's request waits.
    first = _ask(env, ["microphone", "camera"], "https://meet.example.com/")
    second = _ask(env, ["camera", "microphone"], "https://meet.example.com/room")
    assert first == [] and second == [] and env.alerts.shown == []
    env.flush()
    assert env.alerts.shown == ["meet.example.com wants to use your camera and microphone"]
    _answer_sheets(env, 1000)
    assert first == [True] and second == [True]
    # Remembered: the next request is answered at once, unasked.
    assert _ask(env, ["camera"], "https://meet.example.com/") == [True]
    env.flush()
    assert len(env.alerts.shown) == 1
    # Another origin of the same host is another site; a no is final for
    # the window, and never written down.
    other = _ask(env, ["camera"], "http://meet.example.com/")
    env.flush()
    _answer_sheets(env, 1001)
    assert other == [False]
    assert _ask(env, ["camera"], "http://meet.example.com/") == [False]
    assert _ask(env, ["notifications"], "https://meet.example.com/") == [False]   # never asked
    env.flush()
    assert len(env.alerts.shown) == 2


def test_a_yes_and_a_no_are_remembered_across_windows(env):
    _hello(env)
    _gate(env)
    got = _ask(env, ["camera"], "https://meet.example.com/")
    env.flush()
    _answer_sheets(env, 1000)
    assert got == [True]
    nope = _ask(env, ["microphone"], "https://talk.example.com/")
    env.flush()
    _answer_sheets(env, 1001)
    assert nope == [False]
    # A new window (its own BrowserViews) knows both (D1788: the bar's site
    # permissions control takes a no back), and asks nothing.
    other = env.bv.BrowserViews(env.views.manager, env.window)
    got = []
    other.request_permissions(["camera"], "https://meet.example.com/x", None, got.append)
    other.request_permissions(["microphone"], "https://talk.example.com/", None, got.append)
    env.flush()
    assert got == [True, False] and env.alerts.sheets == []
    from fused_render.shell import browser_site_permissions as sp

    assert sp.state(None, "https://talk.example.com:443", "microphone") == "block"


def test_macos_refusing_the_camera_is_explained_once_with_the_way_to_settings(env):
    _hello(env)
    opened = _gate(env, refused=("camera",))
    got = _ask(env, ["microphone", "camera"], "https://meet.example.com/")
    env.flush()
    _answer_sheets(env, 1000)
    assert got == [False]
    assert env.alerts.shown[-1] == "Fused Render can’t use your camera"
    _answer_sheets(env, 1000)
    assert opened == ["x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"]
    # The page retrying: still no, and no second panel in this window.
    assert _ask(env, ["camera"], "https://meet.example.com/") == [False]
    assert env.alerts.sheets == []


def test_macos_is_asked_only_after_the_readers_yes(env):
    from fused_render import browser_media_access as bma

    _hello(env)
    asked = []
    env.monkeypatch.setattr(bma, "status", lambda kind: "ask")
    env.monkeypatch.setattr(bma, "_request", lambda kind, answer: (asked.append(kind), answer(True)))
    env.monkeypatch.setattr(bma, "_main", lambda fn, *a: fn(*a))
    got = _ask(env, ["microphone", "camera"], "https://meet.example.com/")
    env.flush()
    assert asked == []
    _answer_sheets(env, 1000)
    assert asked == ["microphone", "camera"] and got == [True]


def test_an_old_engine_still_gets_an_answer_at_once(env):
    _hello(env)
    _gate(env)
    allow = env.views.allow_permission
    assert allow("camera", "https://meet.example.com/") is False
    env.flush()
    _answer_sheets(env, 1000)
    assert allow("camera", "https://meet.example.com/") is True


def test_a_download_needs_a_press_or_is_the_pages_one_free_one(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    env.window.delegate.chromiumView_destinationForDownloadWithSuggestedFilename_URL_ = \
        lambda view, name, url: "/Users/x/Downloads/" + name
    save = lambda: d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(web, "a.zip", None)  # noqa: E731
    assert save() == "/Users/x/Downloads/a.zip"     # one per page nobody pressed for
    assert save() is None and save() is None        # …and no more
    env.press("w1")
    assert save() == "/Users/x/Downloads/a.zip"     # pressed for
    web.url, web.loading = "https://example.com/next", True
    env.views.view_changed("w1")
    env.flush()
    clock = env.bv.time.monotonic() + 60
    env.monkeypatch.setattr(env.bv.time, "monotonic", lambda: clock)
    assert save() is not None and save() is None    # a new page: its one again


def test_a_page_can_be_told_to_stop_its_dialogs(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    web.url = "https://example.com/"
    d.chromiumView_runJavaScriptAlert_(web, "one")
    assert env.alerts.shown == ["example.com says"] and env.alerts.offered == [False]
    env.alerts.tick_stop = True                     # the second offers to stop them; the reader ticks it
    assert d.chromiumView_runJavaScriptConfirm_(web, "two") is True
    assert env.alerts.offered == [False, True]
    d.chromiumView_runJavaScriptAlert_(web, "three")
    assert d.chromiumView_runJavaScriptConfirm_(web, "four") is False
    assert d.chromiumView_runJavaScriptPrompt_defaultText_(web, "five", "") is None
    assert len(env.alerts.shown) == 2               # nothing more was shown
    # Another page of the view may speak again.
    env.alerts.tick_stop = False
    web.url, web.loading = "https://example.com/other", True
    env.views.view_changed("w1")
    env.flush()
    d.chromiumView_runJavaScriptAlert_(web, "six")
    assert len(env.alerts.shown) == 3


def test_a_page_cannot_flood_the_shell_with_icons_nor_point_it_at_the_app(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate
    post = lambda href: d.chromiumView_didReceiveScriptMessage_body_(  # noqa: E731
        web, bp.HANDLER_NAME, json.dumps({"favicon": href}))
    post(f"http://127.0.0.1:{PORT}/api/fs/raw?path=/etc/hosts")          # the app's own server
    post(f"http://localhost:{PORT}/favicon.ico")
    assert env.events("icon") == []
    for i in range(env.bv.ICON_REPORTS + 6):
        post(f"https://example.com/i{i}.png")
    assert len(env.events("icon")) == env.bv.ICON_REPORTS


def test_a_callback_that_raises_answers_no(env):
    """A Python exception inside a delegate callback would unwind through
    the engine's C++ as an Objective-C exception."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web, d = env.made[0], env.made[0].delegate

    def boom(*a, **k):
        raise RuntimeError("boom")

    env.views.popup = boom
    env.views.allow_permission = boom
    env.views.view_failed = boom
    env.views.download_allowed = boom
    assert d.chromiumView_createViewForPopupWithURL_(web, None) is None
    assert d.chromiumView_allowPermission_forOrigin_(web, "camera", None) is False
    assert d.chromiumView_didFailNavigationWithCode_URL_description_(web, -105, None, "x") is None
    assert d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(web, "a", None) is None
    broken = types.SimpleNamespace(URL=boom)
    assert d.chromiumView_decidePolicyForNavigationAction_(web, broken) == 1      # cancelled


def test_focus_asked_before_the_view_exists_is_given_when_it_does(env):
    """A new tab's page asks for the keyboard as it mounts — a frame before
    the sync that makes its view."""
    _hello(env)
    env.ns.responder = env.host_widget
    env.post(op="focus", id="w1")
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    assert env.ns.responder is env.host_widget
    web.up()
    env.views.view_changed("w1")
    env.flush()
    assert env.ns.responder is web.subviews()[0]


def test_hiding_the_view_with_the_keyboard_hands_it_to_the_shell(env):
    """AppKit gives a hidden view's keyboard to nobody: ⌘W would then close
    the window instead of the tab (a page that failed to load hides its
    view while it had the keyboard)."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    web.up()
    env.post(op="focus", id="w1")
    assert env.ns.responder is web.subviews()[0]
    env.sync({"id": "w1", "rect": None})
    assert env.ns.responder is env.host_widget
    # A view that did not have it changes nothing.
    env.sync({"id": "w1"})
    env.sync({"id": "w1", "rect": None})
    assert env.ns.responder is env.host_widget


def test_an_adopted_popup_is_told_again_what_it_reported_before_its_tab_existed(env):
    """A popup's view loads at once; its tab's page mounts a moment later.
    The address, title, icon and a failure reported in between went to
    nobody."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.press("w1")
    view = env.views.popup("w1", "https://accounts.example/oauth")
    view.url, view.title_ = "https://accounts.example/oauth", "Sign in"
    env.views.view_changed("p1")
    env.flush()
    env.views.view_icon("p1", "https://accounts.example/i.png")
    env.views.view_failed("p1", -105, "https://accounts.example/oauth", "ERR_NAME_NOT_RESOLVED")
    assert env.events("fail") == []                       # nobody to tell yet
    before = len(env.host.scripts)
    env.sync({"id": "w1", "rect": None}, {"id": "p1"})    # the tab's page adopts it
    env.flush()
    told = [e for e in env.events()[-(len(env.host.scripts) - before):]]
    assert {"type": "state", "id": "p1", "url": "https://accounts.example/oauth", "title": "Sign in",
            "loading": False, "back": False, "forward": False} in told
    assert {"type": "icon", "id": "p1", "href": "https://accounts.example/i.png"} in told
    assert [e["code"] for e in told if e["type"] == "fail"] == [-105]


def test_only_a_workspace_host_may_say_hello(env):
    """An app's own page as a window's top document is no host: its hello
    turns nothing on, and ends what an earlier host of that window had."""
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.window.workspace_host = False
    _hello(env)
    assert env.views.enabled is False and "closeBrowser" in env.made[0].calls
    env.sync({"id": "w2", "url": "https://example.com/"})
    assert len(env.made) == 1 and env.views.open_tab("https://x.example/") is False


def test_a_load_asked_before_the_view_exists_is_its_first_page(env):
    _hello(env)
    env.post(op="nav", id="w1", do="load", url="http://localhost:3000/")
    env.post(op="nav", id="w2", do="load", url="http://localhost:5173/")      # each view its own
    env.sync({"id": "w1", "url": "https://example.com/"}, {"id": "w2", "rect": None})
    assert env.made[0].loads == ["http://localhost:3000/"]
    assert env.made[1].loads == ["http://localhost:5173/"]
    env.post(op="nav", id="w3", do="load", url="http://localhost:1/")
    _hello(env)                                                                # a new document: forgotten
    env.sync({"id": "w3", "url": "https://example.com/"})
    assert env.made[2].loads == ["https://example.com/"]


def test_a_press_is_good_for_one_download(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    env.views._views["w1"].free_download = False
    env.press("w1")
    assert env.views.download_allowed("w1") is True
    assert env.views.download_allowed("w1") is False
    assert env.views.popup("w1", "https://ok.example/") is not None    # the press still opens its tab


def test_a_tab_that_could_not_be_asked_for_is_not_claimed(env):
    _hello(env)
    env.window.webview = None
    assert env.views.open_tab("https://github.com/x") is False



# ---- browser profiles (D1741 / SPEC BT-15) --------------------------------------------------

A, B = "bp_aaaaaaaaaaaa", "bp_bbbbbbbbbbbb"


def _stores(env, on=True):
    """The engine keeps profiles apart (``on``); each id's store is
    `/root/tab-<id>`, the default profile's `/root/tab-default`. Returns the
    ids resolved, in order."""
    import fused_render.chromium as pkg

    env.cmac.profiles = on
    asked = []

    def profile_store(pid):
        asked.append(pid)
        if pid == "bp_000000000bad":
            raise ValueError("no such profile")
        if pid == "bp_00000refused":
            return "/refused"
        return f"/root/tab-{pid or 'default'}"

    env.monkeypatch.setattr(pkg, "profile_store", profile_store)
    from fused_render.shell import browser_profiles

    env.monkeypatch.setattr(browser_profiles, "engine_ready", lambda: True)
    return asked


def test_each_view_lives_in_its_profiles_store(env):
    asked = _stores(env)
    _hello(env)
    assert env.events("hello") == [{"type": "hello", "v": bp.PROTOCOL_VERSION, "profiles": True, "pick": True, "caps": CAPS}]
    env.sync({"id": "w1", "profile": A, "url": "https://a.example/"},
             {"id": "w2", "profile": B}, {"id": "w3"})
    assert [v.store for v in env.made] == ["/root/tab-" + A, "/root/tab-" + B, "/root/tab-default"]
    assert [env.views._views[v].profile for v in ("w1", "w2", "w3")] == [A, B, None]
    # A view's profile is fixed at creation: a later sync naming another
    # one changes nothing (the host makes a new view for a new profile).
    env.sync({"id": "w1", "profile": B}, {"id": "w2", "profile": B}, {"id": "w3"})
    assert len(env.made) == 3 and env.views._views["w1"].profile == A
    assert asked == [A, B, None]


def test_hello_says_profiles_only_with_the_switch_on_and_a_default_profile(env):
    """`hello.profiles` = the engine keeps profiles apart AND the Browser
    tabs switch is on AND a default profile exists (D1741)."""
    from fused_render.shell import browser_profiles

    _stores(env)
    env.monkeypatch.setattr(browser_profiles, "engine_ready", lambda: False)
    _hello(env)
    assert env.events("hello")[0]["profiles"] is False


def test_a_popup_and_a_tab_opened_from_a_page_stay_in_its_profile(env):
    asked = _stores(env)
    _hello(env)
    env.sync({"id": "w1", "profile": A, "url": "https://a.example/"})
    opener = env.made[0].delegate
    env.press("w1")
    popup = opener.chromiumView_createViewForPopupWithURL_(
        env.made[0], types.SimpleNamespace(absoluteString=lambda: "https://login.example/"))
    assert popup is env.made[1] and popup.store == "/root/tab-" + A
    assert env.views._views["p1"].profile == A
    assert asked == [A]          # the popup takes its opener's store, never resolves its own
    env.press("w1")
    assert env.views.open_tab("https://a.example/next", "w1")
    assert [(e["view"], e["profile"]) for e in env.events("open")] == [("p1", A), (None, A)]
    # The app's own page asks for no profile: the default one.
    assert env.views.open_tab("https://b.example/")
    assert env.events("open")[-1]["profile"] is None


def test_a_store_that_cannot_be_had_is_no_view_never_the_global_store(env):
    _stores(env)
    _hello(env)
    env.sync({"id": "w1", "profile": "bp_00000refused"}, {"id": "w2", "profile": "bp_000000000bad"})
    assert env.made == [] and env.views._views == {}


def test_an_engine_without_profiles_puts_every_tab_in_the_global_store(env):
    asked = _stores(env, on=False)
    _hello(env)
    assert env.events("hello")[0]["profiles"] is False
    env.sync({"id": "w1", "profile": A}, {"id": "w2"})
    assert [v.store for v in env.made] == [None, None] and asked == []
    # The tab still says which profile it is: its links open in it.
    assert env.views._views["w1"].profile == A


def test_a_permission_answer_belongs_to_one_profile(env):
    _stores(env)
    _hello(env)
    _gate(env)
    env.sync({"id": "w1", "profile": A}, {"id": "w2", "profile": B})
    site = "https://meet.example.com/"
    got = _ask(env, ["camera"], site, "w1")
    env.flush()
    _answer_sheets(env, 1000)
    assert got == [True]
    # The same site in another profile was never answered: asked again.
    other = _ask(env, ["camera"], site, "w2")
    env.flush()
    _answer_sheets(env, 1001)
    assert other == [False] and len(env.alerts.shown) == 2
    assert _ask(env, ["camera"], site, "w1") == [True]


# ---- quick actions and "Learn from my browsing" (D1748, D1747) -------------------

def _learning(env, on=True):
    """Learning in force (or not) and every filed visit caught."""
    from fused_render import browser_watch as bw

    filed = []
    env.monkeypatch.setattr(env.bv, "learning_on", lambda fresh=False: on() if callable(on) else on)
    env.monkeypatch.setattr(bw, "save_visit", lambda site, steps, first="": filed.append((site, steps, first)) or {})
    env.monkeypatch.setattr(bw, "is_signin", lambda url: False)
    return filed


def test_the_quick_actions_read_the_persons_recent_actions(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://shop.test/"})
    env.views._views["w1"].recent.append({"how": "click", "role": "button", "text": "Add to cart"})
    assert env.views.recent_actions("w1") == [{"how": "click", "role": "button", "text": "Add to cart"}]
    assert env.views.recent_actions("gone") == []


def test_a_click_on_another_site_never_joins_the_held_visit(env):
    filed = _learning(env)
    _hello(env)
    env.sync({"id": "w1", "url": "https://a.test/"})
    entry, web = env.views._views["w1"], env.made[0]
    web.url, web.title_ = "https://a.test/", "A"
    env.views._visit_page(entry, web.url, "A")
    # The chat's tools moved the tab to b.test (no step while they held it).
    web.url, web.title_ = "https://b.test/", "B"
    env.views._visit_step(entry, {"how": "click", "role": "button", "text": "Accept"})
    assert filed[0][0] == "a.test" and all(s["how"] == "nav" for s in filed[0][1])
    assert entry.visit["site"] == "b.test" and entry.visit["steps"][-1]["text"] == "Accept"


def test_a_visit_is_filed_only_while_learning_is_on_now(env):
    state = {"on": True}
    filed = _learning(env, lambda: state["on"])
    _hello(env)
    env.sync({"id": "w1", "url": "https://a.test/"})
    entry, web = env.views._views["w1"], env.made[0]
    web.url = "https://a.test/"
    env.views._visit_page(entry, web.url, "A")
    state["on"] = False  # switched off; the tab closes before the drop reaches it
    env.views._close("w1")
    assert filed == []


def test_a_visit_keeps_no_searched_words_in_its_titles(env):
    filed = _learning(env)
    _hello(env)
    env.sync({"id": "w1", "url": "https://a.test/"})
    entry, web = env.views._views["w1"], env.made[0]
    web.url, web.title_ = "https://a.test/search?q=red+boots", "red boots - A"
    env.views._visit_page(entry, web.url, web.title_)
    env.views._visit_step(entry, {"how": "click", "role": "link", "text": "Boots"})
    env.views._end_visit(entry)
    (_site, steps, first), = filed
    assert first == "… - A" and {s["page"]["title"] for s in steps} == {"… - A"}


def test_the_actions_route_offers_a_chip_from_the_persons_last_click(env):
    import fused_render
    from fused_render import browser_drive as drive
    from fused_render.server.routers import browser_drive as route

    _hello(env)
    env.sync({"id": "w1", "url": "https://shop.test/cart"})
    env.views._views["w1"].recent.append({"how": "click", "role": "button", "text": "Add to cart"})

    class _FakeTab:
        def __init__(self, owner, vid, main):
            pass

        def state(self):
            return {"url": "https://shop.test/cart"}

        def eval(self, _js):
            return {}  # the page probe: no kind of its own

    mp = env.monkeypatch
    mp.setattr(fused_render, "browser_views", env.bv, raising=False)
    mp.setattr(env.bv, "on_screen_tab", lambda: (env.views, "w1"))
    mp.setattr(drive, "available", lambda: "")
    mp.setattr(drive, "_engine_main", lambda: (lambda fn: fn()))
    mp.setattr(drive, "_Tab", _FakeTab)
    mp.setattr(drive, "_expert_notes", lambda site: "")
    out = route.api_browser_actions()
    assert [a["label"] for a in out["actions"]] == ["Check total and delivery"]


# ---- screen sharing (D1785 / SPEC BT-30) --------------------------------------------

def _screen(env, granted=True, request=False, rows=None):
    """macOS's Screen Recording gate and the sources, stood in (never the real
    TCC, never a real window list)."""
    from fused_render import browser_screen_share as bss

    calls = types.SimpleNamespace(requested=0)

    def req():
        calls.requested += 1
        return request
    env.monkeypatch.setattr(bss, "granted", lambda: granted)
    env.monkeypatch.setattr(bss, "request", req)
    env.monkeypatch.setattr(bss, "sources", lambda: list(rows if rows is not None else [
        {"id": "screen:1:0", "kind": "screen", "label": "Entire screen", "pid": None},
        {"id": "window:7:0", "kind": "window", "label": "Keynote — Deck", "pid": 9}]))
    env.monkeypatch.setattr(bss, "menu", lambda rows: types.SimpleNamespace(pick=1))
    env.monkeypatch.setattr(bss, "chosen", lambda popup, rows: rows[popup.pick]["id"])
    opened = []
    env.mw._open_external = opened.append
    calls.opened = opened
    return calls


def _shown_tab(env):
    _hello(env)
    env.post(op="sync", dpr=2, front="w1", views=[{"id": "w1", "url": "https://meet.example.com/abc",
                                                    "rect": [200, 36, 800, 600], "holes": [],
                                                    "block": False, "dim": None}])


def _pick(env, origin="https://meet.example.com", vid="w1"):
    got = []
    env.views.pick_screen(origin, vid, lambda source, error=None: got.append((source, error)))
    return got


def test_a_share_asks_every_time_and_gives_the_chosen_source(env):
    _shown_tab(env)
    _screen(env)
    got = _pick(env)
    assert got == [] and env.alerts.shown == []        # asked on the next turn
    env.flush()
    assert env.alerts.shown == ["meet.example.com wants to share your screen"]
    _answer_sheets(env, 1000)
    assert got == [("window:7:0", None)]
    # Never remembered: the next share asks again; Don't Allow refuses.
    again = _pick(env)
    env.flush()
    assert len(env.alerts.shown) == 2
    _answer_sheets(env, 1001)
    assert again == [(None, None)]
    from fused_render.shell import browser_site_permissions as sp

    assert not sp.allowed(None, "https://meet.example.com", "screen")


def test_only_the_shown_tab_asks_one_question_at_a_time(env):
    _shown_tab(env)
    _screen(env)
    assert _pick(env, vid="w2") == [(None, "NotAllowedError")]          # not the tab on screen
    assert _pick(env, origin="about:blank") == [(None, "NotAllowedError")]
    first = _pick(env)
    assert _pick(env) == [(None, "NotAllowedError")]                      # one up already
    env.flush()
    _answer_sheets(env, 1000)
    assert first == [("window:7:0", None)]


def test_nothing_to_share_is_not_found(env):
    _shown_tab(env)
    _screen(env, rows=[])
    got = _pick(env)
    env.flush()
    assert got == [(None, "NotFoundError")] and env.alerts.shown == []


def test_without_screen_recording_macos_is_asked_only_after_allow(env):
    _shown_tab(env)
    calls = _screen(env, granted=False)
    nope = _pick(env)
    env.flush()
    assert env.alerts.shown == ["meet.example.com wants to share your screen"]
    _answer_sheets(env, 1001)                            # Don't Allow: macOS never asked
    assert nope == [(None, None)] and calls.requested == 0
    # Allow: macOS asked (its own dialog, the first time): the page is
    # refused meanwhile, no panel of ours on top of macOS's.
    got = _pick(env)
    env.flush()
    _answer_sheets(env, 1000)
    assert calls.requested == 1 and got == [(None, "NotAllowedError")]
    assert env.alerts.sheets == []
    # Asked before and still refused: the way to System Settings.
    again = _pick(env)
    env.flush()
    _answer_sheets(env, 1000)
    assert again == [(None, "NotAllowedError")]
    assert env.alerts.shown[-1] == "Fused Render can’t share your screen"
    _answer_sheets(env, 1000)
    assert calls.opened == ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]


def test_granted_meanwhile_goes_on_to_the_choice(env):
    _shown_tab(env)
    _screen(env, granted=False, request=True)
    got = _pick(env)
    env.flush()
    _answer_sheets(env, 1000)                            # Allow → macOS says yes now
    assert env.alerts.shown[-1] == "meet.example.com wants to share your screen"
    _answer_sheets(env, 1000)                            # the choice sheet: Share
    assert got == [("window:7:0", None)]


def test_the_sharing_mark_follows_the_engine(env):
    _shown_tab(env)
    env.views.screen_sharing("w1", True)
    env.views.screen_sharing("nope", True)               # no such view: nothing
    env.views.screen_sharing("w1", False)
    assert env.events("share") == [{"type": "share", "id": "w1", "on": True},
                                   {"type": "share", "id": "w1", "on": False}]


def test_an_older_engine_asking_screen_is_never_remembered(env):
    _hello(env)
    _gate(env)
    got = _ask(env, ["screen"], "https://meet.example.com/")
    env.flush()
    _answer_sheets(env, 1000)
    assert got == [True]
    again = _ask(env, ["screen"], "https://meet.example.com/")
    env.flush()
    assert again == [] and len(env.alerts.sheets) == 1   # asked again


# ---- in use, and the bar's site permissions (D1788 / SPEC BT-31) --------------------

def _meet(env):
    _hello(env)
    _gate(env)
    env.sync({"id": "w1", "url": "https://meet.example.com/abc"})
    env.made[0].url = "https://meet.example.com/abc"
    return env.made[0]


def test_the_in_use_marks_follow_the_engines_capture_state(env):
    _meet(env)
    v = env.views
    v.media_access("w1", False, True)                 # the microphone alone
    v.media_access("w1", False, True)                 # no change: nothing told
    v.media_access("w1", True, True)                  # the camera too
    v.media_access("nope", True, True)                # no such view: nothing
    v.media_access("w1", False, False)
    assert env.events("capture") == [
        {"type": "capture", "id": "w1", "camera": False, "microphone": True},
        {"type": "capture", "id": "w1", "camera": True, "microphone": True},
        {"type": "capture", "id": "w1", "camera": False, "microphone": False}]


def test_a_screen_share_alone_is_no_camera(env):
    _meet(env)
    v = env.views
    _screen(env)
    env.post(op="sync", dpr=2, front="w1", views=[{"id": "w1", "url": "https://meet.example.com/abc",
                                                    "rect": [200, 36, 800, 600], "holes": [],
                                                    "block": False, "dim": None}])
    got = _pick(env, origin="https://meet.example.com/abc")
    env.flush()
    _answer_sheets(env, 1000)
    assert got and got[0][0] == "window:7:0"
    v.media_access("w1", True, True)                  # video = the share, before the page says so
    v.screen_sharing("w1", True)
    assert env.events("capture") == [{"type": "capture", "id": "w1", "camera": False, "microphone": True}]
    # A camera track goes live while sharing: the camera counts too; it
    # ending while the share goes on clears it (the video stays on).
    v.camera_tracks("w1", True)
    assert env.events("capture")[-1] == {"type": "capture", "id": "w1", "camera": True, "microphone": True}
    v.camera_tracks("w1", False)
    assert env.events("capture")[-1] == {"type": "capture", "id": "w1", "camera": False, "microphone": True}
    v.camera_tracks("w1", True)
    v.media_access("w1", False, True)                 # every video ended: no camera, no share
    v.screen_sharing("w1", False)
    assert env.events("capture")[-1] == {"type": "capture", "id": "w1", "camera": False, "microphone": True}


def test_a_remembered_allow_is_pointed_out_once_per_site_per_run(env):
    _meet(env)
    env.monkeypatch.setattr(env.bv, "_HINTED", set())
    first = _ask(env, ["camera", "microphone"], "https://meet.example.com/abc", "w1")
    env.flush()
    assert env.alerts.shown == ["meet.example.com wants to use your camera and microphone"]   # first ask: the sheet
    _answer_sheets(env, 1000)
    assert first == [True] and env.events("perm-hint") == []
    # Another window, the same run: answered unasked, and the bar says so once.
    other = env.bv.BrowserViews(env.views.manager, env.window)
    other._views = env.views._views
    got = []
    other.request_permissions(["camera", "microphone"], "https://meet.example.com/abc", "w1", got.append)
    other.request_permissions(["camera"], "https://meet.example.com/abc", "w1", got.append)
    assert got == [True, True] and env.alerts.sheets == []
    assert env.events("perm-hint") == [{"type": "perm-hint", "id": "w1", "site": "meet.example.com",
                                        "kinds": ["camera", "microphone"]}]


def test_the_bars_control_reads_changes_and_resets_a_sites_answers(env):
    _meet(env)
    from fused_render.shell import browser_site_permissions as sp

    o = "https://meet.example.com:443"
    env.post(op="perm", id="w1", do="get")
    assert env.events("site-perms")[-1] == {
        "type": "site-perms", "id": "w1", "site": "meet.example.com",
        "perms": {"camera": "ask", "microphone": "ask", "geolocation": "ask", "clipboard": "ask"},
        "in_use": {"camera": False, "microphone": False}, "reload": False}
    got = _ask(env, ["microphone"], "https://meet.example.com/abc", "w1")
    env.flush()
    _answer_sheets(env, 1000)
    assert got == [True]
    env.views.media_access("w1", False, True)
    # Allowed → Blocked while the page uses it: kept, the next request
    # refused at once (this window's own yes forgotten), and "Reload to apply".
    env.post(op="perm", id="w1", do="set", kind="microphone", state="block")
    last = env.events("site-perms")[-1]
    assert last["perms"]["microphone"] == "block" and last["reload"] is True and last["in_use"]["microphone"]
    assert sp.state(None, o, "microphone") == "block"
    assert _ask(env, ["microphone"], "https://meet.example.com/abc", "w1") == [False]
    # Ask: the next request shows the sheet again.
    env.post(op="perm", id="w1", do="set", kind="microphone", state="ask")
    again = _ask(env, ["microphone"], "https://meet.example.com/abc", "w1")
    env.flush()
    assert again == [] and env.alerts.shown[-1] == "meet.example.com wants to use your microphone"
    _answer_sheets(env, 1000)
    env.post(op="perm", id="w1", do="set", kind="camera", state="allow")
    env.post(op="perm", id="w1", do="reset")
    assert sp.site(None, o) == {} and env.events("site-perms")[-1]["perms"]["camera"] == "ask"
    # Malformed: dropped whole.
    n = len(env.events("site-perms"))
    env.post(op="perm", id="w1", do="set", kind="screen", state="allow")
    env.post(op="perm", id="w1", do="set", kind="camera", state="always")
    env.post(op="perm", id="w9", do="get")
    assert len(env.events("site-perms")) == n


def test_a_remembered_block_survives_a_restart_and_never_asks(env):
    _meet(env)
    from fused_render.shell import browser_site_permissions as sp

    sp.block(None, "https://meet.example.com:443", ["camera"])
    fresh = env.bv.BrowserViews(env.views.manager, env.window)   # a new run's window
    got = []
    fresh.request_permissions(["camera", "microphone"], "https://meet.example.com/", None, got.append)
    env.flush()
    assert got == [False] and env.alerts.sheets == []


def test_closing_a_view_drops_its_capture_state(env):
    _meet(env)
    env.views.media_access("w1", True, True)
    env.sync()
    assert "w1" not in env.views._capture


def test_a_sheet_closed_without_an_answer_keeps_nothing(env):
    _meet(env)
    from fused_render.shell import browser_site_permissions as sp

    got = _ask(env, ["camera"], "https://meet.example.com/abc", "w1")
    env.flush()
    _answer_sheets(env, -1001)                         # NSModalResponseAbort: its window went
    assert got == [False] and sp.state(None, "https://meet.example.com:443", "camera") == "ask"
    again = _ask(env, ["camera"], "https://meet.example.com/abc", "w1")
    env.flush()
    assert again == [] and len(env.alerts.sheets) == 1   # asked again
    _answer_sheets(env, 1001)                          # the Don't Allow button: kept as Blocked
    assert sp.state(None, "https://meet.example.com:443", "camera") == "block"


def test_the_share_grace_is_worked_out_again_when_it_lapses(env):
    _meet(env)
    _screen(env)
    env.post(op="sync", dpr=2, front="w1", views=[{"id": "w1", "url": "https://meet.example.com/abc",
                                                    "rect": [200, 36, 800, 600], "holes": [],
                                                    "block": False, "dim": None}])
    _pick(env, origin="https://meet.example.com/abc")
    env.flush()
    _answer_sheets(env, 1000)
    env.views.media_access("w1", True, False)           # the page's share never said it is on
    assert env.events("capture") == []                  # within the grace: no camera mark
    later = [(d, fn, a) for d, fn, a in env.queue.later if getattr(fn, "__name__", "") == "_tell_capture_later"]
    assert len(later) == 1 and later[0][0] > 15
    env.views._capture["w1"]["picked_until"] = 0.0      # the grace lapsed
    later[0][1](*later[0][2])
    assert env.events("capture") == [{"type": "capture", "id": "w1", "camera": True, "microphone": False}]


def test_a_page_with_no_web_origin_gets_an_empty_answer(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://meet.example.com/abc"})
    env.made[0].url = "about:blank"
    env.post(op="perm", id="w1", do="get")
    last = env.events("site-perms")[-1]
    assert last["site"] == "" and set(last["perms"].values()) == {"ask"}


def test_browser_off_closes_every_tab_and_refuses_the_next_hello(env):
    _hello(env)
    env.sync({"id": "w1", "url": "https://example.com/"})
    web = env.made[0]
    env.monkeypatch.setattr(env.bv, "_switch_on", lambda: False)
    env.bv.shut_down()
    assert env.views.enabled is False and "closeBrowser" in web.calls
    _hello(env)
    assert env.views.enabled is False
