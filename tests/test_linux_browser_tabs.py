"""The Linux window host's browser tabs (SPEC §58): the controller against a
fake backend, no toolkit."""
from __future__ import annotations

import json
import types

from fused_render import browser_policy as bp
from fused_render.supervisor._linux import browser_tabs as bt
from fused_render.supervisor._linux import window_host


class Clock:
    def __init__(self) -> None:
        self.t = 100.0

    def __call__(self) -> float:
        return self.t


class Fake:
    profiles = True
    can_pick = True
    can_media = True
    pick_answer: str | None = None

    def __init__(self) -> None:
        self.events: list[dict] = []
        self.calls: list[tuple] = []
        self.views: dict[str, dict] = {}
        self.keyboard: str | None = None
        self.timers: list = []
        self.next_view_ok = True

    def emit(self, script):
        prefix = 'new CustomEvent("%s",{detail:' % bp.NATIVE_EVENT
        body = script[script.index(prefix) + len(prefix):-len("}));")]
        self.events.append(json.loads(body))

    def metrics(self):
        return (1000.0, 800.0, 1.0)

    def make_view(self, vid, profile, related):
        if not self.next_view_ok:
            return None
        h = {"id": vid, "profile": profile, "related": related, "url": None,
             "placed": None, "shown": False}
        self.views[vid] = h
        self.calls.append(("make", vid, profile))
        return h

    def destroy(self, h):
        self.calls.append(("destroy", h["id"]))
        self.views.pop(h["id"], None)

    def load(self, h, url):
        h["url"] = url
        self.calls.append(("load", h["id"], url))

    def nav(self, h, do):
        self.calls.append(("nav", h["id"], do))

    def zoom(self, h, step):
        self.calls.append(("zoom", h["id"], step))
        return True

    def url_of(self, h):
        return h["url"]

    def state_of(self, h):
        return {"url": h["url"], "title": "T", "loading": False, "back": False, "forward": False}

    def place(self, h, frame, holes, block, dim):
        h["placed"] = (frame, holes, block, dim)
        h["shown"] = True

    def hide(self, h):
        h["shown"] = False
        self.calls.append(("hide", h["id"]))

    def focus_view(self, h):
        self.keyboard = h["id"]

    def focus_shell(self):
        self.keyboard = None
        self.calls.append(("focus_shell",))

    def holds_keyboard(self, h):
        return self.keyboard == h["id"]

    def run_script(self, h, source):
        self.calls.append(("script", h["id"]))

    def snapshot(self, h, done):
        done(b"\x89PNG")

    def evaluate(self, h, source, done):
        self.calls.append(("evaluate", h["id"], source))
        done(self.pick_answer)

    def inspector(self, h):
        self.calls.append(("inspector", h["id"]))

    def ask_permission(self, question, done):
        self.calls.append(("ask", question))
        self.asked = done

    def ask_external(self, url):
        pass

    def open_external(self, url):
        self.calls.append(("external", url))

    def after(self, delay, fn):
        self.timers.append((delay, fn))
        if delay == 0:
            fn()

    def default_key(self, combo):
        self.calls.append(("default_key", combo))


def make(allowed=True):
    be, clock = Fake(), Clock()
    tabs = bt.BrowserTabs(be, port=8765, allowed=lambda: allowed, now=clock)
    return tabs, be, clock


def send(tabs, **msg):
    tabs.message(json.dumps(msg))


def spec(vid="b1", url="https://example.com/", rect=(10, 20, 300, 200), **kw):
    return {"id": vid, "url": url, "rect": None if rect is None else list(rect), **kw}


def hello(tabs, keys=("ctrl+t", "ctrl+w")):
    send(tabs, op="hello", keys=list(keys))


def test_hello_enables_and_reports_profiles():
    tabs, be, _ = make()
    hello(tabs)
    assert tabs.enabled
    assert be.events[-1] == bp.hello_event(True, True, {"media": True})


def test_hello_says_what_this_host_can_do():
    """No drive, listen or perm here (D1762), so the page draws none of their
    controls (D1810); media and share as the toolkit has them."""
    tabs, be, _ = make()
    hello(tabs)
    assert be.events[-1]["caps"] == {"drive": False, "listen": False, "perm": False,
                                     "media": True, "share": False}
    be.can_media, be.can_share = False, False
    hello(tabs)
    assert not any(be.events[-1]["caps"].values())


