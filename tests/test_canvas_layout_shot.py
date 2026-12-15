"""A picture of a canvas's layout with no canvas page open (SPEC §28 CV-8,
D1512): `canvas_layout_shot` (one headless browser per picture, driven over
DevTools until the page says it is drawn), the route that serves it
(`POST /api/canvases/layout-shot`) and the canvas view's picture mode.

No real browser is started here: the launch and the DevTools conversation
are stood in for, so what is pinned is the contract around them (what is
asked of the browser, when the picture is taken, every way it can fail).
"""
import base64
import os

import pytest
from fastapi.testclient import TestClient

from fused_render import canvas_layout_shot as shot_mod
from fused_render.server import create_app
from fused_render.server import templates as server_templates

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")

CANVAS = """\
type = "canvas"
version = 2

[canvas]
edges = [["load", "chart"]]

[[canvas.nodes]]
udfName = "Inputs"
type = "udf-folder"
folderName = "Inputs"
childUdfOrder = ["load"]
x = 0
y = 0
width = 780
height = 615

[[canvas.nodes]]
udfName = "load"
x = 40
y = 75

[[canvas.nodes]]
udfName = "chart"
x = 900
y = 75
"""

@pytest.fixture(autouse=True)
def headless_chrome_path(monkeypatch):
    """Every test draws with the headless Chrome unless it says otherwise:
    whether the in-app renderer is usable depends on the process the tests
    run in (a shell inside the desktop app carries its instance env)."""
    monkeypatch.setattr(shot_mod, "_in_app", lambda: None)


@pytest.fixture
def canvas(tmp_path):
    folder = tmp_path / "demo"
    folder.mkdir()
    (folder / "canvas.toml").write_text(CANVAS, encoding="utf-8")
    return folder


# ------------------------------------------------------------------ the module

def test_names_are_every_row_and_folder_name_once():
    doc = {"canvas": {"nodes": [
        {"udfName": "Inputs", "folderName": "Inputs", "type": "udf-folder"},
        {"udfName": "grp", "folderName": "Group label", "type": "udf-folder"},
        {"udfName": "load"}, {"udfName": "load"}, "junk", {"x": 1},
    ]}}
    assert shot_mod.names_in(doc) == ["Inputs", "grp", "Group label", "load"]
    assert shot_mod.names_in({}) == [] and shot_mod.names_in({"canvas": 3}) == []


def test_a_canvas_that_cannot_be_read_is_a_sentence(tmp_path, canvas):
    assert "no canvas.toml" in shot_mod.read_canvas(str(tmp_path / "nope" / "canvas.toml"))["error"]
    bad = tmp_path / "bad.toml"
    bad.write_text("type = [", encoding="utf-8")
    assert "does not parse" in shot_mod.read_canvas(str(bad))["error"]
    plain = tmp_path / "plain.toml"
    plain.write_text('name = "x"\n', encoding="utf-8")
    assert "not a canvas" in shot_mod.read_canvas(str(plain))["error"]
    assert "doc" in shot_mod.read_canvas(str(canvas / "canvas.toml"))


def test_a_folder_name_counts_on_a_folder_row_only():
    # The view knows a plain node by its udfName alone: a stray `folderName`
    # on one must not pass as something a picture can be framed on.
    doc = {"canvas": {"nodes": [{"udfName": "actual", "folderName": "extra"}]}}
    assert shot_mod.names_in(doc) == ["actual"]


def test_text_that_is_not_utf8_does_not_parse(tmp_path):
    bad = tmp_path / "canvas.toml"
    bad.write_bytes(b'type = "canvas"\nname = "\xff\xfe"\n')
    assert "does not parse" in shot_mod.read_canvas(str(bad))["error"]


def test_a_node_list_that_is_no_list_is_an_empty_canvas(tmp_path, monkeypatch):
    path = tmp_path / "canvas.toml"
    path.write_text('type = "canvas"\n[canvas]\nnodes = 1\nedges = 2\n')
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: "/bin/chrome")
    monkeypatch.setattr(shot_mod, "_render", lambda chrome, url, deadline: PNG)
    out = shot_mod.shot(str(path), "http://h", "/t.html")
    assert (out["nodes"], out["folders"], out["edges"]) == (0, 0, 0)


