"""The four prefs keys that moved off localStorage (D1386): bots_autostage,
bots_sounds, bots_clear_enabled, tasks_view_tabs."""
import json
import os

from fastapi.testclient import TestClient

from fused_render.server import create_app
from fused_render.shell import prefs, storage

FUSED = {"X-Fused": "1"}


def _client(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_ENGINE", raising=False)
    return TestClient(create_app(start_dir=str(tmp_path)))


def _stored() -> dict:
    with open(os.path.join(storage.home_dir(), "prefs.json")) as f:
        return json.load(f)


def test_defaults(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    body = client.get("/api/prefs").json()
    assert body["bots"] == {"autostage": True, "sounds": True, "clear_enabled": False}
    assert body["tasks_view_tabs"] == []
    assert prefs.bots_autostage() is True and prefs.bots_sounds() is True
    assert prefs.bots_clear_enabled() is False and prefs.tasks_view_tabs() == []


def test_put_roundtrips(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    r = client.put("/api/prefs", headers=FUSED, json={
        "bots_autostage": False, "bots_sounds": False, "bots_clear_enabled": True,
        "tasks_view_tabs": ["board", "list", "board", "calendar"]})
    assert r.status_code == 200
    body = r.json()
    assert body["bots"] == {"autostage": False, "sounds": False, "clear_enabled": True}
    # Order kept, repeats dropped.
    assert body["tasks_view_tabs"] == ["board", "list", "calendar"]
    assert client.get("/api/prefs").json()["bots"]["clear_enabled"] is True
    # [] is a real value: back to the client's defaults.
    r = client.put("/api/prefs", headers=FUSED, json={"tasks_view_tabs": []})
    assert r.json()["tasks_view_tabs"] == [] and _stored()["tasks_view_tabs"] == []


def test_put_one_key_leaves_the_others(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", headers=FUSED, json={"bots_sounds": False})
    body = client.put("/api/prefs", headers=FUSED, json={"bots_autostage": False}).json()
    assert body["bots"] == {"autostage": False, "sounds": False, "clear_enabled": False}


def test_put_invalid_is_400_without_a_write(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    bad = [
        {"bots_autostage": "yes"},
        {"bots_sounds": 1},
        {"bots_clear_enabled": None},
        {"tasks_view_tabs": "board"},
        {"tasks_view_tabs": ["Board"]},
        {"tasks_view_tabs": ["board-view"]},
        {"tasks_view_tabs": ["x" * 25]},
        {"tasks_view_tabs": [""]},
        {"tasks_view_tabs": [1]},
        {"tasks_view_tabs": [f"t{c}" for c in "abcdefghi"]},
    ]
    for patch in bad:
        r = client.put("/api/prefs", headers=FUSED, json=patch)
        assert r.status_code == 400, patch
    assert not os.path.exists(os.path.join(storage.home_dir(), "prefs.json"))


def test_put_requires_fused_header(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    assert client.put("/api/prefs", json={"bots_sounds": False}).status_code == 403


def test_readers_tolerate_a_hand_edited_file(tmp_path, monkeypatch):
    _client(tmp_path, monkeypatch)
    path = os.path.join(storage.home_dir(), "prefs.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump({"bots_autostage": "no", "bots_clear_enabled": 1,
                   "tasks_view_tabs": ["list", "Bad", 3, "list", "board"]}, f)
    # Only a stored boolean moves a switch off its default.
    assert prefs.bots_autostage() is True and prefs.bots_clear_enabled() is False
    assert prefs.tasks_view_tabs() == ["list", "board"]


def test_pinned_tasks_pref_is_gone(tmp_path, monkeypatch):
    """Pins were replaced by the global favourites: `pinned_tasks` is an unknown
    key (rejected like any other), and a stale stored list is ignored."""
    client = _client(tmp_path, monkeypatch)
    assert "pinned_tasks" not in client.get("/api/prefs").json()
    r = client.put("/api/prefs", headers=FUSED, json={"pinned_tasks": ["a", "b"]})
    assert r.status_code == 400 and "no known preference" in r.json()["error"]
    assert "pinned_tasks" not in r.json()["error"]
    assert not hasattr(prefs, "pinned_tasks")
    # An old prefs file that still carries the key loads fine and never echoes it.
    path = os.path.join(storage.home_dir(), "prefs.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump({"pinned_tasks": ["a"], "bots_sounds": False}, f)
    body = client.get("/api/prefs").json()
    assert "pinned_tasks" not in body and body["bots"]["sounds"] is False
    assert client.put("/api/prefs", headers=FUSED, json={"bots_sounds": True}).status_code == 200


def test_every_put_answers_a_larger_revision(tmp_path, monkeypatch):
    """Windows that hear two PUT answers out of order keep the newer one by
    this field (api.ts `onPrefsWrittenElsewhere`): it only ever grows."""
    client = _client(tmp_path, monkeypatch)
    before = client.get("/api/prefs").json()["revision"]
    first = client.put("/api/prefs", headers=FUSED, json={"bots_sounds": False}).json()["revision"]
    second = client.put("/api/prefs", headers=FUSED, json={"bots_sounds": True}).json()["revision"]
    assert before < first < second
    assert "revision" not in _stored()


def test_pinned_tabs_roundtrip_and_validation(tmp_path, monkeypatch):
    """The workspace's shared pinned tabs (SPEC §56 WS-58): same-origin page
    paths, deduped in order, never Home, at most 50."""
    client = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["pinned_tabs"] == []
    r = client.put("/api/prefs", headers=FUSED,
                   json={"pinned_tabs": ["/tasks", "/apps/x?y=1", "/tasks"]})
    assert r.status_code == 200 and r.json()["pinned_tabs"] == ["/tasks", "/apps/x?y=1"]
    assert prefs.pinned_tabs() == ["/tasks", "/apps/x?y=1"]
    assert _stored()["pinned_tabs"] == ["/tasks", "/apps/x?y=1"]
    for bad in ("/tasks", None, [1], ["//evil.example/x"], ["https://evil.example/"],
                ["/\\evil.example"], ["/a\tb"], ["relative"], ["/home"], ["/"], ["/home?x=1"],
                ["/p%d" % i for i in range(prefs.MAX_PINNED_TABS + 1)]):
        r = client.put("/api/prefs", headers=FUSED, json={"pinned_tabs": bad})
        assert r.status_code == 400, bad
    assert client.get("/api/prefs").json()["pinned_tabs"] == ["/tasks", "/apps/x?y=1"]
    # [] unpins everything.
    assert client.put("/api/prefs", headers=FUSED, json={"pinned_tabs": []}).json()["pinned_tabs"] == []


def test_pinned_tabs_read_drops_what_a_hand_edit_broke(tmp_path, monkeypatch):
    _client(tmp_path, monkeypatch)
    prefs.write_pref("pinned_tabs", ["/a", "//evil", 3, "/a", "/home", "/b"])
    assert prefs.pinned_tabs() == ["/a", "/b"]
    prefs.write_pref("pinned_tabs", "nope")
    assert prefs.pinned_tabs() == []


def test_a_stored_tabs_list_read_as_one_pin_leaves_the_list(tmp_path, monkeypatch):
    """A host's whole `_tabs` list stored as one pin (an older build's
    legacy-url rewrite re-encoded its commas): dropped on read, and gone from
    the stored list at the next op; a page's own comma is kept."""
    client = _client(tmp_path, monkeypatch)
    junk = "/home,/explorer/view/ws/reports,/explorer/view/ws/Fav%20folder,."
    keep = ["/explorer/view/ws/reports", "/explorer/view/ws/a,b.txt", "/tasks?q=a,b"]
    prefs.write_pref("pinned_tabs", [keep[0], junk, keep[1], "/,/x,.", keep[2]])
    assert prefs.pinned_tabs() == keep
    assert client.get("/api/prefs").json()["pinned_tabs"] == keep
    r = client.post("/api/prefs/pinned-tabs", headers=FUSED, json={"op": "add", "url": junk})
    assert r.status_code == 400
    r = client.post("/api/prefs/pinned-tabs", headers=FUSED, json={"op": "merge", "urls": []})
    assert r.status_code == 200 and _stored()["pinned_tabs"] == keep


def test_pin_ops_are_atomic_and_never_drop_another_windows_change(tmp_path, monkeypatch):
    """`POST /api/prefs/pinned-tabs` (WS-58): each window sends a change, not
    its copy of the list, so concurrent windows never undo each other."""
    client = _client(tmp_path, monkeypatch)

    def op(**body):
        r = client.post("/api/prefs/pinned-tabs", headers=FUSED, json=body)
        assert r.status_code == 200, r.text
        return r.json()["pinned_tabs"]

    assert client.post("/api/prefs/pinned-tabs", json={"op": "add", "url": "/a"}).status_code == 403
    assert op(op="add", url="/a", index=0) == ["/a"]
    assert op(op="add", url="/b", index=0) == ["/b", "/a"]
    assert op(op="add", url="/a", index=0) == ["/b", "/a"]  # there already: nothing moves
    # Two windows booting on old URLs: each merge only adds.
    assert op(op="merge", urls=["/c"]) == ["/b", "/a", "/c"]
    assert op(op="merge", urls=["/a", "/d"]) == ["/b", "/a", "/c", "/d"]
    # Order: the named ones swap their seats, the rest stay.
    assert op(op="order", urls=["/d", "/b", "/zz"]) == ["/d", "/a", "/c", "/b"]
    assert op(op="remove", urls=["/a", "/c", "/nope"]) == ["/d", "/b"]
    for bad in ({"op": "add", "url": "//evil"}, {"op": "add", "url": "/home"},
                {"op": "add", "url": "/x", "index": "0"}, {"op": "merge", "urls": "/x"},
                {"op": "drop", "urls": []}, {"op": "remove", "urls": ["https://e/"]}):
        assert client.post("/api/prefs/pinned-tabs", headers=FUSED, json=bad).status_code == 400, bad
    assert client.get("/api/prefs").json()["pinned_tabs"] == ["/d", "/b"]


def test_a_pin_op_past_the_cap_adds_nothing():
    full = [f"/p{i}" for i in range(prefs.MAX_PINNED_TABS)]
    assert prefs.apply_pin_op(full, {"op": "add", "url": "/x", "index": 0}) == full
    assert prefs.apply_pin_op(full, {"op": "merge", "urls": ["/x"]}) == full
    assert prefs.apply_pin_op(["/a", "//bad", "/a"], {"op": "remove", "urls": []}) == ["/a"]


def test_a_pin_op_on_a_stored_list_with_garbage_still_applies():
    from fused_render.shell.prefs import apply_pin_op

    assert apply_pin_op(["/a", {}, ["x"], "/a"], {"op": "add", "url": "/b", "index": 1}) == ["/a", "/b"]
