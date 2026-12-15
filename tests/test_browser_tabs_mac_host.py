"""The macOS browser-tab host (browser_tabs/mac_host.py, host_logic.py) against
fake views, windows and a hand-run main thread: no AppKit, so every decision
is checked on every OS. What only a Mac can show (the views really moving
between windows, CEF's answers) is not here."""
from __future__ import annotations

import json
import types

import pytest

from fused_render import window_policy as wp
from fused_render.browser_tabs import host, host_logic, mac_host, tabs
from fused_render.browser_tabs.host import NO_ENGINE, HostUnavailable
from fused_render.browser_tabs.host_logic import (
    CLOSED,
    HIDDEN,
    PLACED,
    UNKNOWN,
    OnceCallback,
    ReleaseProbe,
    StateTracker,
    TabCore,
)
from tests._browser_tabs_fake import PID, FakeHost, FakeProfiles

TAB = "bt_0123456789ab"
TAB2 = "bt_ba9876543210"


# ---- fakes -------------------------------------------------------------------------

class Main:
    """The main thread, run by hand: `after` queues, `run()` drains (FIFO)."""

    def __init__(self):
        self.queue = []
        self.delayed = []

    def after(self, fn):
        self.queue.append(fn)

    def later(self, delay, fn):
        self.delayed.append((delay, fn))

    def run(self):
        n = 0
        while self.queue:
            self.queue.pop(0)()
            n += 1
        return n

    def run_delayed(self):
        todo, self.delayed = self.delayed, []
        for _d, fn in todo:
            fn()
        self.run()


class URL:
    def __init__(self, s):
        self.s = s

    def absoluteString(self):
        return self.s


class View:
    def __init__(self, cache, downloads):
        self.cache, self.downloads = cache, downloads
        self.url, self.t, self.loading, self.back, self.fwd = "about:blank", "", False, False, False
        self.loads, self.calls, self.closed, self.reloads = [], [], False, 0
        self.parent, self.frame, self.mask = None, None, None

    def URL(self):
        return URL(self.url) if self.url is not None else None

    def title(self):
        return self.t

    def isLoading(self):
        return self.loading

    def canGoBack(self):
        return self.back

    def canGoForward(self):
        return self.fwd


class Parent:
    def __init__(self, name, height=900.0, flipped=True):
        self.name, self.height, self.flipped = name, height, flipped
        self.children = []


class Ops:
    def __init__(self):
        self.views = []
        self.hidden = Parent("hidden", 800.0, False)
        self.log = []
        self.refuse_view = False
        self.raise_on_call = None

    def make_view(self, cache, downloads):
        if self.refuse_view:
            return None
        v = View(cache, downloads)
        self.views.append(v)
        return v

    def make_delegate(self, core, tab_id):
        return types.SimpleNamespace(core=core, tab_id=tab_id, attached=False)

    def attach(self, view, delegate):
        delegate.attached = True
        self.log.append(("attach", view))

    def detach(self, view, delegate):
        delegate.attached = False
        self.log.append(("detach", view))

    def hidden_parent(self):
        return self.hidden

    def parent_for(self, window_key):
        return getattr(window_key, "content", None)

    def parent_geometry(self, parent):
        return parent.height, parent.flipped

    def move(self, view, parent, frame, mask):
        if view.parent is not None:
            view.parent.children.remove(view)
        parent.children.append(view)
        view.parent, view.frame, view.mask = parent, frame, mask
        self.log.append(("move", parent.name, frame, mask))

    def set_frame(self, view, frame):
        view.frame = frame
        self.log.append(("frame", frame))

    def remove(self, view):
        if view.parent is not None:
            view.parent.children.remove(view)
            view.parent = None
        self.log.append(("remove", view))

    def load(self, view, url):
        view.loads.append(url)

    def reload(self, view):
        view.reloads += 1

    def go_back(self, view):
        self.log.append(("back", view))

    def go_forward(self, view):
        self.log.append(("forward", view))

    def stop(self, view):
        self.log.append(("stop", view))

    def call_devtools(self, view, method, params_json, handler):
        if self.raise_on_call:
            raise self.raise_on_call
        view.calls.append((method, json.loads(params_json), handler))

    def close_view(self, view):
        view.closed = True


def _window(name="w1", height=900.0, flipped=True, host_page=True):
    return types.SimpleNamespace(content=Parent(name, height, flipped), workspace_host=host_page,
                                 ns=object())


@pytest.fixture
def core():
    main, ops = Main(), Ops()
    c = TabCore(ops, later=main.after, later_after=main.later, clock=lambda: c.now)
    c.now = 0.0
    states, events = [], []
    c.set_state_sink(lambda tab_id, d: states.append((tab_id, d)))
    c.main, c.ops_, c.states, c.events = main, ops, states, events
    return c


def _result_box():
    got = []
    return got, OnceCallback(lambda r, e: got.append((r, e)))


# ---- geometry ----------------------------------------------------------------------