def test_the_page_asked_for_is_the_canvas_view_in_picture_mode():
    url = shot_mod.view_url("http://127.0.0.1:1777/", "/t/canvas/template.html",
                            "/c/My canvas/canvas.toml", focus="A & B")
    assert url.startswith("http://127.0.0.1:1777/render?")
    assert "path=%2Ft%2Fcanvas%2Ftemplate.html" in url
    assert "_file=%2Fc%2FMy+canvas%2Fcanvas.toml" in url
    assert "shot=1" in url and "focus=A+%26+B" in url
    assert "focus" not in shot_mod.view_url("http://h", "/t", "/c/canvas.toml")


def test_the_browser_is_headless_with_a_profile_of_its_own():
    argv = shot_mod.chrome_argv("/bin/chrome", "/w/profile")
    assert argv[0] == "/bin/chrome" and argv[-1] == "about:blank"
    assert "--headless=new" in argv
    assert "--user-data-dir=/w/profile" in argv        # never the user's own profile
    assert "--remote-debugging-port=0" in argv         # Chrome picks; read from the profile
    assert "--window-size=%d,%d" % shot_mod.SIZE in argv
    assert not any(a.startswith("--screenshot") for a in argv)


def test_the_browser_is_spawned_without_a_fork(monkeypatch, tmp_path):
    # `close_fds=False` and no new session are what let CPython posix_spawn:
    # a fork() of the server dies before exec once libproj is loaded.
    seen = {}

    class Proc:
        returncode = None

        def poll(self):
            return None

        def terminate(self):
            seen["terminated"] = True

        def wait(self, timeout=None):
            return 0

    def popen(argv, **kwargs):
        seen["argv"], seen["kwargs"] = argv, kwargs
        return Proc()

    monkeypatch.setattr(shot_mod.subprocess, "Popen", popen)
    monkeypatch.setattr(shot_mod, "_debug_port", lambda profile, proc, deadline: 4242)
    monkeypatch.setattr(shot_mod, "_capture", lambda port, url, deadline: PNG if port == 4242 else b"")
    monkeypatch.setattr(shot_mod.tempfile, "mkdtemp", lambda prefix="": str(_made(tmp_path / "work")))
    assert shot_mod._render("/bin/chrome", "http://h/render?x", 5) == PNG
    assert seen["kwargs"]["close_fds"] is False
    assert "start_new_session" not in seen["kwargs"] and "preexec_fn" not in seen["kwargs"]
    assert seen["argv"][0] == "/bin/chrome"
    # The browser is ended and its folder removed, picture or not.
    assert seen["terminated"] is True
    assert not (tmp_path / "work").exists()


def _made(path):
    path.mkdir()
    return path


def test_the_debug_port_is_read_from_the_profile(tmp_path):
    class Alive:
        returncode = None

        def poll(self):
            return None

    (tmp_path / "DevToolsActivePort").write_text("51234\n/devtools/browser/abc\n")
    assert shot_mod._debug_port(str(tmp_path), Alive(), shot_mod.time.monotonic() + 2) == 51234

    class Dead:
        returncode = -11

        def poll(self):
            return -11

    with pytest.raises(shot_mod._Failed, match="exited at launch"):
        shot_mod._debug_port(str(tmp_path / "none"), Dead(), shot_mod.time.monotonic() + 2)
    with pytest.raises(shot_mod._Failed, match="did not come up"):
        shot_mod._debug_port(str(tmp_path / "none"), Alive(), shot_mod.time.monotonic() + 0.3)


class _FakeWS:
    """The DevTools side of one page: `states` is what the page's root
    attribute reads on each poll."""

    def __init__(self, states, data=None):
        self.states = list(states)
        self.data = base64.b64encode(PNG).decode("ascii") if data is None else data
        self.calls = []
        self.closed = False

    def call(self, method, **params):
        self.calls.append((method, params))
        if method == "Runtime.evaluate" and "getAttribute" in params.get("expression", ""):
            state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
            return {"result": {"value": state}}
        if method == "Page.captureScreenshot":
            return {"data": self.data}
        return {}

    def close(self):
        self.closed = True


