"""CefTransport: the bots' WS interface over a TabHost (FakeHost here)."""
from __future__ import annotations

import socket
import threading

import pytest

from fused_render.bots import browser as br
from fused_render.browser_tabs.transport import CefTransport
from tests._browser_tabs_fake import HOLD, CdpError, FakeHost

TAB = "bt_000000000001"


def _t(fake=None, timeout=5):
    fake = fake or FakeHost()
    return fake, CefTransport(fake, TAB, timeout=timeout)


def test_call_returns_the_result_and_sends_the_params():
    fake, ws = _t()
    fake.reply("Runtime.evaluate", {"result": {"value": 2}})
    assert ws.call("Runtime.evaluate", expression="1+1") == {"result": {"value": 2}}
    assert fake.sent("Runtime.evaluate") == [(TAB, "Runtime.evaluate", {"expression": "1+1"})]
    assert ws.call("Page.enable") == {}  # unscripted: {}


def test_a_protocol_error_raises_runtime_error_named_after_the_method():
    fake, ws = _t()
    fake.reply("DOM.resolveNode", CdpError("No node with given id found"))
    with pytest.raises(RuntimeError, match=r"^DOM.resolveNode: No node with given id found$"):
        ws.call("DOM.resolveNode", backendNodeId=3)


def test_a_reply_from_another_thread_is_received():
    fake, ws = _t()
    fake.threaded = True
    fake.reply("Page.getFrameTree", {"frameTree": {"frame": {"id": "F1"}}})
    assert ws.call("Page.getFrameTree")["frameTree"]["frame"]["id"] == "F1"


def test_a_deadline_raises_socket_timeout_and_the_late_reply_is_dropped():
    fake, ws = _t(timeout=5)
    fake.reply("Page.captureScreenshot", HOLD)
    with pytest.raises(socket.timeout):
        ws.call("Page.captureScreenshot", _timeout=0.05)
    assert ws._pending == {}
    assert fake.answer("Page.captureScreenshot", {"data": "late"}) == 1  # lands after the give-up: dropped
    fake.reply("Runtime.evaluate", {"result": {"value": "fresh"}})
    assert ws.call("Runtime.evaluate", expression="x")["result"]["value"] == "fresh"


def test_settle_dialog_catches_the_transports_timeout(monkeypatch):
    """`_settle_dialog` probes with a 3 s call and catches socket.timeout: the transport's deadline must be
    exactly that exception. A dialog the probe's timeout reveals is then accepted."""
    import fused_render.browser_tabs.transport as tr

    monkeypatch.setattr(tr, "DIALOG_GRACE_S", 0.01)
    fake, ws = _t()

    def probe(tab, params):
        fake.emit(tab, "Page.javascriptDialogOpening", {"type": "alert", "message": "hi"})
        return HOLD

    fake.reply("Runtime.evaluate", probe)
    assert br.PageActions._settle_dialog(ws) == "alert: hi"
    assert fake.sent("Page.handleJavaScriptDialog")[0][2] == {"accept": True}
    assert ws.dialog is None and ws.dialog_seen is None


def test_a_call_gives_up_soon_while_a_dialog_is_open(monkeypatch):
    """The renderer withholds replies behind a dialog: like WS, give up after DIALOG_GRACE_S, not the
    call's own timeout (asserted by bounding the grace, never by a stopwatch)."""
    import fused_render.browser_tabs.transport as tr

    monkeypatch.setattr(tr, "DIALOG_GRACE_S", 0.01)
    fake, ws = _t(timeout=600)
    fake.emit(TAB, "Page.javascriptDialogOpening", {"type": "confirm", "message": "sure?"})
    assert ws.dialog == {"type": "confirm", "message": "sure?"}
    fake.reply("Runtime.evaluate", HOLD)
    with pytest.raises(socket.timeout):
        ws.call("Runtime.evaluate", expression="1")
    # The call that closes the dialog is exempt.
    assert ws.call("Page.handleJavaScriptDialog", accept=True) == {}
    fake.emit(TAB, "Page.javascriptDialogClosed", {})
    assert ws.dialog is None and ws.dialog_seen["message"] == "sure?"


