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
        if expr == br.SNAPSHOT_JS:
            return {"result": {"value": {"elements": [
                {"ref": "sb1", "tag": "a", "text": "Home", "href": "https://a.test/", "x": 10, "y": 10}],
                "n": 1, "vw": 800, "vh": 600}}}
        if expr == br.TEXT_JS:
            return {"result": {"value": "Hello page"}}
        if expr.startswith("({url: location.href"):
            return {"result": {"value": {"url": self.url, "title": self.title}}}
        if expr == "1":
            return {"result": {"value": 1}}
        if "data-sb-ref" in expr:  # an element lookup by ref: _CLICK_FN / _TYPE_FN results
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