def _with_ws(monkeypatch, ws):
    from fused_render.bots import browser

    monkeypatch.setattr(shot_mod, "_page_socket", lambda port, deadline: "ws://127.0.0.1:1/x")
    monkeypatch.setattr(browser, "WS", lambda url, timeout=30: ws)
    monkeypatch.setattr(shot_mod, "_POLL_S", 0.01)


def test_the_picture_is_taken_when_the_page_says_it_is_drawn(monkeypatch):
    ws = _FakeWS([None, None, "ready"])
    _with_ws(monkeypatch, ws)
    png = shot_mod._capture(1, "http://h/render?x", shot_mod.time.monotonic() + 5)
    assert png == PNG and ws.closed
    methods = [m for m, _ in ws.calls]
    assert methods[:2] == ["Page.enable", "Page.navigate"]
    assert ws.calls[1][1] == {"url": "http://h/render?x"}
    # Asked three times for the page's word, and photographed only after it.
    polls = [i for i, (m, p) in enumerate(ws.calls)
             if m == "Runtime.evaluate" and "data-cv" in p["expression"]]
    assert len(polls) == 3
    assert methods.index("Page.captureScreenshot") > polls[-1]
    assert methods[-1] == "Page.captureScreenshot"


def test_a_page_that_fails_or_never_finishes_is_a_sentence(monkeypatch):
    ws = _FakeWS(["failed"])
    _with_ws(monkeypatch, ws)
    with pytest.raises(shot_mod._Failed, match="could not read this canvas"):
        shot_mod._capture(1, "http://h", shot_mod.time.monotonic() + 5)
    assert ws.closed and "Page.captureScreenshot" not in [m for m, _ in ws.calls]

    ws = _FakeWS([None])
    _with_ws(monkeypatch, ws)
    with pytest.raises(shot_mod._Failed, match="took too long"):
        shot_mod._capture(1, "http://h", shot_mod.time.monotonic() + 0.2)

    ws = _FakeWS(["ready"], data="bm90IGEgcG5n")   # "not a png"
    _with_ws(monkeypatch, ws)
    with pytest.raises(shot_mod._Failed, match="did not hand back a picture"):
        shot_mod._capture(1, "http://h", shot_mod.time.monotonic() + 5)

    class Broken(_FakeWS):
        def call(self, method, **params):
            raise RuntimeError("websocket closed")
    ws = Broken(["ready"])
    _with_ws(monkeypatch, ws)
    with pytest.raises(shot_mod._Failed, match="stopped answering"):
        shot_mod._capture(1, "http://h", shot_mod.time.monotonic() + 5)
    assert ws.closed


def test_a_browser_gone_before_its_socket_opens_is_a_sentence(monkeypatch):
    from fused_render.bots import browser

    def refuse(url, timeout=30):
        raise ConnectionRefusedError("refused")
    monkeypatch.setattr(shot_mod, "_page_socket", lambda port, deadline: "ws://127.0.0.1:1/x")
    monkeypatch.setattr(browser, "WS", refuse)
    with pytest.raises(shot_mod._Failed, match="could not be reached"):
        shot_mod._capture(1, "http://h", shot_mod.time.monotonic() + 5)


def test_no_browser_installed_is_a_sentence_and_a_flag(canvas, monkeypatch):
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: None)
    out = shot_mod.shot(str(canvas / "canvas.toml"), "http://h", "/t.html")
    assert out["no_browser"] is True and "browser" in out["error"]


def test_an_unknown_focus_lists_what_can_be_named(canvas, monkeypatch):
    # Refused before any browser is looked for.
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: pytest.fail("no browser needed"))
    out = shot_mod.shot(str(canvas / "canvas.toml"), "http://h", "/t.html", focus="nope")
    assert 'named "nope"' in out["error"]
    assert "Inputs, load, chart" in out["error"]