def test_media_and_share_are_read_off_the_toolkit():
    from fused_render.supervisor._linux.browser_gtk import GtkBrowserBackend

    def backend(media, display=True):
        request = type("Request", (), {"is_for_display_device": lambda self: True} if display else {})
        settings = type("Settings", (), {"get_enable_media_stream": lambda self: media})
        be = GtkBrowserBackend.__new__(GtkBrowserBackend)
        be.tk = types.SimpleNamespace(WebKit2=types.SimpleNamespace(
            Settings=settings, UserMediaPermissionRequest=request))
        return be.can_media, be.can_share

    assert backend(True) == (True, True)
    assert backend(True, display=False) == (True, False)
    assert backend(False) == (False, False)


def test_hello_refused_when_pref_off():
    tabs, be, _ = make(allowed=False)
    hello(tabs)
    assert not tabs.enabled and be.events == []
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert be.views == {}


def test_malformed_and_unenabled_messages_dropped():
    tabs, be, _ = make()
    tabs.message("not json")
    tabs.message(None)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert be.views == {}


def test_sync_creates_lazily_places_and_hides_when_rect_null():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec(rect=None)])
    assert "b1" in be.views and not be.views["b1"]["shown"]
    send(tabs, op="sync", dpr=1, views=[spec()])
    frame, holes, block, dim = be.views["b1"]["placed"]
    assert frame == (10.0, 20.0, 300.0, 200.0) and not block
    assert be.calls.count(("make", "b1", None)) == 1
    send(tabs, op="sync", dpr=1, views=[spec(rect=None)])
    assert not be.views["b1"]["shown"] and "b1" in be.views  # kept alive


def test_sync_drops_views_the_host_no_longer_wants():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="sync", dpr=1, views=[])
    assert be.views == {}


def test_bye_and_second_hello_reap_views():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    hello(tabs)
    assert be.views == {}
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="bye")
    assert be.views == {} and not tabs.enabled
    tabs.host_gone()
    assert not tabs.enabled


def test_holes_over_cap_block_the_view():
    tabs, be, _ = make()
    hello(tabs)
    holes = [[i, 0, 5, 5, 0] for i in range(bp.MAX_HOLES + 1)]
    send(tabs, op="sync", dpr=1, views=[spec(holes=holes)])
    frame, hs, block, _dim = be.views["b1"]["placed"]
    assert block is True and len(hs) <= bp.MAX_HOLES


def test_nav_load_before_sync_is_first_page():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="nav", id="b1", do="load", url="https://example.org/")
    send(tabs, op="sync", dpr=1, views=[spec(url=None)])
    assert ("load", "b1", "https://example.org/") in be.calls
    send(tabs, op="nav", id="b1", do="reload")
    assert ("nav", "b1", "reload") in be.calls


def test_state_event_coalesced_and_deduped():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    be.events.clear()
    tabs.view_changed("b1")
    tabs.view_changed("b1")
    states = [e for e in be.events if e["type"] == "state"]
    assert len(states) == 1 and states[0]["id"] == "b1"
    be.events.clear()
    tabs.view_changed("b1")
    assert not [e for e in be.events if e["type"] == "state"]  # unchanged


def test_icon_budget_and_app_origin_refused():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    be.events.clear()
    tabs.view_icon("b1", "http://127.0.0.1:8765/x.png")
    assert be.events == []
    for i in range(bt.ICON_REPORTS + 3):
        tabs.view_icon("b1", f"https://example.com/{i}.png")
    assert len([e for e in be.events if e["type"] == "icon"]) == bt.ICON_REPORTS


def test_fail_ignores_aborted_and_crash_event():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    be.events.clear()
    tabs.view_failed("b1", bp.ERR_ABORTED, "https://example.com/", "cancelled")
    assert be.events == []
    tabs.view_failed("b1", -105, "https://nope.invalid/", "dns")
    assert be.events[-1]["type"] == "fail"
    tabs.view_crashed("b1")
    assert be.events[-1] == {"type": "crash", "id": "b1"}


