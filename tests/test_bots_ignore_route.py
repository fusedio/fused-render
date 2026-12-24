"""`POST /api/bots/{bid}/ignore` (D1669): the reader's "Ignore" on a bot that ended its last task in an error. The
status goes to the settled `idle`, on disk, so every reader of it (the pulse, the page's rows) agrees at once and a
reload keeps it; a newer state (a new error, a running task) is never overwritten."""
import time

from _bots_conftest import *  # noqa: F401,F403 — FusedBot's conftest fixtures (app_home, client, …)
from test_bots_routes import j, make, one, status, ws  # noqa: F401 — `ws` is a fixture

from fused_render.bots import registry, store


def _pulse_row(client, bid):
    st, out = j(client.get("/api/bots/pulse"))
    assert st == 200
    return one(out, bid)


def test_ignore_settles_an_error_everywhere_and_on_disk(client, ws):
    bid = make(client)
    registry.get(bid).set_status("error", note="TimeoutError: the page never loaded")
    assert _pulse_row(client, bid)["status"] == "error"
    assert one(status(client), bid)["status"] == "error"

    st, out = j(client.post(f"/api/bots/{bid}/ignore", {}))
    assert st == 200 and out == {"ok": True, "status": "idle"}
    assert _pulse_row(client, bid)["status"] == "idle"
    row = one(status(client), bid)
    assert row["status"] == "idle" and not row.get("note")
    assert store.read_meta(bid)["status"] == "idle"

    # Twice (a double press, a second window): nothing more happens, same answer.
    assert j(client.post(f"/api/bots/{bid}/ignore", {})) == (200, {"ok": True, "status": "idle"})

    # A new error counts again.
    registry.get(bid).set_status("error", note="again")
    assert _pulse_row(client, bid)["status"] == "error"


def test_ignore_leaves_any_other_status_alone(client, ws):
    bid = make(client)
    b = registry.get(bid)
    for st_word in ("waiting", "paused", "idle"):
        b.set_status(st_word)
        assert j(client.post(f"/api/bots/{bid}/ignore", {})) == (200, {"ok": True, "status": st_word})
        assert store.read_meta(bid)["status"] == st_word


def test_ignore_needs_x_fused_and_a_known_bot(client, ws):
    bid = make(client)
    registry.get(bid).set_status("error", note="boom")
    st, _ = j(client.post(f"/api/bots/{bid}/ignore", {}, headers={"X-Fused": ""}))
    assert st == 403
    assert store.read_meta(bid)["status"] == "error"
    st, _ = j(client.post("/api/bots/nope0000/ignore", {}))
    assert st == 404


def test_ignore_settles_an_error_whose_thread_is_still_tearing_down(client, ws):
    """The engines set `error` from inside the task thread and then keep cleaning up for a while (ending the
    session, stopping the process, collecting artifacts). An Ignore in that window must still land, and the
    teardown's one later status write (agent_engine's waiting_on reset, which re-writes the status it reads)
    must not put `error` back. A live thread whose status is anything else (a running task) is never touched."""
    import threading

    bid = make(client)
    b = registry.get(bid)
    release = threading.Event()

    def teardown():
        release.wait(10)
        # agent_engine's finally: the reset reads and writes the status under the bot's lock.
        with b.lock:
            b.set_status(b.meta.get("status") or "idle", waiting_on=None)

    b.set_status("error", note="boom", waiting_on=7)
    b.thread = threading.Thread(target=teardown, daemon=True)
    b.thread.start()
    try:
        assert b.running()
        assert j(client.post(f"/api/bots/{bid}/ignore", {})) == (200, {"ok": True, "status": "idle"})
        assert _pulse_row(client, bid)["status"] == "idle"
    finally:
        release.set()
        b.thread.join(10)
    assert not b.thread.is_alive()
    meta = store.read_meta(bid)
    assert meta["status"] == "idle" and meta.get("waiting_on") is None

    # A genuinely running task (a live thread that is not in error) is left as it is.
    hold = threading.Event()
    b.set_status("running")
    b.thread = threading.Thread(target=hold.wait, args=(10,), daemon=True)
    b.thread.start()
    try:
        assert j(client.post(f"/api/bots/{bid}/ignore", {})) == (200, {"ok": True, "status": "running"})
        assert store.read_meta(bid)["status"] == "running"
    finally:
        hold.set()
        b.thread.join(10)


def test_a_retry_carries_the_failed_tasks_page_note(client, ws, monkeypatch):
    """The left bar's Retry (D1699) sends no page of its own: `same_screen` keeps the failed task's, however long
    ago it was set. Without it an old note is left out of the new task's prompt."""
    b = registry.get(make(client))
    monkeypatch.setattr(b, "send", lambda *a, **k: setattr(b, "_task_begun", time.time()))
    for body, kept in (({}, False), ({"same_screen": True}, True)):
        b.set_screen("Page: Kettles")
        b.screen_at -= 60
        assert j(client.post(f"/api/bots/{b.id}/send", {"text": "check the kettle", **body}))[0] == 200
        assert ("Page: Kettles" in b.screen_section()) is kept