def test_a_picture_comes_back_with_the_canvas_counts(canvas, monkeypatch):
    seen = []
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: "/bin/chrome")
    monkeypatch.setattr(shot_mod, "_render",
                        lambda chrome, url, timeout: seen.append((chrome, url)) or PNG)
    out = shot_mod.shot(str(canvas / "canvas.toml"), "http://127.0.0.1:9", "/t/template.html",
                        focus="Inputs")
    assert out["png"] == PNG
    assert (out["nodes"], out["folders"], out["edges"], out["focus"]) == (2, 1, 1, "Inputs")
    assert (out["width"], out["height"]) == (1, 1)      # read off the PNG itself
    chrome, url = seen[0]
    assert chrome == "/bin/chrome"
    assert url.startswith("http://127.0.0.1:9/render?") and "focus=Inputs" in url and "shot=1" in url


def test_a_browser_failure_is_the_sentence_it_raised(canvas, monkeypatch):
    def boom(chrome, url, timeout):
        raise shot_mod._Failed("the browser did not come up")
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: "/bin/chrome")
    monkeypatch.setattr(shot_mod, "_render", boom)
    assert shot_mod.shot(str(canvas / "canvas.toml"), "http://h", "/t.html") == {
        "error": "the browser did not come up"}


# ------------------------------------------------- inside the macOS desktop app

class _InApp:
    """Stands in for `canvas_layout_shot_mac`: records what it was asked."""
    Failed = shot_mod._Failed

    def __init__(self, png=PNG, error=None):
        self.png, self.error, self.calls = png, error, []

    def render(self, url, size, deadline):
        self.calls.append((url, size))
        if self.error:
            raise shot_mod._Failed(self.error)
        return self.png


def test_inside_the_app_no_chrome_is_looked_for_or_started(canvas, monkeypatch):
    # A headless Chrome shows in the macOS Dock and stays among its recent
    # apps: inside the app the app's own WebKit draws the picture.
    fake = _InApp()
    monkeypatch.setattr(shot_mod, "_in_app", lambda: fake)
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: pytest.fail("no Chrome inside the app"))
    monkeypatch.setattr(shot_mod, "_render", lambda *a: pytest.fail("no Chrome inside the app"))
    out = shot_mod.shot(str(canvas / "canvas.toml"), "http://127.0.0.1:9", "/t/template.html",
                        focus="Inputs")
    assert out["png"] == PNG and (out["nodes"], out["folders"], out["edges"]) == (2, 1, 1)
    url, size = fake.calls[0]
    assert url == shot_mod.view_url("http://127.0.0.1:9", "/t/template.html",
                                    str(canvas / "canvas.toml"), "Inputs")
    assert size == shot_mod.SIZE


def test_inside_the_app_a_failure_is_its_sentence_not_no_browser(canvas, monkeypatch):
    monkeypatch.setattr(shot_mod, "_in_app", lambda: _InApp(error="drawing the layout took too long"))
    monkeypatch.setattr(shot_mod, "_find_chrome", lambda: None)   # no Chrome installed: no matter
    assert shot_mod.shot(str(canvas / "canvas.toml"), "http://h", "/t.html") == {
        "error": "drawing the layout took too long"}


def test_the_in_app_renderer_is_only_for_the_running_mac_app(monkeypatch):
    from fused_render import canvas_layout_shot_mac as mac

    monkeypatch.setattr(mac.sys, "platform", "linux")
    assert mac.usable() is False
    monkeypatch.setattr(mac.sys, "platform", "darwin")
    monkeypatch.delenv("FUSED_RENDER_DESKTOP_INSTANCE_ID", raising=False)
    monkeypatch.delenv("FUSED_RENDER_DESKTOP_INSTANCE_TOKEN", raising=False)
    assert mac.usable() is False        # a `fused-render serve`: no AppKit loop to draw on


