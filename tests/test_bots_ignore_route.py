"""`POST /api/bots/{bid}/ignore` (D1655): the reader's "Ignore" on a bot that ended its last task in an error. The
status goes to the settled `idle`, on disk, so every reader of it (the pulse, the page's rows) agrees at once and a
reload keeps it; a newer state (a new error, a running task) is never overwritten."""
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