def test_popup_needs_a_press_then_is_adopted():
    tabs, be, clock = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.popup("b1", "https://example.com/new") is None
    tabs.note_input("b1", "button")
    handle = tabs.popup("b1", "https://example.com/new")
    assert handle is not None
    opened = [e for e in be.events if e["type"] == "open"][-1]
    assert opened["view"] == "p1" and opened["from"] == "b1"
    # the press is spent
    assert tabs.popup("b1", "https://example.com/again") is None
    # adopted by the host's sync
    send(tabs, op="sync", dpr=1, views=[spec(), spec("p1", None)])
    assert "p1" in be.views
    # not adopted -> reaped
    tabs.note_input("b1", "button")
    tabs.popup("b1", "https://example.com/two")
    clock.t += bt.ADOPT_TTL_S + 5
    send(tabs, op="sync", dpr=1, views=[spec(), spec("p1", None)])
    assert "p2" not in be.views


def test_popup_scheme_refused_and_waiting_cap():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    tabs.note_input("b1", "button")
    assert tabs.popup("b1", "javascript:alert(1)") is None
    made = 0
    for _ in range(bt.MAX_WAITING_POPUPS + 2):
        tabs.note_input("b1", "button")
        made += tabs.popup("b1", "https://example.com/") is not None
    assert made == bt.MAX_WAITING_POPUPS


def test_open_tab_press_gated_and_unsourced_free():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.open_tab("https://example.com/", "b1") is False
    tabs.note_input("b1", "button")
    assert tabs.open_tab("https://example.com/", "b1") is True
    assert tabs.open_tab("file:///etc/passwd") is False
    assert tabs.open_tab("https://example.com/") is True


def test_downloads_one_per_press_plus_one_free_per_address():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.download_allowed("b1") is True       # the free one
    assert tabs.download_allowed("b1") is False
    tabs.note_input("b1", "button")
    assert tabs.download_allowed("b1") is True       # the press
    assert tabs.download_allowed("b1") is False
    assert tabs.download_allowed("nope") is False


def test_key_round_trip_and_default():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.takes_key("ctrl+t") is False  # nothing holds the keyboard
    send(tabs, op="focus", id="b1")
    assert tabs.takes_key("ctrl+t") is True
    key = [e for e in be.events if e["type"] == "key"][-1]
    assert key["combo"] == "ctrl+t"
    send(tabs, op="key", n=key["n"], handled=True)
    assert ("default_key", "ctrl+t") not in be.calls
    assert tabs.takes_key("ctrl+w") is True
    n = [e for e in be.events if e["type"] == "key"][-1]["n"]
    send(tabs, op="key", n=n, handled=False)
    assert ("default_key", "ctrl+w") in be.calls
    assert tabs.takes_key("ctrl+q") is False  # not named in hello
    assert tabs.takes_key("ctrl+t", repeat=True) is True


def test_hide_hands_keyboard_to_shell():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="focus", id="b1")
    send(tabs, op="sync", dpr=1, views=[spec(rect=None)])
    assert ("focus_shell",) in be.calls


def test_active_follows_shown_view():
    tabs, be, _ = make()
    hello(tabs)
    assert tabs.active() is None
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.active()["id"] == "b1"
    send(tabs, op="sync", dpr=1, views=[spec(rect=None)])
    assert tabs.active() is None


def test_zoom_only_on_web_pages_and_keyboard_view():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="nav", id="b1", do="zoom_in")
    assert ("zoom", "b1", 1) in be.calls
    assert tabs.zoom_keyboard_view(1) is False
    send(tabs, op="focus", id="b1")
    assert tabs.zoom_keyboard_view(-1) is True
    assert ("zoom", "b1", -1) in be.calls


def test_shot_event_shapes():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="shot", id="b1", n=3)
    shot = be.events[-1]
    assert shot["type"] == "shot" and shot["n"] == 3
    send(tabs, op="shot", id="zz", n=4)
    assert be.events[-1]["type"] == "shot" and be.events[-1]["n"] == 4


def test_hello_says_whether_the_backend_can_pick():
    tabs, be, _ = make()
    be.can_pick = False
    hello(tabs)
    assert be.events[-1]["pick"] is False


_PICKED = json.dumps({"id": "", "path": "div:nth-of-type(2)>a:nth-of-type(1)", "tag": "a",
                      "text": "Pricing", "rect": [5, 6, 70, 20]})