def test_notify_never_waits_and_its_reply_is_ignored():
    fake, ws = _t()
    fake.reply("Input.dispatchMouseEvent", HOLD)
    ws.notify("Input.dispatchMouseEvent", type="mouseWheel", x=1, y=2)
    assert fake.sent("Input.dispatchMouseEvent")
    assert ws._pending == {}
    assert fake.answer("Input.dispatchMouseEvent") == 1


def test_call_many_returns_one_item_per_call_errors_inline():
    fake, ws = _t()
    fake.reply("DOM.resolveNode", lambda tab, p: CdpError("gone") if p["backendNodeId"] == 2
               else {"object": {"objectId": f"o{p['backendNodeId']}"}})
    fake.threaded = True
    out = ws.call_many([("DOM.resolveNode", {"backendNodeId": i}) for i in (1, 2, 3)], chunk=2)
    assert out[0] == {"object": {"objectId": "o1"}} and out[2] == {"object": {"objectId": "o3"}}
    assert isinstance(out[1], RuntimeError) and str(out[1]) == "DOM.resolveNode: gone"


def test_call_many_times_out_with_socket_timeout():
    fake, ws = _t(timeout=0.05)
    fake.reply("DOM.resolveNode", HOLD)
    with pytest.raises(socket.timeout):
        ws.call_many([("DOM.resolveNode", {"backendNodeId": 1})])
    assert ws._pending == {}


def test_events_seen_during_a_call_settle_wait_loaded():
    """A bfcache restore stops loading before the command's reply: wait_loaded must see the buffered events."""
    fake, ws = _t()
    ws.main_frame = "F1"

    def nav(tab, params):
        fake.emit(tab, "Page.frameStartedLoading", {"frameId": "F1"})
        fake.emit(tab, "Page.frameStoppedLoading", {"frameId": "F1"})
        fake.emit(tab, "Network.dataReceived", {})  # not a navigation event: not kept
        return {}

    fake.reply("Page.navigateToHistoryEntry", nav)
    ws.mark()
    ws.call("Page.navigateToHistoryEntry", entryId=1)
    assert [e["method"] for e in ws.events] == ["Page.frameStartedLoading", "Page.frameStoppedLoading"]
    assert ws.wait_loaded(5) is True
    assert ws.events == []  # consumed


def test_mark_forgets_the_previous_pages_events():
    fake, ws = _t()
    ws.main_frame = "F1"
    fake.emit(TAB, "Page.loadEventFired", {})
    ws.mark()
    assert ws.wait_loaded(5, grace=0.01) is False  # nothing started: the grace ends it


def test_wait_loaded_wakes_on_an_event_from_another_thread():
    fake, ws = _t()
    ws.main_frame = "F1"
    ws.mark()
    waiting = threading.Event()
    real_wait = ws._cv.wait

    def spy_wait(t=None):
        waiting.set()
        return real_wait(t)

    ws._cv.wait = spy_wait
    out = {}
    th = threading.Thread(target=lambda: out.setdefault("v", ws.wait_loaded(30)))
    th.start()
    assert waiting.wait(10)
    fake.emit(TAB, "Page.frameStartedNavigating", {"frameId": "F1", "navigationType": "differentDocument"})
    fake.emit(TAB, "Page.frameStartedNavigating", {"frameId": "CHILD"})
    fake.emit(TAB, "Page.loadEventFired", {})
    th.join(10)
    assert out == {"v": True}


def test_wait_loaded_ignores_child_frames_and_honours_the_same_document_url():
    fake, ws = _t()
    ws.main_frame = "F1"
    fake.emit(TAB, "Page.navigatedWithinDocument", {"frameId": "AD", "url": "https://a.test/#x"})
    fake.emit(TAB, "Page.navigatedWithinDocument", {"frameId": "F1", "url": "https://a.test/#other"})
    assert ws.wait_loaded(5, grace=0.01, url="https://a.test/#want") is False
    fake.emit(TAB, "Page.navigatedWithinDocument", {"frameId": "F1", "url": "https://a.test/#want"})
    assert ws.wait_loaded(5, url="https://a.test/#want") is True


