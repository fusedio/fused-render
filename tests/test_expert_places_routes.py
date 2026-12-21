"""`/api/experts*` for places, through the real server: each new route's shape, the new keys of the list row,
Learn now, and the session door of a place's chat."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest

from fused_render.bots import tasktools
from fused_render.experts import chat, history, launch, notes, place_learn, places, routes, store, tasks, update

ROW_KEYS = {"id", "expert", "key", "home", "dir", "name", "exists", "created", "last", "facts", "waiting", "working",
            "tasks_running"}


@pytest.fixture(autouse=True)
def _idle(monkeypatch, tmp_path):
    monkeypatch.setattr(store, "live_runs", lambda home: [])
    monkeypatch.setattr(place_learn, "_RUNNING", set())
    monkeypatch.setattr(place_learn, "_SEEN", {})
    monkeypatch.setattr(update, "_RUNNING", set())
    monkeypatch.setattr(routes, "_TASK_ROWS", {"at": 0.0, "rows": None})
    # Conversations live under the test's own folder, one transcript folder per target.
    monkeypatch.setattr(chat, "transcript", lambda target, sid: str(
        tmp_path / "tx" / os.path.realpath(target).replace(os.sep, "_") / f"{sid}.jsonl"))


def req(client, method, path, body=None, headers=None):
    h = {"Content-Type": "application/json", "X-Fused": "1", **(headers or {})}
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(client.base + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def _say(target, sid, *pairs, age=60.0):
    path = chat.transcript(target, sid)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as f:
        for kind, text in pairs:
            f.write(json.dumps({"type": kind, "timestamp": "2026-11-19T10:00:00Z",
                                "message": {"content": [{"type": "text", "text": text}]}}) + "\n")
    os.utime(path, (time.time() - age,) * 2)


@pytest.fixture
def proj(tmp_path):
    d = tmp_path / "proj"
    (d / "src").mkdir(parents=True)
    (d / "canvas.toml").write_text("")
    return str(d)


def _expert(client, **fields):
    st, row = req(client, "POST", "/api/experts", {"name": "Canvas", "about": "Fused canvases", **fields})
    assert st == 200, row
    return row


def test_the_patterns_are_a_field_and_the_row_counts_its_places(client, proj):
    row = _expert(client, places=[" has:canvas.toml ", ""])
    assert (row["places"], row["place_count"], row["waiting"]) == (["has:canvas.toml"], 0, 0)
    sid = row["id"]
    assert req(client, "POST", "/api/experts", {"name": "Bad", "about": "x", "places": ["re:("]})[0] == 400
    assert req(client, "POST", "/api/experts", {"name": "Bad", "about": "x", "places": "has:x"})[0] == 400
    assert req(client, "PATCH", f"/api/experts/{sid}", {"places": ["re:("]})[0] == 400
    st, out = req(client, "PATCH", f"/api/experts/{sid}", {"places": ["has:canvas.toml", "~/work/*"]})
    assert st == 200 and out["places"] == ["has:canvas.toml", "~/work/*"]
    plain = _expert(client, name="Plain")
    assert (plain["places"], plain["place_count"], plain["waiting"]) == ([], 0, 0)
    st, out = req(client, "POST", f"/api/experts/{sid}/places", {"path": proj})
    pid = out["place"]["id"]
    s = store.get(sid)
    _say(proj, "task1", ("user", "Fix the chart"))
    place_learn.note(s, places.get(s, pid), "task1", proj, "task")
    by_id = {r["id"]: r for r in req(client, "GET", "/api/experts")[1]}
    assert (by_id[sid]["place_count"], by_id[sid]["waiting"]) == (1, 1) and by_id[plain["id"]]["place_count"] == 0


def test_here_names_who_lives_at_a_path_and_makes_nothing(client, proj, tmp_path):
    row = _expert(client, places=["has:canvas.toml"])
    _expert(client, name="Plain")
    here = "/api/experts/here?path=" + urllib.parse.quote(os.path.join(proj, "src", "a.py"))
    st, out = req(client, "GET", here)
    assert st == 200 and out == {"experts": [{
        "id": row["id"], "name": "Canvas", "about": "Fused canvases", "face": None, "backend": "claude",
        "model": "sonnet", "effort": "medium", "dir": proj, "place": None}]}
    assert places.of(store.get(row["id"])) == []  # a read makes no place
    assert req(client, "GET", "/api/experts/here?path=" + urllib.parse.quote(str(tmp_path))) == (200, {"experts": []})
    assert req(client, "GET", "/api/experts/here") == (200, {"experts": []})
    place = req(client, "POST", f"/api/experts/{row['id']}/places", {"path": proj})[1]["place"]
    assert req(client, "GET", here)[1]["experts"][0]["place"] == place


def test_ensure_get_list_and_leave(client, proj, tmp_path, monkeypatch):
    row = _expert(client, places=["has:canvas.toml"])
    sid = row["id"]
    url = f"/api/experts/{sid}/places"
    assert req(client, "GET", url) == (200, {"places": []})
    assert req(client, "POST", url, {"path": proj}, {"X-Fused": ""})[0] == 403
    st, out = req(client, "POST", url, {"path": str(tmp_path)})
    assert st == 400 and out == {"error": "Canvas does not live in that folder."}
    assert req(client, "POST", url, {})[0] == 400
    assert req(client, "POST", "/api/experts/nobody/places", {"path": proj})[0] == 404
    st, out = req(client, "POST", url, {"path": os.path.join(proj, "src", "a.py")})  # a file: the folder it lives in
    place = out["place"]
    pid = place["id"]
    assert st == 200 and set(place) == ROW_KEYS
    assert place == {"id": pid, "expert": sid, "key": f"{sid}:place.{pid}", "home": place["home"], "dir": proj,
                     "name": "proj", "exists": True, "created": place["created"], "last": None, "facts": 0,
                     "waiting": 0, "working": False, "tasks_running": 0}
    assert os.path.dirname(place["home"]) == os.path.join(row["home"], "places") and place["created"] > 0
    assert req(client, "POST", url, {"path": proj})[1]["place"]["id"] == pid  # the same one
    assert req(client, "GET", f"{url}/{pid}") == (200, {"place": place})
    for bad in ("0" * 8, "nope"):
        assert req(client, "GET", f"{url}/{bad}") == (404, {"error": "no such place"})
    assert req(client, "GET", f"/api/experts/nobody/places/{pid}") == (404, {"error": "no such expert"})
    # What the row counts: its facts, its last reply, the folder's running tasks, a live session.
    s = store.get(sid)
    p = places.get(s, pid)
    open(os.path.join(p.home, "memory.md"), "w").write("- [2026-01-01] a\n- [2 · 2026-01-02] b\nnot a fact\n")
    _say(p.home, "s1", ("user", "Hello"), ("assistant", "Hi from the folder."))
    places.record_start(p.key, "s1")
    monkeypatch.setattr(tasktools, "rows", lambda bot_id="": [
        {"entry_id": "t1", "status": "in_progress", "target": proj}, {"entry_id": "t2", "status": "done", "target": proj},
        {"entry_id": "t3", "status": "in_progress", "target": str(tmp_path)}])
    routes._TASK_ROWS.update(rows=None)  # the listing is kept a few seconds: asked again
    monkeypatch.setattr(store, "live_runs", lambda home: [{"run_id": "r"}] if home == p.home else [])
    got = req(client, "GET", f"{url}/{pid}")[1]["place"]
    assert (got["facts"], got["tasks_running"], got["working"]) == (2, 1, True)
    assert got["last"]["text"] == "Hi from the folder." and got["last"]["at"] > 0
    # A second place: the list is latest activity first.
    proj2 = tmp_path / "proj2"
    proj2.mkdir()
    (proj2 / "canvas.toml").write_text("")
    pid2 = req(client, "POST", url, {"path": str(proj2)})[1]["place"]["id"]
    listed = req(client, "GET", url)[1]["places"]
    assert [r["id"] for r in listed] == [pid2, pid] and all(set(r) == ROW_KEYS for r in listed)
    # The folder stops matching: the place stays, marked.
    os.remove(os.path.join(proj, "canvas.toml"))
    got = req(client, "GET", f"{url}/{pid}")[1]["place"]
    assert got["exists"] is False and got["tasks_running"] == 0 and got["dir"] == proj
    # Leave.
    monkeypatch.setattr(store, "live_runs", lambda home: [])
    assert req(client, "DELETE", f"{url}/{pid}", headers={"X-Fused": ""})[0] == 403
    assert req(client, "DELETE", f"{url}/{pid}") == (200, {"ok": True})
    assert req(client, "DELETE", f"{url}/{pid}")[0] == 404 and req(client, "GET", f"{url}/{pid}")[0] == 404
    assert [r["id"] for r in req(client, "GET", url)[1]["places"]] == [pid2]


def test_a_place_s_chat_and_memory(client, proj):
    row = _expert(client, places=["has:canvas.toml"])
    sid = row["id"]
    place = req(client, "POST", f"/api/experts/{sid}/places", {"path": proj})[1]["place"]
    url = f"/api/experts/{sid}/places/{place['id']}"
    assert req(client, "GET", f"{url}/chat") == (200, {"session_id": None, "folded": []})  # `/{id}/chat`'s shape
    places.record_start(place["key"], "s1")
    assert req(client, "GET", f"{url}/chat")[1] == {"session_id": "s1", "folded": []}
    assert req(client, "POST", f"{url}/chat/clear", headers={"X-Fused": ""})[0] == 403
    st, out = req(client, "POST", f"{url}/chat/clear")
    assert st == 200 and out["session_id"] is None and [f["session_id"] for f in out["folded"]] == ["s1"]
    assert req(client, "GET", f"/api/experts/{sid}/chat")[1] == {"session_id": None, "folded": []}  # the main chat's own

    assert req(client, "GET", f"{url}/memory") == (200, {"text": ""})
    assert req(client, "PUT", f"{url}/memory", {"text": "- a"}, {"X-Fused": ""})[0] == 403
    assert req(client, "PUT", f"{url}/memory", {"text": "- [2026-01-01] a\n- [2026-01-02] b"}) == (
        200, {"text": "- [2026-01-01] a\n- [2026-01-02] b\n"})
    assert req(client, "GET", f"{url}/memory")[1]["text"] == "- [2026-01-01] a\n- [2026-01-02] b\n"
    st, out = req(client, "PUT", f"{url}/memory", {"text": 3})
    assert st == 400 and out == {"error": "Memory is plain text, at most 64 KB."}
    assert req(client, "PUT", f"{url}/memory", {})[0] == 400
    assert req(client, "GET", f"/api/experts/{sid}/places/{'0' * 8}/memory")[0] == 404
    if history.available():
        # The draft began from `base`; the file moved on since (a run landed): both sides' lines are kept.
        open(os.path.join(place["home"], "memory.md"), "a").write("- [2026-12-15] from a run\n")
        st, out = req(client, "PUT", f"{url}/memory", {"base": "- [2026-01-01] a\n- [2026-01-02] b\n",
                                                       "text": "- [2026-01-01] a\n- [2026-01-02] b\n- [2026-12-15] mine\n"})
        assert st == 200 and sorted(out["text"].splitlines())[2:] == ["- [2026-12-15] from a run", "- [2026-12-15] mine"]
        changes = req(client, "GET", f"/api/experts/{sid}/changes")[1]["changes"]
        assert changes[0]["label"] == "You edited what it knows about proj" and changes[0]["changed"] is True
        assert req(client, "GET", f"{url}")[1]["place"]["facts"] == 4


def test_waiting_and_learning_from_one_folder(client, proj, monkeypatch):
    row = _expert(client, places=["has:canvas.toml"])
    sid = row["id"]
    place = req(client, "POST", f"/api/experts/{sid}/places", {"path": proj})[1]["place"]
    url = f"/api/experts/{sid}/places/{place['id']}"
    assert req(client, "GET", f"{url}/waiting") == (200, {"waiting": []})
    assert req(client, "POST", f"{url}/learn") == (200, {"started": False})  # nothing waits
    s = store.get(sid)
    p = places.get(s, place["id"])
    _say(proj, "task1", ("user", "Fix the sales chart"), ("assistant", "Fixed."), age=600)
    _say(p.home, "chat1", ("user", "Label the axes here"), ("assistant", "Ok."), age=60)
    place_learn.note(s, p, "task1", proj, "task")
    place_learn.note(s, p, "chat1", p.home, "chat")
    st, out = req(client, "GET", f"{url}/waiting")
    assert st == 200 and [(w["kind"], w["title"]) for w in out["waiting"]] == [("chat", "Label the axes here"),
                                                                              ("task", "Fix the sales chart")]
    assert all(set(w) == {"kind", "title", "at"} and w["at"] > 0 for w in out["waiting"])
    assert req(client, "GET", url)[1]["place"]["waiting"] == 2
    # Learn: this place's run alone, in its own thread (held here, so the cycle reads as going).
    held = []
    monkeypatch.setattr(place_learn, "_launch", held.append)
    monkeypatch.setattr(place_learn, "digest", lambda spec, pl: held.append(pl.id))
    assert req(client, "POST", f"{url}/learn", headers={"X-Fused": ""})[0] == 403
    assert req(client, "POST", f"{url}/learn") == (200, {"started": True}) and len(held) == 1
    assert req(client, "GET", "/api/experts")[1][0]["updating"] is True
    st, out = req(client, "POST", f"{url}/learn")
    assert st == 409 and out == {"error": "The expert is already learning."}
    assert req(client, "POST", f"/api/experts/{sid}/update")[0] == 409  # Learn now too
    held.pop()()  # the cycle runs to its end
    assert held == [p.id] and req(client, "GET", "/api/experts")[1][0]["updating"] is False


def test_learn_now_runs_the_folders_first_then_the_update(client, proj, monkeypatch):
    row = _expert(client, places=["has:canvas.toml"])
    sid = row["id"]
    assert req(client, "POST", f"/api/experts/{sid}/update") == (200, {"started": False})  # neither has anything
    place = req(client, "POST", f"/api/experts/{sid}/places", {"path": proj})[1]["place"]
    s = store.get(sid)
    p = places.get(s, place["id"])
    order = []
    monkeypatch.setattr(place_learn, "_launch", lambda fn: fn())
    monkeypatch.setattr(place_learn, "digest", lambda spec, pl: order.append("digest") or notes.add(
        spec, pl.id, f"Lessons from {pl.name}", "- [here] Label the axes."))
    monkeypatch.setattr(update, "start", lambda spec: order.append(("update", len(notes.list(spec)))) or bool(notes.list(spec)))
    _say(proj, "task1", ("user", "Fix the chart"), age=600)
    place_learn.note(s, p, "task1", proj, "task")
    st, out = req(client, "POST", f"/api/experts/{sid}/update")
    assert (st, out) == (202, {"started": True})
    assert order == ["digest", ("update", 1)]  # the update finds what the folder's run sent up
    st, out = req(client, "GET", f"/api/experts/{sid}/notes")
    assert [(n["kind"], n["title"]) for n in out["notes"]] == [("lessons", "proj")]
    overview = req(client, "GET", f"/api/experts/{sid}/overview")
    assert overview[0] == 200


def test_a_place_chat_s_task_tools_come_through_its_token(client, proj, monkeypatch):
    row = _expert(client, places=["has:canvas.toml"])
    sid = row["id"]
    place = req(client, "POST", f"/api/experts/{sid}/places", {"path": proj})[1]["place"]
    s = store.get(sid)
    p = places.get(s, place["id"])
    mine, main = launch.new_token(sid, p.id), launch.new_token(sid)
    asked, calls = [], []
    monkeypatch.setattr(launch, "ask_card", lambda spec, run_id, tool, args: asked.append(tool) or False)
    real = tasks.call
    monkeypatch.setattr(tasks, "call", lambda spec, name, args, place=None: calls.append(
        (name, place.id if place else None)) or {"content": [], "isError": False})
    base = f"/api/experts/{sid}/expert_tasks"
    tools = {t["name"]: t["description"] for t in req(client, "GET", f"{base}/tools?token={mine}")[1]["tools"]}
    assert "`folder` is ignored" in tools["task_start"] and "no approval card" in tools["task_start"]
    plain = {t["name"]: t["description"] for t in req(client, "GET", f"{base}/tools?token={main}")[1]["tools"]}
    assert "user approves every new task" in plain["task_start"]
    # A place's start raises no card, on any agent (a run id is what a Copilot or Cursor session's call carries).
    body = {"name": "task_start", "args": {"prompt": "p"}, "token": mine, "run_id": "r1"}
    assert req(client, "POST", f"{base}/tool", body)[1]["isError"] is False
    assert asked == [] and calls == [("task_start", p.id)]
    # The main chat's still does.
    st, out = req(client, "POST", f"{base}/tool", dict(body, token=main))
    assert out["isError"] and out["content"][0]["text"] == launch.DECLINED
    assert asked == ["mcp__expert_tasks__task_start"] and len(calls) == 1
    # The other servers of a place's chat answer as any session's.
    assert req(client, "GET", f"/api/experts/{sid}/expert_services/tools?token={mine}")[0] == 200
    # The place is gone: its token opens nothing.
    monkeypatch.setattr(tasks, "call", real)
    places.leave(s, p)
    assert req(client, "GET", f"{base}/tools?token={mine}")[0] == 403
    assert req(client, "POST", f"{base}/tool", body)[0] == 403
    assert req(client, "GET", f"{base}/tools?token={main}")[0] == 200