def test_pick_runs_the_script_at_the_point_and_answers_the_element():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    be.pick_answer = _PICKED
    send(tabs, op="pick", id="b1", n=7, x=30, y=40.5, w=300)
    call = [c for c in be.calls if c[0] == "evaluate"][-1]
    assert call[1] == "b1" and call[2].endswith("(30.0, 40.5, 300.0)")
    assert be.events[-1] == {"type": "pick", "id": "b1", "n": 7, "el": {
        "id": "", "path": "div:nth-of-type(2)>a:nth-of-type(1)", "tag": "a", "text": "Pricing",
        "rect": [5.0, 6.0, 70.0, 20.0]}}


def test_pick_reaches_a_view_hidden_behind_its_picture():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="sync", dpr=1, views=[spec(rect=None)])  # frozen: no slot rect
    assert not be.views["b1"]["shown"]
    be.pick_answer = _PICKED
    send(tabs, op="pick", id="b1", n=8, x=30, y=40, w=300)
    assert be.events[-1]["n"] == 8 and be.events[-1]["el"]["tag"] == "a"


def test_pick_is_always_answered_with_no_element_when_there_is_none():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec(), spec("b2", rect=None)])
    for vid, answer in (("b1", None), ("b1", "null"), ("b1", "{not json"), ("zz", _PICKED)):
        be.pick_answer = answer
        send(tabs, op="pick", id=vid, n=1, x=1, y=1, w=300)
        assert be.events[-1] == {"type": "pick", "id": vid, "n": 1, "el": None}
    be.can_pick = False
    be.pick_answer = _PICKED
    send(tabs, op="pick", id="b1", n=2, x=1, y=1, w=300)
    assert be.events[-1]["el"] is None


def test_pick_script_error_still_answers():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])

    def boom(h, source, done):
        raise RuntimeError("view gone")

    be.evaluate = boom
    send(tabs, op="pick", id="b1", n=3, x=1, y=1, w=300)
    assert be.events[-1] == {"type": "pick", "id": "b1", "n": 3, "el": None}


def test_permission_waits_for_the_answer_then_remembers():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    got = []
    tabs.decide_permission("geolocation", "https://example.com", "b1", got.append)
    tabs.decide_permission("geolocation", "https://example.com", "b1", got.append)
    assert got == [] and [c for c in be.calls if c[0] == "ask"] == [be.calls[-1]]
    be.asked(True)
    assert got == [True, True]
    tabs.decide_permission("geolocation", "https://example.com", "b1", got.append)
    assert got[-1] is True
    tabs.decide_permission("microphone", "https://example.com", "b1", got.append)
    assert len(got) == 3  # a new kind asks again
    be.asked(False)
    assert got[-1] is False


def test_dialogs_muted_from_second():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert tabs.dialog_shown("b1") is False
    assert tabs.dialog_shown("b1") is True
    tabs.mute_dialogs("b1")
    assert tabs.dialog_allowed("b1") is False


def test_devtools_and_external():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    send(tabs, op="devtools", id="b1")
    send(tabs, op="external", url="https://example.org/")
    assert ("inspector", "b1") in be.calls and ("external", "https://example.org/") in be.calls


def test_make_view_failure_is_a_tab_without_page():
    tabs, be, _ = make()
    hello(tabs)
    be.next_view_ok = False
    send(tabs, op="sync", dpr=1, views=[spec()])
    assert be.views == {}


def test_gdk_combo():
    assert bt.gdk_combo("t", True, False, False) == "ctrl+t"
    assert bt.gdk_combo("m", True, True, False) == "ctrl+shift+m"
    assert bt.gdk_combo("t", False, False, False) is None


def test_preference_browser_tabs(tmp_path):
    assert window_host.preference_browser_tabs(tmp_path) is False
    (tmp_path / "prefs.json").write_text('{"browser_tabs_enabled": true}')
    assert window_host.preference_browser_tabs(tmp_path) is True
    (tmp_path / "prefs.json").write_text('{"browser_tabs_enabled": "yes"}')
    assert window_host.preference_browser_tabs(tmp_path) is False
    (tmp_path / "prefs.json").write_text("{")
    assert window_host.preference_browser_tabs(tmp_path) is False


def test_message_text_reads_a_javascript_result_or_a_plain_value():
    from fused_render.supervisor._linux import browser_gtk

    class Value:
        def to_string(self):
            return "hi"

    class Result:
        def get_js_value(self):
            return Value()

    assert browser_gtk.message_text(Result()) == "hi"
    assert browser_gtk.message_text(Value()) == "hi"