class _Driver:
    """An engine view stand-in: answers the readiness ask from a script."""

    def __init__(self, answers, png=PNG, error=None):
        self.answers, self.png, self.error = list(answers), png, error
        self.opened = self.closed = None

    def open(self, url, size):
        self.opened = (url, size)

    def ask(self, js, done):
        done(self.answers.pop(0) if self.answers else None)

    def picture(self, size, done):
        done(None if self.error else self.png, self.error)

    def close(self):
        self.closed = True

    @staticmethod
    def to_png(raw, size):
        return raw


@pytest.fixture
def machine(monkeypatch):
    """The main-thread machine run inline (a poll's `callLater` calls at
    once; the deadline timer is never due here), on the engine and driver a
    test gives it."""
    from fused_render import canvas_layout_shot_mac as mac

    monkeypatch.setattr(mac, "_call_later",
                        lambda delay, fn: None if fn.__name__ == "expire" else fn())

    def run(driver, engine="webkit", deadline_s=5.0, abandoned=False):
        monkeypatch.setattr(mac, "_engine", lambda: engine)
        monkeypatch.setattr(mac, "_Chromium" if engine == "chromium" else "_WebKit", lambda: driver)
        s = mac._Shot("http://h/x", (10, 10), shot_mod.time.monotonic() + deadline_s)
        s.abandoned = abandoned
        s.start()
        return s
    return run


def test_the_app_takes_the_picture_once_the_page_says_it_is_drawn(machine):
    driver = _Driver([None, "", "ready"])
    s = machine(driver)
    assert s.done.is_set() and s.raw == PNG and s.error is None
    assert driver.opened == ("http://h/x", (10, 10)) and driver.answers == [] and driver.closed


def test_the_app_draws_on_the_engine_its_windows_get(machine):
    # `chromium_windows_enabled` on (and an engine that answers DevTools):
    # the app's Chromium draws it; off, WebKit.
    s = machine(_Driver(["ready"]), engine="chromium")
    assert s.engine == "chromium" and s.raw == PNG
    s = machine(_Driver(["ready"]), engine="webkit")
    assert s.engine == "webkit" and s.raw == PNG


def test_the_app_reports_a_page_that_fails_or_never_finishes(machine):
    assert machine(_Driver(["failed"])).error == "the canvas view could not read this canvas"
    assert machine(_Driver([None] * 1000), deadline_s=0.0).error == "drawing the layout took too long"
    s = machine(_Driver(["ready"], error="the picture could not be taken (x)"))
    assert s.error == "the picture could not be taken (x)" and s.raw is None


def test_a_picture_the_caller_stopped_waiting_for_is_never_drawn(machine):
    driver = _Driver(["ready"])
    s = machine(driver, abandoned=True)
    assert s.error == "drawing the layout took too long" and driver.opened is None


def test_the_engine_is_webkit_without_a_chromium_that_answers_devtools(monkeypatch):
    from fused_render import canvas_layout_shot_mac as mac
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "chromium_windows_enabled", lambda: False)
    assert mac._engine() == "webkit"          # the flag off
    monkeypatch.setattr(prefs, "chromium_windows_enabled", lambda: True)
    from fused_render import chromium
    monkeypatch.setattr(chromium, "status", lambda: {"state": chromium.MISSING})
    assert mac._engine() == "webkit"          # no engine on disk


def test_a_reply_that_never_comes_is_torn_down_at_the_deadline(monkeypatch):
    # A renderer gone or a snapshot never answered: the deadline still ends
    # the picture and closes the hidden view.
    from fused_render import canvas_layout_shot_mac as mac

    later = []
    monkeypatch.setattr(mac, "_call_later", lambda delay, fn: later.append((delay, fn)))

    class Silent(_Driver):
        def picture(self, size, done):
            pass                                  # never answers
    driver = Silent(["ready"])
    monkeypatch.setattr(mac, "_engine", lambda: "webkit")
    monkeypatch.setattr(mac, "_WebKit", lambda: driver)
    s = mac._Shot("http://h/x", (10, 10), shot_mod.time.monotonic() + 5)
    s.start()
    assert not s.done.is_set()
    (delay, expire), = later                      # the deadline timer, armed at start
    assert 4 < delay <= 5
    expire()
    assert s.error == "drawing the layout took too long" and driver.closed


