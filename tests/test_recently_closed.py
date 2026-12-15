"""Recently closed tabs and windows (SPEC §56 WS-60, D1593): one list, newest
first, capped, paths only, garbage-proof, and the API a page uses for its
tabs (a window entry is the native side's alone)."""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render.server import create_app
from fused_render.shell import recently_closed as rc
from fused_render.shell import storage

FUSED = {"X-Fused": "1"}


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    return tmp_path


def _client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _file() -> str:
    return os.path.join(storage.home_dir(), "recently-closed.json")


def test_clean_entry_keeps_tabs_and_windows_and_drops_the_rest():
    tab = {"kind": "tab", "at": 1, "url": "/apps/x?y=1", "index": 2, "pinned": True, "window": "w1"}
    assert rc.clean_entry(tab) == {**tab, "at": 1.0}
    win = {"kind": "window", "at": 2.5, "path": "/home?_tabs=%2Fhome,."}
    assert rc.clean_entry(win) == win
    for bad in [
        None, [], "x",
        {**tab, "kind": "nope"},
        {**tab, "url": "//evil.example/x"},
        {**tab, "url": "https://evil.example/"},
        {**tab, "url": "/\\evil.example"},
        {**tab, "url": "/a\nb"},
        {**tab, "index": -1},
        {**tab, "index": True},
        {**tab, "pinned": "yes"},
        {**tab, "at": "now"},
        {**win, "path": ""},
    ]:
        assert rc.clean_entry(bad) is None, bad
    # An over-long window id is dropped, the entry kept.
    assert "window" not in rc.clean_entry({**tab, "window": "w" * 100})


def test_push_is_newest_first_and_capped(home):
    for i in range(rc.CAP + 5):
        assert rc.push({"kind": "tab", "url": f"/p{i}", "index": 1, "pinned": False}, now=float(i))
    items = rc.entries()
    assert len(items) == rc.CAP
    assert items[0]["url"] == f"/p{rc.CAP + 4}" and items[-1]["url"] == "/p5"
    # A push stamps the server's time, whatever the body says.
    assert items[0]["at"] == float(rc.CAP + 4)


def test_pop_takes_the_newest_and_the_newest_of_a_kind(home):
    rc.push_window("/home?_tabs=%2Fhome,%2Fa")
    rc.push({"kind": "tab", "url": "/b", "index": 1, "pinned": False})
    rc.push({"kind": "tab", "url": "/c", "index": 2, "pinned": True})
    assert rc.has() and rc.has("window")
    # Reopen Closed Window: the newest WINDOW, tab entries stay.
    assert rc.pop("window")["path"] == "/home?_tabs=%2Fhome,%2Fa"
    assert not rc.has("window")
    # Reopen Closed Tab: the newest of all.
    assert rc.pop()["url"] == "/c"
    assert rc.pop()["url"] == "/b"
    assert rc.pop() is None and not rc.has()


def test_the_list_survives_a_restart_and_garbage_reads_as_empty(home):
    rc.push_window("/tasks")
    with open(_file()) as f:
        assert json.load(f)["entries"][0]["path"] == "/tasks"
    for raw in ["garbage{", "[]", '{"entries": 3}', '{"entries": [1, {"kind": "tab"}]}']:
        with open(_file(), "w") as f:
            f.write(raw)
        assert rc.entries() == []
        assert rc.pop() is None
    # …and a push over garbage starts a clean list.
    assert rc.push_window("/a") is not None
    assert [e["path"] for e in rc.entries()] == ["/a"]


def test_api_push_and_pop(home):
    client = _client(home)
    assert client.get("/api/workspace/closed").json() == {"entries": []}
    body = {"kind": "tab", "url": "/apps/x", "index": 3, "pinned": False, "window": "wabc"}
    assert client.post("/api/workspace/closed", json=body).status_code == 403
    r = client.post("/api/workspace/closed", headers=FUSED, json=body)
    assert r.status_code == 200 and r.json()["entry"]["url"] == "/apps/x"
    # A page pushes tabs only; a window entry is the native side's.
    assert client.post("/api/workspace/closed", headers=FUSED,
                       json={"kind": "window", "path": "/home"}).status_code == 400
    assert client.post("/api/workspace/closed", headers=FUSED,
                       json={**body, "url": "https://evil.example/"}).status_code == 400
    assert client.post("/api/workspace/closed/pop", headers=FUSED, json={"kind": "x"}).status_code == 400
    assert client.post("/api/workspace/closed/pop", json={}).status_code == 403
    r = client.post("/api/workspace/closed/pop", headers=FUSED, json={})
    assert r.json()["entry"]["url"] == "/apps/x"
    assert client.post("/api/workspace/closed/pop", headers=FUSED).json() == {"entry": None}


def test_drop_window_takes_the_newest_matching_window_only(home):
    rc.push_window("/a")
    rc.push({"kind": "tab", "url": "/a", "index": 1, "pinned": False})
    rc.push_window("/a")
    rc.push_window("/b")
    assert rc.drop_window("/a") is True
    assert [(e["kind"], e.get("path") or e.get("url")) for e in rc.entries()] == [
        ("window", "/b"), ("tab", "/a"), ("window", "/a")]
    assert rc.drop_window("/zz") is False


def test_a_stored_time_past_a_floats_range_is_no_entry_and_breaks_nothing(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    from fused_render.shell import recently_closed as rc

    assert rc.clean_entry({"kind": "tab", "at": 10**400, "url": "/a"}) is None
    assert rc.clean_entry({"kind": "window", "at": float("nan"), "path": "/a"}) is None
    rc._write([{"kind": "tab", "at": 10**400, "url": "/bad"}])
    assert rc.push({"kind": "tab", "url": "/b", "index": 1, "pinned": False}) is not None
    assert [e["url"] for e in rc.entries()] == ["/b"]
    assert rc.pop()["url"] == "/b"


def test_has_follows_every_change_to_the_file(home):
    # Menu validation asks often: the answer is memoised on the file's stat,
    # so it must still follow each push, pop and outside rewrite.
    assert rc.has() is False
    rc.push({"kind": "tab", "url": "/apps/a"})
    assert rc.has() is True and rc.has("tab") is True and rc.has("window") is False
    rc.push({"kind": "window", "path": "/home"})
    assert rc.has("window") is True
    with open(_file(), "w") as f:
        json.dump({"entries": []}, f)
    assert rc.has() is False
    os.remove(_file())
    assert rc.has() is False