def test_wait_loaded_gives_up_when_a_dialog_opens():
    fake, ws = _t()
    ws.main_frame = "F1"
    fake.emit(TAB, "Page.javascriptDialogOpening", {"type": "alert", "message": "x"})
    assert ws.wait_loaded(30) is False


def test_close_fails_pending_calls_and_detaches_the_sink():
    fake, ws = _t()
    fake.reply("Runtime.evaluate", HOLD)
    errors = []
    th = threading.Thread(target=lambda: errors.append(_raises(lambda: ws.call("Runtime.evaluate", expression="1"))))
    th.start()
    fake.wait_for(lambda: fake.held)
    ws.close()
    th.join(10)
    assert len(errors) == 1 and isinstance(errors[0], RuntimeError) and "closed" in str(errors[0])
    assert fake.event_sinks == {}
    assert fake.called("set_event_sink")[-1] == (TAB, False)
    with pytest.raises(RuntimeError, match="closed"):
        ws.call("Page.enable")
    fake.emit(TAB, "Page.loadEventFired", {})  # nothing attached: no error
    ws.close()  # idempotent


def test_concurrent_callers_each_get_their_own_reply():
    fake, ws = _t()
    fake.threaded = True
    fake.reply("Runtime.evaluate", lambda tab, p: {"result": {"value": p["expression"]}})
    n = 8
    barrier = threading.Barrier(n)
    got, errs = {}, []

    def run(i):
        try:
            barrier.wait(10)
            got[i] = ws.call("Runtime.evaluate", expression=f"e{i}")["result"]["value"]
        except Exception as e:  # noqa: BLE001
            errs.append(e)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(n)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(10)
    assert errs == []
    assert got == {i: f"e{i}" for i in range(n)}


def test_a_send_that_raises_leaves_nothing_pending():
    class Boom(FakeHost):
        def send(self, *a, **k):
            raise RuntimeError("engine gone")

    fake, ws = _t(Boom())
    with pytest.raises(RuntimeError, match="engine gone"):
        ws.call("Page.enable")
    assert ws._pending == {}


def _raises(fn):
    try:
        fn()
    except Exception as e:  # noqa: BLE001
        return e
    return None


def test_a_detach_wakes_wait_loaded_at_once(monkeypatch):
    fake, ws = _t()
    ws.main_frame = "F1"
    ws.mark()
    waiting = threading.Event()
    real_wait = ws._cv.wait

    def spy(timeout=None):
        waiting.set()
        return real_wait(timeout)

    monkeypatch.setattr(ws._cv, "wait", spy)
    out = {}
    th = threading.Thread(target=lambda: out.setdefault("r", ws.wait_loaded(timeout=60)))
    th.start()
    assert waiting.wait(10)
    fake.emit(TAB, "Inspector.detached", {"reason": "devtools agent detached"})
    th.join(10)
    assert out == {"r": False}  # not the full 60 s


def test_the_next_call_after_a_detach_enables_the_domains_again():
    fake, ws = _t()
    ws.call("Page.enable")
    ws.call("Runtime.enable")
    ws.call("DOM.enable")
    ws.call("Runtime.evaluate", expression="1")
    fake.emit(TAB, "Inspector.detached", {"reason": "devtools agent detached"})
    fake.cdp.clear()
    ws.call("Runtime.evaluate", expression="2")
    assert [m for _, m, _ in fake.sent()] == ["Page.enable", "Runtime.enable", "DOM.enable", "Runtime.evaluate"]
    fake.cdp.clear()
    ws.call("Runtime.evaluate", expression="3")  # once only
    assert [m for _, m, _ in fake.sent()] == ["Runtime.evaluate"]