class _CefView:
    """An `FRChromiumView` stand-in: answers DevTools methods from a table,
    "no browser" until `browser` is set."""

    def __init__(self, replies):
        self.replies, self.calls, self.browser, self.closed = replies, [], False, False

    def callDevToolsMethod_paramsJSON_completionHandler_(self, method, params, done):
        import json
        self.calls.append((method, json.loads(params)))
        if not self.browser:
            done(None, "no browser")
            return
        reply = self.replies[method]
        reply = reply.pop(0) if isinstance(reply, list) else reply
        done(json.dumps(reply), None)

    def closeBrowser(self):
        self.closed = True


def _cef(view, size=(1568, 980)):
    from fused_render import canvas_layout_shot_mac as mac

    class Frame:
        class size:      # noqa: N801 — NSRect.size's shape
            width, height = size

    class Content:
        def frame(self):
            return Frame

    class Window:
        def contentView(self):
            return Content()

        def orderOut_(self, _):
            pass

        def close(self):
            pass
    driver = mac._Chromium()
    driver.view, driver.window, driver.url = view, Window(), "http://h/view"
    return driver


def test_chromium_sizes_the_page_at_scale_1_then_navigates_then_asks():
    view = _CefView({
        "Emulation.setDeviceMetricsOverride": {},
        "Page.navigate": {"frameId": "1"},
        "Runtime.evaluate": [{"result": {"type": "object", "value": None}},
                             {"result": {"type": "string", "value": "ready"}}],
    })
    driver, seen = _cef(view), []
    driver.ask("q", seen.append)                  # no browser yet
    assert seen == [None] and not driver.ready
    view.browser = True
    driver.ask("q", seen.append)                  # override + navigate, then "not yet"
    driver.ask("q", seen.append)
    driver.ask("q", seen.append)
    assert seen == [None, None, None, "ready"]
    methods = [m for m, _ in view.calls[1:]]
    assert methods == ["Emulation.setDeviceMetricsOverride", "Page.navigate",
                       "Runtime.evaluate", "Runtime.evaluate"]
    assert view.calls[1][1] == {"width": 1568, "height": 980, "deviceScaleFactor": 1, "mobile": False}
    assert view.calls[2][1] == {"url": "http://h/view"}
    assert view.calls[3][1] == {"expression": "q", "returnByValue": True}


def test_chromium_waits_two_frames_then_hands_back_the_screenshot():
    data = base64.b64encode(PNG).decode()
    view = _CefView({"Runtime.evaluate": {"result": {"value": 1}},
                     "Page.captureScreenshot": {"data": data}})
    view.browser = True
    driver, got = _cef(view), []
    driver.picture((1568, 980), lambda raw, err: got.append((raw, err)))
    assert [m for m, _ in view.calls] == ["Runtime.evaluate", "Page.captureScreenshot"]
    assert view.calls[0][1]["awaitPromise"] is True
    raw, err = got[0]
    assert err is None and driver.to_png(raw, (1568, 980)) == PNG   # decoded off the main thread
    assert driver.to_png("not json", (1, 1)) == b""


def test_chromium_replies_after_close_never_reach_the_closed_view():
    # A deadline teardown can land between a reply and the call it chains
    # (two frames → screenshot, override → navigate): nothing reaches the
    # view once it is gone.
    pending = []

    class Deferred(_CefView):
        def callDevToolsMethod_paramsJSON_completionHandler_(self, method, params, done):
            pending.append((method, done))
    view = Deferred({})
    driver, got = _cef(view), []
    driver.picture((10, 10), lambda raw, err: got.append(err))
    driver.close()                                   # the deadline teardown
    method, done = pending.pop()
    assert method == "Runtime.evaluate"
    done("{}", None)                                 # the two frames answer late
    assert got == ["the picture could not be taken (closed)"] and pending == []
    driver.ask("q", lambda v: got.append(v))         # a late poll: "not yet", no call
    assert got[-1] is None and pending == []


