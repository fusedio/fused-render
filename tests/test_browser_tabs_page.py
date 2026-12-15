"""TabBrowser: the bots' page actions running over CefTransport against a FakeHost."""
from __future__ import annotations

import base64
import threading

import pytest

from fused_render.bots import browser as br
from fused_render.browser_tabs import page
from fused_render.browser_tabs.page import BadUrl, TabBrowser, normalize_url
from tests._browser_tabs_fake import HOLD, FakeHost

TAB = "bt_00000000000a"
FRAME = "TOPFRAME"


class Page:
    """A tiny scripted page: answers the evaluates the actions send, records what was typed/clicked."""

    def __init__(self, fake: FakeHost):
        self.fake = fake
        self.url, self.title = "https://a.test/", "A"
        self.typed = []
        # What `TabBrowser.inspect` reads off each element now (`_FACTS_JS`), and off the focused one.
        self.facts = {
            "sb1": {"tag": "a", "role": "", "type": "", "label": "Home", "labels": ["Home"], "submit": False,
                    "search": False, "control": True, "field": False, "frame": False},
            "sb2": {"tag": "button", "role": "", "type": "button", "label": "Send", "labels": ["Send"],
                    "submit": False, "search": False, "control": True, "field": False, "frame": False}}
        self.focused = {"tag": "body", "role": "", "type": "", "label": "", "labels": [], "submit": False,
                        "search": False, "control": False, "field": False, "frame": False}
        self.on_inspect = None  # called with the ref (None: the focused element) before the facts are read
        self.on_lookup = None   # called before an action's own element lookup (_CLICK_FN, _TYPE_FN …) answers
        self.elements = [{"ref": "sb1", "tag": "a", "text": "Home", "href": "https://a.test/", "x": 10, "y": 10}]
        fake.reply("Page.getFrameTree", {"frameTree": {"frame": {"id": FRAME}}})
        fake.reply("Page.getLayoutMetrics", {"cssLayoutViewport": {"clientWidth": 800, "clientHeight": 600}})
        fake.reply("Runtime.evaluate", self.evaluate)
        fake.reply("Accessibility.getFullAXTree", {"nodes": [
            {"nodeId": "1", "role": {"value": "RootWebArea"}, "childIds": ["2"]},
            {"nodeId": "2", "parentId": "1", "role": {"value": "button"}, "name": {"value": "Send"},
             "backendDOMNodeId": 42}]})
        fake.reply("DOM.resolveNode", lambda tab, p: {"object": {"objectId": f"o{p['backendNodeId']}"}})
        fake.reply("Runtime.callFunctionOn", {"result": {"value": {
            "n": 2, "els": [{"ref": "sb2", "tag": "button", "x": 50, "y": 60}]}}})
        fake.reply("Input.insertText", lambda tab, p: self.typed.append(p["text"]) or {})
        fake.reply("Input.dispatchMouseEvent", self.mouse)

    def evaluate(self, tab, p):
        expr = p.get("expression") or ""
        if "/*sb-inspect*/" in expr:
            ref = next((r for r in self.facts if f'"{r}"' in expr), None) if "data-sb-ref" in expr else None
            if self.on_inspect:
                self.on_inspect(ref)
            if "data-sb-ref" not in expr:
                return {"result": {"value": self.focused}}
            return {"result": {"value": self.facts[ref] if ref else "__sb_missing__"}}
        if expr in (br.SNAPSHOT_JS, getattr(br, "SNAPSHOT_JS_HIDING", None)):
            return {"result": {"value": {"elements": [dict(e) for e in self.elements],
                                         "n": len(self.elements), "vw": 800, "vh": 600}}}
        if expr == br.TEXT_JS:
            return {"result": {"value": "Hello page"}}
        if expr.startswith("({url: location.href"):
            return {"result": {"value": {"url": self.url, "title": self.title}}}
        if expr == "1":
            return {"result": {"value": 1}}
        if "data-sb-ref" in expr:  # an element lookup by ref: _CLICK_FN / _TYPE_FN results
            if self.on_lookup:
                self.on_lookup()
            if "this.innerText" in expr:  # read
                return {"result": {"value": "element text"}}
            return {"result": {"value": {"x": 50, "y": 60, "clicked": False}}}
        raise AssertionError(f"unexpected evaluate: {expr[:80]}")

    def mouse(self, tab, p):
        if p.get("type") == "mouseReleased":  # the click navigates
            self.url, self.title = "https://a.test/next", "Next"
            self.fake.emit(tab, "Page.frameStartedLoading", {"frameId": FRAME})
            self.fake.emit(tab, "Page.loadEventFired", {})
        return {}