def test_a_css_rect_maps_as_is_into_a_flipped_parent_and_mirrored_otherwise():
    r = {"x": 10, "y": 40, "w": 300, "h": 200}
    assert host_logic.frame_for_rect(r, 900, True) == (10, 40, 300, 200)
    assert host_logic.frame_for_rect(r, 900, False) == (10, 900 - 40 - 200, 300, 200)
    assert host_logic.autoresize_mask(True) == host_logic.NS_VIEW_MAX_Y_MARGIN
    assert host_logic.autoresize_mask(False) == host_logic.NS_VIEW_MIN_Y_MARGIN


# ---- the engine's answers ----------------------------------------------------------

def test_a_result_callback_runs_once_and_never_raises():
    got = []

    def boom(r, e):
        got.append((r, e))
        raise ValueError("receiver bug")
    cb = OnceCallback(boom)
    assert cb({"a": 1}, None) is True  # the exception is logged, not raised
    assert cb(None, "late") is False
    assert got == [({"a": 1}, None)] and cb.done


def test_engine_results_errors_and_events_decode():
    assert host_logic.decode_result('{"x": 1}', None) == ({"x": 1}, None)
    assert host_logic.decode_result(None, None) == ({}, None)
    assert host_logic.decode_result("[1]", None) == ({}, None)
    assert host_logic.decode_result("{nope", None) == (None, "the browser answered something that is not JSON")
    assert host_logic.decode_result(None, '{"code": -32000, "message": "No node with given id"}') == (
        None, "No node with given id")
    assert host_logic.decode_result(None, "browser closed") == (None, "browser closed")
    assert host_logic.decode_error('{"code": 1}') == '{"code": 1}'
    assert host_logic.decode_event("Page.loadEventFired", '{"timestamp": 1}') == (
        "Page.loadEventFired", {"timestamp": 1})
    assert host_logic.decode_event("X.y", "") == ("X.y", {})
    assert host_logic.decode_event("X.y", "{bad") is None
    assert host_logic.decode_event("", "{}") is None


# ---- state -------------------------------------------------------------------------

def test_state_reports_only_changes_and_hides_the_first_about_blank():
    tr = StateTracker("https://a.test/")
    blank = {"url": "about:blank", "title": "about:blank", "loading": False, "can_back": False,
             "can_forward": False}
    assert tr.diff(blank) == {"loading": False, "can_back": False, "can_forward": False}
    assert tr.diff(dict(blank, loading=True)) == {"loading": True}
    real = dict(blank, url="https://a.test/", title="A", loading=False)
    assert tr.diff(real) == {"url": "https://a.test/", "title": "A", "loading": False}
    assert tr.diff(real) == {}
    # Once the page showed something, a later about:blank is real news.
    assert tr.diff(dict(real, url="about:blank")) == {"url": "about:blank"}


def test_a_tab_opened_on_about_blank_reports_it():
    tr = StateTracker("about:blank")
    assert tr.diff({"url": "about:blank", "title": ""}) == {"url": "about:blank", "title": ""}


def test_context_menu_says_new_tab_and_drops_what_cannot_open():
    f = host_logic.tab_context_menu_title
    assert f("WKMenuItemIdentifierOpenLinkInNewWindow", link_url="https://a.test/x",
             proposed="Open Link in New Window") == "Open Link in New Tab"
    assert f("WKMenuItemIdentifierOpenImageInNewWindow", image_url="blob:https://a.test/1",
             proposed="Open Image in New Window") is None
    assert f("WKMenuItemIdentifierOpenMediaInNewWindow", media_url="http://a.test/v.mp4",
             proposed="x") == "Open Media in New Tab"
    assert f("WKMenuItemIdentifierCopy", proposed="Copy") == "Copy"
    assert f(None, proposed="Inspect Element") == "Inspect Element"


def test_release_probe_waits_for_the_engine_then_a_grace():
    now = [0.0]
    answers = iter([True, None, False, False, True, False, False])
    p = ReleaseProbe(lambda: next(answers), grace_s=0.5, clock=lambda: now[0])
    assert p() is False          # in use
    assert p() is False          # no answer: not known to be free
    assert p() is False          # free, grace starts
    now[0] = 0.6
    assert p() is True
    assert p() is False          # in use again (reopened): the grace starts over
    now[0] = 0.7
    assert p() is False
    now[0] = 1.3
    assert p() is True


def test_release_probe_treats_a_failing_engine_as_in_use():
    def boom():
        raise RuntimeError("no engine")
    assert ReleaseProbe(boom, grace_s=0)() is False


# ---- the per-tab machine: lifecycle --------------------------------------------------