def test_chromium_a_failed_frame_wait_is_a_failed_picture():
    view = _CefView({})
    view.browser = True
    calls = []

    def call(method, params, done):
        calls.append(method)
        done(None, '{"code":-32000,"message":"Execution context was destroyed."}')
    view.callDevToolsMethod_paramsJSON_completionHandler_ = call
    driver, got = _cef(view), []
    driver.picture((10, 10), lambda raw, err: got.append((raw, err)))
    assert calls == ["Runtime.evaluate"]              # no screenshot taken
    assert got[0][0] is None and "Execution context was destroyed" in got[0][1]


def test_chromium_a_closed_browser_or_a_failed_load_ends_the_picture_at_once():
    # Not "not yet" until the deadline: a browser that closed, or a page
    # whose load failed (`errorText`, not a protocol error), is the answer.
    from fused_render import canvas_layout_shot_mac as mac

    view = _CefView({"Emulation.setDeviceMetricsOverride": {},
                     "Page.navigate": {"frameId": "1", "errorText": "net::ERR_CONNECTION_REFUSED"}})
    view.browser = True
    driver, seen = _cef(view), []
    driver.ask("q", seen.append)
    assert isinstance(seen[0], mac._Stop) and "ERR_CONNECTION_REFUSED" in seen[0]
    assert not driver.ready

    class Closing(_CefView):
        def callDevToolsMethod_paramsJSON_completionHandler_(self, method, params, done):
            done(None, "browser closed")
    driver = _cef(Closing({}))
    driver.ready = True
    driver.ask("q", seen.append)
    assert isinstance(seen[1], mac._Stop) and "browser closed" in seen[1]
    driver = _cef(_CefView({}))                    # before the browser exists
    driver.ask("q", seen.append)
    assert seen[2] is None


def test_the_machine_ends_on_a_stop_answer(machine):
    from fused_render import canvas_layout_shot_mac as mac

    s = machine(_Driver([mac._Stop("the browser stopped answering (browser closed)")]))
    assert s.error == "the browser stopped answering (browser closed)" and s.raw is None


def test_nothing_is_opened_or_kept_past_the_deadline(machine, monkeypatch):
    # A start that runs after the deadline opens no view; a picture that
    # lands after it is the timeout, not a success.
    driver = _Driver(["ready"])
    s = machine(driver, deadline_s=-0.1)
    assert s.error == "drawing the layout took too long" and driver.opened is None
    from fused_render import canvas_layout_shot_mac as mac

    late = mac._Shot("http://h/x", (10, 10), shot_mod.time.monotonic() - 0.1)
    late.driver = _Driver([])
    late.pictured(PNG, None)
    assert late.error == "drawing the layout took too long" and late.raw is None


def test_the_caller_waits_no_longer_than_its_budget(monkeypatch):
    # The wait is bounded by the deadline itself, no grace on top (checked on
    # the timeout handed to `wait`, not on the clock: CI machines stall).
    from fused_render import canvas_layout_shot_mac as mac

    waits, later = [], []

    class Done:
        def wait(self, timeout):
            waits.append(timeout)
            return False                                  # the main thread never answered

        def is_set(self):
            return False
    real_shot = mac._Shot

    def shot(*a):
        s = real_shot(*a)
        s.done = Done()
        return s
    monkeypatch.setattr(mac, "_Shot", shot)
    monkeypatch.setattr(mac, "_call_after", later.append)  # held: nothing runs
    deadline = shot_mod.time.monotonic() + 5.0
    with pytest.raises(shot_mod._Failed, match="took too long"):
        mac.render("http://h/x", (10, 10), deadline)
    assert len(waits) == 1 and 4.0 < waits[0] <= 5.0
    start, expire = later                                 # the teardown is scheduled, not waited on
    assert expire.__name__ == "expire" and expire.__self__.abandoned


def test_chromium_close_ends_the_browser_and_the_window():
    view = _CefView({})
    driver = _cef(view)
    driver.close()
    assert view.closed and driver.view is None and driver.window is None