@pytest.fixture
def setup(tmp_path):
    fake = FakeHost()
    fake.threaded = True  # replies from another thread, as the engine's main thread would
    pg = Page(fake)
    seen = []
    b = TabBrowser(TAB, str(tmp_path / "dl"), host=fake, on_page=lambda u, t: seen.append((u, t)))
    return fake, pg, b, seen


def test_observe_runs_the_snapshot_over_the_transport(setup):
    fake, pg, b, seen = setup
    out = b.observe()
    assert out["url"] == "https://a.test/" and out["title"] == "A"
    assert out["text"] == "Hello page"
    refs = {e["ref"]: e for e in out["elements"]}
    assert set(refs) == {"sb1", "sb2"}
    assert refs["sb2"]["backend"] == 42 and refs["sb2"]["text"] == "Send"
    assert out["tabs"] == [] and out["downloads"] == []
    methods = [m for _, m, _ in fake.sent()]
    assert methods[:3] == ["Page.enable", "Runtime.enable", "Page.getFrameTree"]
    assert ("Page.setDownloadBehavior" in methods
            and fake.sent("Page.setDownloadBehavior")[0][2]["downloadPath"] == b.downloads)
    assert "Browser.setDownloadBehavior" not in methods  # browser-wide: would move every tab's downloads
    assert "Page.captureScreenshot" not in methods       # no screenshot side effect
    assert not any("clipboard" in (p.get("expression") or "") for _, _, p in fake.sent("Runtime.evaluate"))
    assert seen == [("https://a.test/", "A")]
    assert fake.event_sinks == {}  # the action's transport was closed
    assert b.viewport == (800, 600)


def test_click_dispatches_a_real_click_and_waits_for_the_navigation(setup):
    fake, pg, b, seen = setup
    info = b.click(ref="sb2")
    types = [p["type"] for _, _, p in fake.sent("Input.dispatchMouseEvent")]
    assert types == ["mouseMoved", "mousePressed", "mouseReleased"]
    assert all(p["x"] == 50 and p["y"] == 60 for _, _, p in fake.sent("Input.dispatchMouseEvent"))
    assert info == {"url": "https://a.test/next", "title": "Next"}
    assert seen[-1] == ("https://a.test/next", "Next")


def test_type_focuses_then_inserts_the_text(setup):
    fake, pg, b, seen = setup
    b.type("hello", ref="sb1")
    assert pg.typed == ["hello"]


def test_screenshot_returns_bytes_and_writes_nothing(setup, tmp_path):
    fake, pg, b, seen = setup
    fake.reply("Page.captureScreenshot", lambda tab, p: {"data": base64.b64encode(f"img-{p['format']}".encode()).decode()})
    assert b.screenshot() == b"img-png"
    assert b.screenshot_jpeg(quality=70) == b"img-jpeg"
    assert fake.sent("Page.captureScreenshot")[-1][2] == {"format": "jpeg", "quality": 70}
    assert not (tmp_path / "dl").exists() or list((tmp_path / "dl").iterdir()) == []


def test_goto_refuses_what_a_tab_may_not_open(setup):
    fake, pg, b, seen = setup
    for bad in ("file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "fused-render://x",
                "data:text/html,hi"):
        with pytest.raises(BadUrl):
            b.goto(bad)
    assert fake.sent() == []


def test_two_callers_on_one_tab_take_turns(setup):
    """The second action does not touch the tab until the first is done (the tab's lock)."""
    fake, pg, b, seen = setup
    first = threading.Event()

    def shot(tab, p):
        if not first.is_set():
            first.set()
            return HOLD
        return {"data": base64.b64encode(b"two").decode()}

    fake.reply("Page.captureScreenshot", shot)
    attempted = threading.Event()

    class SpyLock:
        def __init__(self, inner):
            self.inner = inner

        def acquire(self, *a, **k):
            if threading.current_thread().name == "second":
                attempted.set()
            return self.inner.acquire(*a, **k)

        def release(self):
            self.inner.release()

        __enter__ = acquire

        def __exit__(self, *exc):
            self.release()

    b.lock = SpyLock(b.lock)
    out = {}
    a = threading.Thread(target=lambda: out.setdefault("a", b.screenshot()), name="first")
    a.start()
    fake.wait_for(lambda: fake.held)
    c = threading.Thread(target=lambda: out.setdefault("c", b.screenshot()), name="second")
    c.start()
    assert attempted.wait(10)
    assert len(fake.sent("Page.enable")) == 1  # the second caller is waiting on the lock, not on the tab
    fake.answer("Page.captureScreenshot", {"data": base64.b64encode(b"one").decode()})
    a.join(10)
    c.join(10)
    assert out == {"a": b"one", "c": b"two"}
    assert len(fake.sent("Page.enable")) == 2