def test_create_makes_a_hidden_view_with_its_delegate_and_loads(core):
    core.create(TAB, "/root/tab-bp_x", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    assert (v.cache, v.downloads) == ("/root/tab-bp_x", "/dl")
    assert v.parent is core.ops_.hidden and v.frame == (0, 0, 1280, 800) and v.mask == 0
    assert core.tabs[TAB].delegate.attached and core.tabs[TAB].state == HIDDEN
    assert v.loads == ["https://a.test/"]
    assert core.states == []


def test_a_view_the_engine_refuses_reports_closed(core):
    core.ops_.refuse_view = True
    core.create(TAB, "/elsewhere/x", "https://a.test/", "/dl")
    assert core.states == [(TAB, {"closed": True})] and TAB not in core.tabs


def test_a_view_that_fails_to_set_up_is_closed_and_reported(core):
    def broken(view, url):
        raise RuntimeError("no")
    core.ops_.load = broken
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    assert core.states == [(TAB, {"closed": True})]
    assert core.ops_.views[0].closed
    core.main.run()
    assert TAB not in core.tabs


def test_close_fails_pending_calls_detaches_and_drops_the_view_a_turn_later(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "Runtime.evaluate", {"expression": "1"}, cb)
    v = core.ops_.views[0]
    core.close(TAB)
    assert got == [(None, CLOSED)]
    assert v.closed and ("detach", v) in core.ops_.log
    assert TAB in core.tabs and v.parent is core.ops_.hidden  # the engine may still be inside a call
    core.main.run()
    assert TAB not in core.tabs and v.parent is None
    # The engine's late reply after teardown changes nothing.
    v.calls[0][2]('{"result": {}}', None)
    assert got == [(None, CLOSED)]
    assert core.states == []  # the registry closed it: nothing reported back


def test_create_again_replaces_the_old_view(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.create(TAB, "/r/t", "https://b.test/", "/dl")
    old, new = core.ops_.views
    assert old.closed and not new.closed
    core.main.run()
    assert core.tabs[TAB].view is new


def test_shutdown_closes_every_view_and_tells_the_registry_nothing(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.create(TAB2, "/r/t", "about:blank", "/dl")
    core.shutdown()
    core.main.run()
    assert all(v.closed for v in core.ops_.views) and core.tabs == {} and core.states == []


# ---- placement -------------------------------------------------------------------------

def test_place_moves_into_the_window_above_the_shell_view_then_resizes_in_place(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    w = _window()
    core.place(TAB, w, {"x": 0, "y": 80, "w": 600, "h": 400})
    v = core.ops_.views[0]
    assert v.parent is w.content and v.frame == (0, 80, 600, 400)
    assert v.mask == host_logic.NS_VIEW_MAX_Y_MARGIN and core.tabs[TAB].state == PLACED
    moves = sum(1 for e in core.ops_.log if e[0] == "move")
    core.place(TAB, w, {"x": 0, "y": 80, "w": 700, "h": 420})
    assert core.ops_.log[-1] == ("frame", (0, 80, 700, 420))
    assert sum(1 for e in core.ops_.log if e[0] == "move") == moves  # resized, not re-parented
    assert core.is_shown(TAB) and core.placed_in(w) == [TAB]


def test_place_in_an_unflipped_parent_counts_from_the_top(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    w = _window(height=1000, flipped=False)
    core.place(TAB, w, {"x": 5, "y": 100, "w": 300, "h": 200})
    v = core.ops_.views[0]
    assert v.frame == (5, 700, 300, 200) and v.mask == host_logic.NS_VIEW_MIN_Y_MARGIN


def test_hide_moves_back_to_the_hidden_window_alive_at_its_size(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    w = _window()
    core.place(TAB, w, {"x": 0, "y": 0, "w": 640, "h": 480})
    core.place(TAB, w, None)
    v = core.ops_.views[0]
    assert v.parent is core.ops_.hidden and not v.closed
    assert v.frame == (0, 800 - 480, 640, 480)  # the hidden content view is not flipped
    assert core.tabs[TAB].state == HIDDEN and not core.is_shown(TAB)


def test_a_tab_moves_between_two_windows(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    a, b = _window("a"), _window("b")
    core.place(TAB, a, {"x": 0, "y": 0, "w": 10, "h": 10})
    core.place(TAB, b, {"x": 1, "y": 2, "w": 30, "h": 40})
    v = core.ops_.views[0]
    assert v.parent is b.content and v not in a.content.children and v.frame == (1, 2, 30, 40)


def test_a_window_without_content_hides_the_tab(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.place(TAB, _window(), {"x": 0, "y": 0, "w": 10, "h": 10})
    core.place(TAB, types.SimpleNamespace(), {"x": 0, "y": 0, "w": 10, "h": 10})
    assert core.ops_.views[0].parent is core.ops_.hidden


def test_a_closing_window_hands_its_tabs_back_to_the_hidden_window(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.create(TAB2, "/r/t", "about:blank", "/dl")
    a, b = _window("a"), _window("b")
    core.place(TAB, a, {"x": 0, "y": 0, "w": 10, "h": 10})
    core.place(TAB2, b, {"x": 0, "y": 0, "w": 10, "h": 10})
    core.window_gone(a)
    v1, v2 = core.ops_.views
    assert v1.parent is core.ops_.hidden and not v1.closed
    assert v2.parent is b.content


def test_a_rect_for_a_view_not_made_yet_is_applied_when_it_is(core):
    w = _window()
    core.place(TAB, w, {"x": 3, "y": 4, "w": 50, "h": 60})
    core.create(TAB, "/r/t", "about:blank", "/dl")
    assert core.ops_.views[0].parent is w.content and core.ops_.views[0].frame == (3, 4, 50, 60)


def test_a_waiting_rect_is_dropped_by_a_hide_or_its_window_closing(core):
    w = _window()
    core.place(TAB, w, {"x": 3, "y": 4, "w": 50, "h": 60})
    core.place(TAB, w, None)
    core.place(TAB2, w, {"x": 3, "y": 4, "w": 50, "h": 60})
    core.window_gone(w)
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.create(TAB2, "/r/t", "about:blank", "/dl")
    assert all(v.parent is core.ops_.hidden for v in core.ops_.views)


def test_a_closing_tab_is_not_placed(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.close(TAB)
    core.place(TAB, _window(), {"x": 0, "y": 0, "w": 10, "h": 10})
    assert core.ops_.views[0].parent is core.ops_.hidden


def test_a_close_that_runs_inside_a_resize_is_not_undone(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    w = _window()
    real_move = core.ops_.move

    def move_and_close(view, parent, frame, mask):
        real_move(view, parent, frame, mask)
        core.close(TAB)  # the engine ran queued work (a close) inside setFrame:
    core.ops_.move = move_and_close
    core.place(TAB, w, {"x": 0, "y": 0, "w": 10, "h": 10})
    assert core.tabs[TAB].state == host_logic.CLOSING


# ---- CDP -------------------------------------------------------------------------------

def test_send_answers_once_with_the_decoded_result(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "Runtime.evaluate", {"expression": "1+1"}, cb)
    method, params, handler = core.ops_.views[0].calls[0]
    assert (method, params) == ("Runtime.evaluate", {"expression": "1+1"})
    handler('{"result": {"value": 2}}', None)
    handler('{"result": {"value": 3}}', None)  # a duplicate reply is dropped
    assert got == [({"result": {"value": 2}}, None)]


def test_send_passes_the_protocols_error_message(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "DOM.resolveNode", {}, cb)
    core.ops_.views[0].calls[0][2](None, '{"code": -32000, "message": "No node with given id"}')
    assert got == [(None, "No node with given id")]


def test_send_to_an_unknown_or_closing_tab_answers_at_once(core):
    got, cb = _result_box()
    core.send(TAB, "Page.enable", {}, cb)
    assert got == [(None, UNKNOWN)]
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.close(TAB)
    got, cb = _result_box()
    core.send(TAB, "Page.enable", {}, cb)
    assert got == [(None, CLOSED)]


def test_send_with_unserialisable_params_or_a_refusing_engine_answers_an_error(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "X.y", {"a": object()}, cb)
    assert got[0][0] is None and got[0][1].startswith("bad params")
    core.ops_.raise_on_call = RuntimeError("selector missing")
    got, cb = _result_box()
    core.send(TAB, "X.y", {}, cb)
    assert got == [(None, "the engine refused the call (selector missing)")]
    assert core.tabs[TAB].pending == {}


def test_a_call_before_the_browser_exists_is_retried_until_it_does(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "Page.enable", {}, cb)
    v = core.ops_.views[0]
    v.calls[0][2](None, "no browser")
    assert got == [] and len(core.main.delayed) == 1
    core.main.run_delayed()
    assert len(v.calls) == 2
    v.calls[1][2]("{}", None)
    assert got == [({}, None)]


def test_no_browser_past_the_wait_is_an_error(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "Page.enable", {}, cb)
    core.now = host_logic.NO_BROWSER_WAIT_S + 1
    core.ops_.views[0].calls[0][2](None, "no browser")
    assert got == [(None, "no browser")] and core.main.delayed == []


def test_a_retry_waiting_when_the_tab_closes_is_not_sent(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    got, cb = _result_box()
    core.send(TAB, "Page.enable", {}, cb)
    v = core.ops_.views[0]
    v.calls[0][2](None, "no browser")
    core.close(TAB)
    core.main.run_delayed()
    assert len(v.calls) == 1 and got == [(None, CLOSED)]


def test_events_reach_the_tabs_sink_until_it_is_detached(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    seen = []
    core.set_event_sink(TAB, lambda m, p: seen.append((m, p)))
    core.on_event(TAB, "Page.loadEventFired", '{"timestamp": 2}')
    core.on_event(TAB, "Bad.json", "{x")
    core.on_event(TAB2, "Page.loadEventFired", "{}")  # another tab: not this sink
    core.set_event_sink(TAB, None)
    core.on_event(TAB, "Page.frameNavigated", "{}")
    assert seen == [("Page.loadEventFired", {"timestamp": 2})]


def test_a_failing_event_sink_does_not_reach_the_engine(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")

    def boom(m, p):
        raise RuntimeError("receiver bug")
    core.set_event_sink(TAB, boom)
    core.on_event(TAB, "Page.loadEventFired", "{}")  # no exception


def test_a_detached_agent_is_told_to_the_running_transport(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    seen = []
    core.set_event_sink(TAB, lambda m, p: seen.append((m, p)))
    core.on_detach(TAB)
    assert seen == [("Inspector.detached", {"reason": "devtools agent detached"})]


# ---- what the view reports ---------------------------------------------------------------

def test_kvo_is_coalesced_and_reported_a_turn_later_as_changes(core):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    v.url, v.t, v.loading = "https://a.test/", "A", True
    for _ in range(3):
        core.on_view_changed(TAB)
    assert core.states == []
    assert core.main.run() == 1
    assert core.states == [(TAB, {"url": "https://a.test/", "title": "A", "loading": True,
                                  "can_back": False, "can_forward": False})]
    v.loading, v.back = False, True
    core.on_view_changed(TAB)
    core.main.run()
    assert core.states[-1] == (TAB, {"loading": False, "can_back": True})


def test_the_first_about_blank_is_not_reported_over_the_opened_url(core):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    core.on_view_changed(TAB)
    core.main.run()
    assert "url" not in core.states[0][1]


def test_a_popup_with_a_gesture_asks_the_registry_for_a_tab(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.on_popup(TAB, "https://b.test/", True)
    core.on_popup(TAB, "https://ads.test/", False)  # a script's own popup: dropped
    core.on_popup(TAB, "", True)
    assert core.states == [(TAB, {"popup_url": "https://b.test/"})]


def test_window_close_from_the_page_closes_the_tab_through_the_registry_a_turn_later(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.on_close_request(TAB)
    # Inside the engine's own close callback nothing is torn down: a later main-thread turn does it.
    assert core.states == [] and not core.ops_.views[0].closed
    core.on_close_request(TAB)
    core.main.run()
    assert core.states == [(TAB, {"closed": True})] and core.ops_.views[0].closed


def test_a_renderer_crash_reloads_once_then_closes(core):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    v.url = "https://a.test/page"
    got, cb = _result_box()
    core.send(TAB, "Runtime.evaluate", {}, cb)
    core.on_crash(TAB)
    assert v.loads[-1] == "https://a.test/page" and not v.closed
    assert got == [(None, "the page's renderer stopped")]
    core.on_crash(TAB)
    assert not v.closed  # not inside the engine's callback
    core.main.run()
    assert v.closed and core.states[-1] == (TAB, {"closed": True})


def test_a_failed_navigation_rereads_the_state(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    core.on_nav_failed(TAB, -105, "https://nope.test/", "NAME_NOT_RESOLVED")
    assert core.main.run() == 1


def test_a_file_picker_only_for_a_tab_the_user_sees(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    assert core.may_open_panel(TAB) is False
    core.place(TAB, _window(), {"x": 0, "y": 0, "w": 10, "h": 10})
    assert core.may_open_panel(TAB) is True


def test_reports_from_a_closing_tab_are_dropped(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    seen = []
    core.set_event_sink(TAB, lambda m, p: seen.append(m))
    core.close(TAB)
    core.on_event(TAB, "Page.loadEventFired", "{}")
    core.on_popup(TAB, "https://b.test/", True)
    core.on_view_changed(TAB)
    core.on_crash(TAB)
    core.main.run()
    assert seen == [] and core.states == []


def test_navigation_calls_reach_the_view(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    v = core.ops_.views[0]
    core.navigate(TAB, "https://c.test/")
    core.back(TAB)
    core.forward(TAB)
    core.reload(TAB)
    core.stop(TAB)
    assert v.loads[-1] == "https://c.test/" and v.reloads == 1
    assert [e[0] for e in core.ops_.log[-3:]] == ["back", "forward", "stop"]
    core.navigate(TAB2, "https://c.test/")  # unknown: nothing


# ---- the host: thread hop ------------------------------------------------------------------

def _host(ready=True, main_thread=False):
    main, ops = Main(), Ops()
    h = mac_host.MacTabHost(ops=ops, call_after=main.after, call_later=main.later,
                            is_main=lambda: main_thread, ready=lambda: ready,
                            in_use=lambda path: path == "/busy")
    return h, main, ops


def test_host_calls_from_a_server_thread_return_before_the_main_thread_runs():
    h, main, ops = _host()
    h.create(TAB, "/r/t", "https://a.test/", "/dl")
    got = []
    h.send(TAB, "Page.enable", {}, lambda r, e: got.append((r, e)))
    h.navigate(TAB, "https://b.test/")
    assert ops.views == [] and got == []
    main.run()
    v = ops.views[0]
    assert v.loads == ["https://a.test/", "https://b.test/"]
    v.url = "https://a.test/"  # the first URL committed: the held call goes out
    main.run_delayed()
    v.calls[0][2]("{}", None)
    assert got == [({}, None)]


def test_host_send_without_a_main_thread_answers_once_with_an_error():
    def no_loop(fn):
        raise RuntimeError("no run loop")
    h = mac_host.MacTabHost(ops=Ops(), call_after=no_loop, is_main=lambda: False, ready=lambda: True)
    got = []
    h.send(TAB, "Page.enable", {}, lambda r, e: got.append((r, e)))
    assert len(got) == 1 and got[0][0] is None and "no run loop" in got[0][1]
    with pytest.raises(HostUnavailable):
        h.create(TAB, "/r/t", "about:blank", "/dl")


def test_host_usable_follows_the_engine_and_shutdown():
    h, main, _ = _host(ready=False)
    assert h.usable() == (False, NO_ENGINE)
    h, main, _ = _host(ready=True)
    assert h.usable() == (True, "")
    h.create(TAB, "/r/t", "about:blank", "/dl")
    main.run()
    h.shutdown()
    main.run()
    assert h.usable() == (False, NO_ENGINE)
    got = []
    h.send(TAB, "Page.enable", {}, lambda r, e: got.append((r, e)))
    assert got == [(None, NO_ENGINE)]
    with pytest.raises(HostUnavailable):
        h.navigate(TAB, "https://a.test/")


def test_the_default_host_is_not_usable_outside_the_app():
    h = mac_host.MacTabHost(ops=Ops(), call_after=lambda fn: None)
    assert h.usable() == (False, NO_ENGINE)


def test_place_runs_at_once_on_the_main_thread_and_hops_from_elsewhere():
    h, main, ops = _host(main_thread=True)
    h.create(TAB, "/r/t", "about:blank", "/dl")
    main.run()
    w = _window()
    h.place(TAB, w, {"x": 0, "y": 0, "w": 10, "h": 10})
    assert ops.views[0].parent is w.content  # no turn needed
    h.window_gone(w)
    assert ops.views[0].parent is ops.hidden
    h2, main2, ops2 = _host(main_thread=False)
    h2.create(TAB, "/r/t", "about:blank", "/dl")
    h2.place(TAB, w, {"x": 0, "y": 0, "w": 10, "h": 10})
    main2.run()
    assert ops2.views[0].parent is w.content


def test_a_failing_main_thread_step_does_not_escape_into_the_run_loop():
    h, main, _ = _host()

    def broken(*a):
        raise RuntimeError("bug")
    h.core.navigate = broken
    h.navigate(TAB, "https://a.test/")
    main.run()  # logged, not raised


def test_profile_in_use_hops_to_the_main_thread_and_gives_up_bounded(monkeypatch):
    h = mac_host.MacTabHost(ops=Ops(), call_after=lambda fn: fn(), is_main=lambda: False,
                            ready=lambda: True, in_use=lambda path: path == "/busy")
    assert h.profile_in_use("/busy") is True and h.profile_in_use("/free") is False
    probe = h.release_probe("/free")
    assert isinstance(probe, ReleaseProbe)
    monkeypatch.setattr(mac_host, "PROBE_WAIT_S", 0.01)
    stuck = mac_host.MacTabHost(ops=Ops(), call_after=lambda fn: None, is_main=lambda: False,
                                ready=lambda: True, in_use=lambda path: False)
    assert stuck.profile_in_use("/free") is None  # the main thread never ran it: not known


# ---- the window layer's entry points ---------------------------------------------------------

class PlacingHost(FakeHost):
    def __init__(self):
        super().__init__()
        self.placed, self.gone = [], []

    def place(self, tab_id, window_key, rect):
        self.placed.append((tab_id, window_key, rect))

    def window_gone(self, window_key):
        self.gone.append(window_key)


@pytest.fixture
def placing():
    h = PlacingHost()
    host.set_host(h)
    yield h
    host.set_host(None)


def test_only_a_workspace_host_shows_a_known_tab_and_a_hide_always_counts(placing):
    known = {TAB}.__contains__

    def lookup(t):
        return {"id": t} if known(t) else None
    rect = {"x": 0, "y": 0, "w": 10, "h": 10}
    hostwin, page = _window(host_page=True), _window(host_page=False)
    mac_host.place_from_window(hostwin, {"id": TAB, "rect": rect}, known=lookup)
    mac_host.place_from_window(page, {"id": TAB, "rect": rect}, known=lookup)
    mac_host.place_from_window(page, {"id": TAB, "rect": None}, known=lookup)
    mac_host.place_from_window(hostwin, {"id": TAB2, "rect": rect}, known=lookup)
    assert placing.placed == [(TAB, hostwin, rect), (TAB, page, None)]


def test_window_entry_points_are_no_ops_without_the_engine_host():
    host.set_host(None)
    mac_host.place_from_window(_window(), {"id": TAB, "rect": None}, known=lambda t: {"id": t})
    mac_host.window_gone(_window())  # NullHost has no window_gone: nothing happens


def test_window_gone_reaches_the_host(placing):
    w = _window()
    mac_host.window_gone(w)
    assert placing.gone == [w]


def test_install_once_and_uninstall_puts_the_null_host_back(monkeypatch):
    made = []

    class Quiet(mac_host.MacTabHost):
        def __init__(self):
            super().__init__(ops=Ops(), call_after=lambda fn: None, ready=lambda: True)
            made.append(self)
    monkeypatch.setattr(mac_host, "MacTabHost", Quiet)
    from fused_render.browser_tabs import profiles

    monkeypatch.setattr(profiles, "seal_pending", lambda: 0)
    monkeypatch.setattr(mac_host, "_installed", {})
    try:
        h = mac_host.install()
        assert mac_host.install() is h and host.get_host() is h and len(made) == 1
        mac_host.uninstall()
        assert isinstance(host.get_host(), host.NullHost) and h._shut
    finally:
        host.set_host(None)


# ---- the page's message --------------------------------------------------------------------

def _msg(obj):
    return "browser:" + json.dumps(obj)


@pytest.mark.parametrize("body, want", [
    (_msg({"id": TAB, "rect": {"x": 10, "y": 20, "w": 300, "h": 200}}),
     {"id": TAB, "rect": {"x": 10, "y": 20, "w": 300, "h": 200}}),
    (_msg({"id": TAB, "rect": None}), {"id": TAB, "rect": None}),
    (_msg({"rect": {"h": 2, "w": 1, "y": 0.4, "x": 1.6}, "id": TAB}),
     {"id": TAB, "rect": {"x": 2, "y": 0, "w": 1, "h": 2}}),
    (_msg({"id": TAB, "rect": {"x": 0, "y": 0, "w": 0, "h": 50}}), {"id": TAB, "rect": None}),
    (_msg({"id": TAB, "rect": {"x": -5e9, "y": 1e9, "w": 1e12, "h": 10}}),
     {"id": TAB, "rect": {"x": -100000, "y": 100000, "w": 100000, "h": 10}}),
])
def test_a_browser_message_is_a_placement(body, want):
    assert wp.workspace_message(body, 1777) == ("browser", want)


@pytest.mark.parametrize("body", [
    "browser:",
    "browser:null",
    "browser:[]",
    "browser:{nope",
    'browser:"bt_0123456789ab"',
    _msg({"id": TAB}),
    _msg({"rect": None}),
    _msg({"id": TAB, "rect": None, "extra": 1}),
    _msg({"id": "bt_0123456789AB", "rect": None}),
    _msg({"id": "bt_0123456789a", "rect": None}),
    _msg({"id": "../../etc", "rect": None}),
    _msg({"id": 7, "rect": None}),
    _msg({"id": TAB, "rect": {"x": 0, "y": 0, "w": 10}}),
    _msg({"id": TAB, "rect": {"x": 0, "y": 0, "w": 10, "h": 10, "z": 1}}),
    _msg({"id": TAB, "rect": {"x": "0", "y": 0, "w": 10, "h": 10}}),
    _msg({"id": TAB, "rect": {"x": True, "y": 0, "w": 10, "h": 10}}),
    _msg({"id": TAB, "rect": {"x": None, "y": 0, "w": 10, "h": 10}}),
    _msg({"id": TAB, "rect": {"x": 0, "y": 0, "w": -1, "h": 10}}),
    _msg({"id": TAB, "rect": [0, 0, 10, 10]}),
    'browser:{"id": "bt_0123456789ab", "rect": {"x": NaN, "y": 0, "w": 10, "h": 10}}',
    'browser:{"id": "bt_0123456789ab", "rect": {"x": Infinity, "y": 0, "w": 10, "h": 10}}',
    'browser:{"id": "bt_0123456789ab", "rect": {"x": 1e999, "y": 0, "w": 10, "h": 10}}',
    'browser:{"id": "bt_0123456789ab", "rect": {"x": 1' + "0" * 400 + ', "y": 0, "w": 10, "h": 10}}',
    _msg({"id": TAB, "rect": None, "pad": "x" * 600}),
    "Browser:" + json.dumps({"id": TAB, "rect": None}),
    " browser:" + json.dumps({"id": TAB, "rect": None}),
])
def test_anything_else_on_the_browser_channel_is_ignored(body):
    assert wp.workspace_message(body, 1777) == ("ignore", None)


# ---- the registry asks the host for its release probe ----------------------------------------

class ProbingHost(FakeHost):
    def __init__(self):
        super().__init__()
        self.asked = []

    def release_probe(self, cache_path):
        self.asked.append(cache_path)
        return "the-probe"


class RecordingProfiles(FakeProfiles):
    def __init__(self, *a):
        super().__init__(*a)
        self.kwargs = []

    def cache_path(self, pid):
        return f"{self.root}/tab-{pid}"

    def release(self, pid, **kw):
        self.kwargs.append(kw)
        super().release(pid, **kw)


@pytest.fixture
def registry(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:1777")
    prof = RecordingProfiles(str(tmp_path), {PID})
    monkeypatch.setattr(tabs, "profiles", prof)
    tabs.reset_for_tests()
    yield prof
    tabs.reset_for_tests()
    host.set_host(None)


def test_a_tab_close_seals_on_the_engines_own_release_signal(registry, tmp_path):
    h = ProbingHost()
    host.set_host(h)
    t = tabs.open_tab(PID)
    tabs.close_tab(t["id"])
    assert tabs.wait_background(10)
    assert h.asked == [f"{tmp_path}/tab-{PID}"]
    assert registry.kwargs == [{"files_released": "the-probe"}]


def test_a_host_without_a_probe_leaves_the_file_probe(registry):
    host.set_host(FakeHost())
    t = tabs.open_tab(PID)
    tabs.close_tab(t["id"])
    assert tabs.wait_background(10)
    assert registry.kwargs == [{"files_released": None}]


def test_a_view_reported_closed_from_inside_create_still_releases_its_profile(registry):
    class RefusingHost(FakeHost):
        def create(self, tab_id, cache_path, url, downloads_dir):
            super().create(tab_id, cache_path, url, downloads_dir)
            self.state(tab_id, closed=True)  # the engine refused the folder
    host.set_host(RefusingHost())
    with pytest.raises(HostUnavailable):
        tabs.open_tab(PID)
    assert tabs.wait_background(10)
    assert registry.count(PID) == 0


# ---- review fixes: the first URL, load errors, logs -------------------------------------------

def test_cdp_waits_for_the_first_url_before_reaching_the_view(core):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    got, cb = _result_box()
    core.send(TAB, "Page.navigate", {"url": "https://b.test/"}, cb)
    assert v.calls == [] and len(core.main.delayed) == 1  # still on about:blank: held, retried
    core.main.run_delayed()
    assert v.calls == []
    v.url = "https://a.test/"  # the held first URL committed
    core.main.run_delayed()
    assert [c[0] for c in v.calls] == ["Page.navigate"]
    core.send(TAB, "Runtime.evaluate", {}, _result_box()[1])
    assert len(v.calls) == 2  # ready now: no more waiting


def test_the_first_url_wait_is_bounded_and_skipped_for_about_blank(core):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    core.send(TAB, "Page.enable", {}, _result_box()[1])
    assert v.calls == []
    core.now = host_logic.FIRST_URL_WAIT_S  # the engine never committed it: go anyway
    core.main.run_delayed()
    assert [c[0] for c in v.calls] == ["Page.enable"]
    core.create(TAB2, "/r/t", "about:blank", "/dl")
    core.send(TAB2, "Page.enable", {}, _result_box()[1])
    assert [c[0] for c in core.ops_.views[1].calls] == ["Page.enable"]


def test_a_load_error_is_reported_then_cleared_by_the_next_good_load(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    v = core.ops_.views[0]
    v.url, v.loading = "https://nope.test/", True
    core.on_nav_failed(TAB, -105, "https://nope.test/x?token=1", "ERR_NAME_NOT_RESOLVED")
    assert core.states[-1] == (TAB, {"error": "The site's address could not be found."})
    core.main.run()  # the failed load still settling: the error stays
    v.loading = False
    core.on_view_changed(TAB)
    core.main.run()
    assert "error" not in core.states[-1][1]
    core.navigate(TAB, "https://ok.test/")
    v.url, v.loading = "https://ok.test/", True
    core.on_view_changed(TAB)
    core.main.run()
    assert "error" not in core.states[-1][1]
    v.loading = False
    core.on_view_changed(TAB)
    core.main.run()
    assert core.states[-1][1]["error"] == ""
    assert host_logic.nav_error_sentence(-3, "ERR_ABORTED_X") == "The page could not be loaded (ERR_ABORTED_X)."
    assert host_logic.nav_error_sentence(-202, "") == "The site's security certificate is not valid."


def test_a_failed_load_followed_by_another_url_clears_the_error(core):
    core.create(TAB, "/r/t", "about:blank", "/dl")
    v = core.ops_.views[0]
    v.url = "https://nope.test/"
    core.on_nav_failed(TAB, -102, v.url, "ERR_CONNECTION_REFUSED")
    core.main.run()
    v.url = "https://elsewhere.test/"  # a link on the error page (no loading seen in between)
    core.on_view_changed(TAB)
    core.main.run()
    assert core.states[-1][1].get("error") == ""


def test_host_logs_name_the_site_never_the_path(core, caplog):
    core.create(TAB, "/r/t", "https://a.test/", "/dl")
    v = core.ops_.views[0]
    v.url = "https://a.test/account?session=SECRET1"
    with caplog.at_level("INFO", logger="fused_render.browser_tabs.host_logic"):
        core.on_popup(TAB, "https://ads.test/p?token=SECRET2", False)
        core.on_nav_failed(TAB, -105, "https://b.test/c?token=SECRET3", "ERR_NAME_NOT_RESOLVED")
        core.on_crash(TAB)
    assert "SECRET" not in caplog.text and "https://ads.test" in caplog.text and "https://a.test" in caplog.text
    assert host_logic.safe_url("https://u:p@h.test:8/x?y") == "https://h.test"
    assert host_logic.safe_url("about:blank") == "about:"