def test_the_picture_is_encoded_on_the_calling_thread(monkeypatch):
    # Decoding / encoding a picture takes tens of ms: never on the main
    # thread (here: never before the machine has finished).
    from fused_render import canvas_layout_shot_mac as mac

    seen = []

    class Driver(_Driver):
        @staticmethod
        def to_png(raw, size):
            seen.append((raw, size, shot_done()))
            return PNG
    driver = Driver(["ready"], png="RAW")
    shots = []
    real_shot = mac._Shot
    monkeypatch.setattr(mac, "_Shot", lambda *a: shots.append(real_shot(*a)) or shots[-1])
    shot_done = lambda: shots[-1].done.is_set()   # noqa: E731
    monkeypatch.setattr(mac, "_call_after", lambda fn: fn())
    monkeypatch.setattr(mac, "_call_later", lambda delay, fn: None)
    monkeypatch.setattr(mac, "_engine", lambda: "webkit")
    monkeypatch.setattr(mac, "_WebKit", lambda: driver)
    assert mac.render("http://h/x", (10, 10), shot_mod.time.monotonic() + 5) == PNG
    assert seen == [("RAW", (10, 10), True)]


def test_the_caller_never_outwaits_its_deadline(monkeypatch):
    from fused_render import canvas_layout_shot_mac as mac

    started = []
    monkeypatch.setattr(mac, "_call_after", started.append)   # the main thread never runs it
    t0 = shot_mod.time.monotonic()
    with pytest.raises(shot_mod._Failed, match="took too long"):
        mac.render("http://h/x", (10, 10), t0 - 1.0)
    assert shot_mod.time.monotonic() - t0 < 2.0 and started[0].__self__.abandoned


# ------------------------------------------------------------------- the route

@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    return TestClient(create_app(start_dir=str(tmp_path)))


def test_the_route_needs_the_guard_header(client, canvas):
    res = client.post("/api/canvases/layout-shot", json={"path": str(canvas)})
    assert res.status_code in (400, 403)


def test_the_route_hands_back_the_picture(client, canvas, monkeypatch):
    calls = []

    def fake(toml_path, origin, template, focus=""):
        calls.append((toml_path, origin, template, focus))
        return {"png": PNG, "width": 10, "height": 5, "nodes": 2, "folders": 1,
                "edges": 1, "focus": focus}
    monkeypatch.setattr(shot_mod, "shot", fake)
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:4321")
    res = client.post("/api/canvases/layout-shot", headers={"X-Fused": "1"},
                      json={"path": str(canvas), "focus": " Inputs "})
    assert res.status_code == 200
    body = res.json()
    assert base64.b64decode(body["image"]) == PNG and body["mime"] == "image/png"
    assert (body["nodes"], body["folders"], body["edges"], body["focus"]) == (2, 1, 1, "Inputs")
    assert "png" not in body
    toml_path, origin, template, focus = calls[0]
    # A folder means its canvas.toml; the page is the shipped canvas view.
    assert toml_path == str(canvas / "canvas.toml")
    assert origin == "http://127.0.0.1:4321"
    assert template == os.path.join(server_templates.TEMPLATES_DIR, "canvas", "template.html")
    assert focus == "Inputs"
    # The file itself is taken as given.
    client.post("/api/canvases/layout-shot", headers={"X-Fused": "1"},
                json={"path": str(canvas / "canvas.toml")})
    assert calls[1][0] == str(canvas / "canvas.toml")


def test_the_route_answers_422_with_the_sentence(client, canvas, monkeypatch):
    monkeypatch.setattr(shot_mod, "shot", lambda *a, **k: {"error": "no browser", "no_browser": True})
    res = client.post("/api/canvases/layout-shot", headers={"X-Fused": "1"},
                      json={"path": str(canvas)})
    assert res.status_code == 422
    assert res.json() == {"error": "no browser", "no_browser": True}
    for body in ({}, {"path": "relative/dir"}, {"path": str(canvas), "focus": 3}):
        assert client.post("/api/canvases/layout-shot", headers={"X-Fused": "1"},
                           json=body).status_code == 400