def test_normalize_url():
    assert normalize_url("") == "about:blank"
    assert normalize_url(None) == "about:blank"
    assert normalize_url("  example.com/x ") == "https://example.com/x"
    assert normalize_url("http://localhost:3000/") == "http://localhost:3000/"
    assert normalize_url("ABOUT:BLANK") == "about:blank"
    for bad in ("about:config", "file:///x", "javascript:1", "chrome://version", "http://", "a b.com",
                "view-source:https://a.test", "blob:https://a.test/1", 42):
        with pytest.raises(BadUrl):
            normalize_url(bad)


def test_normalize_url_refuses_this_servers_own_origin(monkeypatch):
    monkeypatch.setattr(page, "_own_port", lambda: 1777)
    for own in ("http://127.0.0.1:1777/", "localhost:1777/api/run", "http://[::1]:1777/x"):
        with pytest.raises(BadUrl, match="own pages"):
            normalize_url(own)
    assert normalize_url("http://127.0.0.1:3000/") == "http://127.0.0.1:3000/"


# ------------------------------------------------------------- secrets ---
def test_a_tab_never_asks_the_page_for_a_secret_field_s_value(setup):
    """The user types passwords in the same tab: the snapshot, the AX stamping and `read` a tab sends are the
    secret-hiding scripts (checked in a real Chrome when they were written: a password, a one-time code and a
    cc-* field come back as filled/empty only). The bots' own Chrome keeps the plain scripts."""
    fake, pg, b, seen = setup
    b.observe()
    exprs = [p.get("expression") for _, _, p in fake.sent("Runtime.evaluate")]
    assert br.SNAPSHOT_JS_HIDING in exprs and br.SNAPSHOT_JS not in exprs
    stamps = [p.get("functionDeclaration") for _, _, p in fake.sent("Runtime.callFunctionOn")]
    assert stamps and set(stamps) == {br.STAMP_FN_HIDING}
    b.read(ref="sb1")
    lookups = [e for e in (p.get("expression") for _, _, p in fake.sent("Runtime.evaluate")) if "data-sb-ref" in e]
    assert br._READ_FN_HIDING in lookups[-1] and br._READ_FN not in lookups[-1]
    assert TabBrowser.hide_secrets is True and br.PageActions.hide_secrets is False and br.Browser.hide_secrets is False


def test_every_value_the_hiding_scripts_report_is_guarded():
    """Each place the plain scripts report a field's value has its guard in the hiding ones (and the plain
    scripts are what they were: no guard)."""
    for plain, hiding, reads in ((br.SNAPSHOT_JS, br.SNAPSHOT_JS_HIDING, 3), (br.STAMP_FN, br.STAMP_FN_HIDING, 1)):
        assert "secret(" not in plain
        assert hiding.count("secret(el)") == reads and hiding.count("const secret = ") == 1
        assert "if (v) o.value" not in hiding
    for kind in ("type || '').toLowerCase() === 'password'", "'current-password'", "'new-password'",
                 "'one-time-code'", "startsWith('cc-')"):
        assert kind in br.SECRET_JS
    assert "secret(this)" in br._READ_FN_HIDING


# ------------------------------------------------- the user takes over ---
def test_the_guard_stops_an_action_between_its_steps(setup):
    """`guard` is asked before the action touches the page and again between its steps: raising there stops
    the click before its mouse events and the type before its text."""
    fake, pg, b, seen = setup

    class Stop(Exception):
        pass

    holds = {"now": False}

    def guard():
        if holds["now"]:
            raise Stop()

    b.guard = guard
    pg.on_lookup = lambda: holds.update(now=True)  # the user takes over while the element is being found
    with pytest.raises(Stop):
        b.click(ref="sb2")
    assert fake.sent("Input.dispatchMouseEvent") == []
    holds["now"] = False
    with pytest.raises(Stop):
        b.type("secret plan", ref="sb1")
    assert pg.typed == []
    pg.on_lookup = None
    holds["now"] = True
    sent = len(fake.sent())
    with pytest.raises(Stop):
        b.observe()
    assert len(fake.sent()) == sent  # stopped before the transport was even opened
    b.guard = None
    b.type("ok", ref="sb1")
    assert pg.typed == ["ok"]


def test_inspect_reads_the_element_or_the_focused_one_now(setup):
    fake, pg, b, seen = setup
    assert b.inspect(ref="sb2")["label"] == "Send"
    assert b.inspect()["tag"] == "body"
    assert b.inspect(ref="sb9") is None
    lookups = [p.get("expression") for _, _, p in fake.sent("Runtime.evaluate") if "sb-inspect" in p.get("expression")]
    assert TabBrowser._INSPECT_FN in lookups[0] and lookups[1] == TabBrowser._FOCUSED_JS