def test_nonce_script_patches_the_handler_class_not_one_wrapper():
    from fused_render.supervisor._linux import browser_gtk

    script = browser_gtk.nonce_script("abc")
    assert "getPrototypeOf" in script and '"abc"' in script


def test_gtk_overlay_places_view_at_exactly_its_frame():
    """An overlay child gets its natural size, which a size request only
    floors: the backend answers `get-child-position` with the slot's rect."""
    from fused_render.supervisor._linux import browser_gtk as bg

    class Overlay:
        def __init__(self):
            self.handlers = {}

        def connect(self, name, fn):
            self.handlers[name] = fn

    class Alloc:
        x = y = width = height = 0

    overlay = Overlay()
    backend = bg.GtkBrowserBackend(None, None, overlay, None, None, lambda *_a: None)
    view, other = object(), object()
    bview = bg._BView("b1", view, None)
    backend._views[view] = bview
    handler = overlay.handlers["get-child-position"]

    a = Alloc()
    assert handler(overlay, view, a) is False  # not placed yet: the overlay decides
    bview.frame = (47, 91, 320, 1277)
    assert handler(overlay, view, a) is True
    assert (a.x, a.y, a.width, a.height) == (47, 91, 320, 1277)
    assert handler(overlay, other, Alloc()) is False
    bview.frame = None  # hidden
    assert handler(overlay, view, Alloc()) is False


def test_gtk_view_keeps_a_size_request_so_webkit_paints():
    """Without `set_size_request` WebKit leaves the page blank: `place` asks
    for the frame's size and no longer sets margins."""
    from fused_render.supervisor._linux import browser_gtk as bg

    class View:
        def __init__(self):
            self.calls = []

        def __getattr__(self, name):
            return lambda *a: self.calls.append((name, a))

    class Overlay:
        def connect(self, *_a):
            pass

        def set_overlay_pass_through(self, *_a):
            pass

        def queue_resize(self):
            pass

    backend = bg.GtkBrowserBackend(None, None, Overlay(), None, None, lambda *_a: None)
    backend._cairo = None
    view = View()
    bview = bg._BView("b1", view, None)
    backend.place(bview, (47, 91, 320, 1277), [], False, None)
    assert ("set_size_request", (320, 1277)) in view.calls
    assert not any(name.startswith("set_margin") for name, _ in view.calls)


def test_combined_permission_asks_each_kind_and_needs_every_grant():
    tabs, be, _ = make()
    hello(tabs)
    send(tabs, op="sync", dpr=1, views=[spec()])
    origin = "https://example.com"
    camera = []
    tabs.decide_permissions(["camera"], origin, "b1", camera.append)
    be.asked(True)
    assert camera == [True]
    both = []
    tabs.decide_permissions(["camera", "microphone"], origin, "b1", both.append)
    assert both == [] and "microphone" in be.calls[-1][1]  # the camera grant is reused
    be.asked(True)
    assert both == [True]
    denied = []
    tabs.decide_permissions(["screen", "microphone"], origin, "b1", denied.append)
    be.asked(False)
    assert denied == [False]
    nothing = []
    tabs.decide_permissions([], origin, "b1", nothing.append)
    assert nothing == [True]


def test_cut_away_holes_are_a_union_not_a_parity():
    import types

    import pytest

    cairo = pytest.importorskip("cairo")
    from fused_render.supervisor._linux import browser_gtk

    backend = object.__new__(browser_gtk.GtkBrowserBackend)
    backend._cairo = cairo
    handle = types.SimpleNamespace(
        holes=[(10, 10, 40, 40, 0), (30, 30, 40, 40, 0)], dim=(0, 0, 255, 0.5))
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, 100, 100)
    cr = cairo.Context(surface)

    def page(c):
        c.set_source_rgba(1, 0, 0, 1)
        c.paint()

    backend._paint_cut(handle, cr, page, 100, 100)
    pixels = surface.get_data()

    def alpha(x, y):
        return pixels[y * surface.get_stride() + x * 4 + 3]

    assert alpha(5, 5) == 255       # the page, under the scrim
    assert alpha(20, 20) == 0       # inside the first hole
    assert alpha(40, 40) == 0       # inside both holes: still cut away
    assert alpha(60, 60) == 0       # inside the second hole
