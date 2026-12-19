"""The task tools of a place's chat: a start is forced into the folder the app checked and raises no card, the
reach is the folder's tasks whoever started them, and the updates go to the place's own state. The main chat's
rules are untouched. The tasks API is a recorded stand-in: nothing is spawned."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os

import pytest

from fused_render.bots import tasktools
from fused_render.experts import chat, places, store, tasks
from fused_render.shell import prefs


@pytest.fixture
def world(tmp_path, monkeypatch):
    """An expert living in `proj`, its place, and the tasks API: `rows` is the listing, `calls` what was posted."""
    proj = tmp_path / "proj"
    (proj / "sub").mkdir(parents=True)
    (proj / "canvas.toml").write_text("")
    s = store.update(make_expert().id, places=["has:canvas.toml"])
    p = places.ensure(s, str(proj))
    rows, calls, watched = [], [], []

    def api(method, path, body=None, timeout=20):
        if method == "GET":
            return {"tasks": list(rows)}
        calls.append((path, body))
        return {"entry_id": f"e{len(calls)}", "key": f"pending:e{len(calls)}"}

    monkeypatch.setattr(tasktools, "api", api)
    monkeypatch.setattr(tasks, "watch", lambda home, rec, resumed=False: watched.append((home, rec["entry_id"])))
    monkeypatch.setattr(prefs, "claude_default_permission", lambda: "prompt")  # the user's default: ask
    return s, str(proj), p, rows, calls, watched


def _text(out):
    return out["content"][0]["text"]


def test_the_tools_say_the_place_s_rules(world):
    s, proj, p, *_ = world
    mine = {t["name"]: t["description"] for t in tasks.mcp_tools(s, p)}
    main = {t["name"]: t["description"] for t in tasks.mcp_tools(s)}
    assert set(mine) == set(main) == set(tasktools.TOOLS)
    assert f"({proj}); `folder` is ignored" in mine["task_start"] and "no approval card" in mine["task_start"]
    assert "user approves" not in mine["task_start"] and "user approves every new task" in main["task_start"]
    assert "every task that works in this folder, whoever started it" in mine["task_list"]
    assert "only the tasks you started" in main["task_list"]


def test_a_start_is_forced_into_the_checked_folder(world, tmp_path):
    s, proj, p, rows, calls, watched = world
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    out = tasks.call(s, "task_start", {"title": "Fix", "prompt": "Fix the chart", "folder": str(elsewhere),
                                       "path": str(elsewhere), "file": str(elsewhere)}, place=p)
    assert not out["isError"] and f"in {proj}" in _text(out) and "asks the user before risky steps" in _text(out)
    assert calls == [("/api/tasks/create", {"prompt": "Fix the chart", "target": proj, "title": "Fix",
                                            "permission_mode": "default"})]
    # Remembered by the place, not by the expert's own chat; the watcher reports to the place.
    (rec,) = places.state(p)["tasks"]
    assert (rec["entry_id"], rec["dir"], rec["head"]) == ("e1", proj, "Fix the chart")
    assert chat.load(s.home).get("tasks") in (None, []) and watched == [(p.home, "e1")]


@pytest.mark.parametrize("pref, mode", [("auto", "auto"), ("plan", "plan"), ("prompt", "default"),
                                        ("acceptEdits", "default")])
def test_a_started_task_runs_in_the_user_s_default_mode(world, monkeypatch, pref, mode):
    s, proj, p, rows, calls, _ = world
    monkeypatch.setattr(prefs, "claude_default_permission", lambda: pref)
    assert tasks.place_mode() == mode
    assert not tasks.call(s, "task_start", {"prompt": "go"}, place=p)["isError"]
    assert calls[-1][1]["permission_mode"] == mode and calls[-1][1]["target"] == proj


def test_no_start_where_the_folder_no_longer_checks_out(world, tmp_path):
    """The folder comes from the app's check, never from `place.json` (a file the session can write)."""
    s, proj, p, rows, calls, _ = world
    secret = tmp_path / "secret"
    secret.mkdir()
    m = json.load(open(os.path.join(p.home, "place.json")))
    json.dump({**m, "dir": str(secret)}, open(os.path.join(p.home, "place.json"), "w"))
    assert places.get(s, p.id) is None  # pointed elsewhere it is no place: its session's token is refused (routes)
    json.dump(m, open(os.path.join(p.home, "place.json"), "w"))
    os.remove(os.path.join(proj, "canvas.toml"))  # the folder stopped matching the pattern
    assert tasks.call(s, "task_start", {"prompt": "go"}, place=p)["isError"] and calls == []
    # … and then it reaches only what it started itself.
    rows.append({"entry_id": "t1", "key": "k1", "title": "Theirs", "status": "done", "target": proj})
    assert "No tasks" in _text(tasks.call(s, "task_list", {}, place=p))


def test_it_reaches_the_folder_s_tasks_and_its_own(world, tmp_path):
    s, proj, p, rows, calls, watched = world
    tasks.call(s, "task_start", {"title": "Mine", "prompt": "go"}, place=p)  # e1
    rows += [
        {"entry_id": "e1", "key": "s-e1", "session_id": "s-e1", "title": "Mine", "status": "done", "target": proj},
        {"entry_id": "t1", "key": "k1", "session_id": "k1", "title": "Users", "status": "in_progress", "project": proj,
         "target": os.path.join(proj, "sub", "a.py")},
        {"entry_id": "t2", "key": "k2", "title": "Sub", "status": "done", "target": os.path.join(proj, "sub")},
        {"entry_id": "t3", "key": "k3", "title": "Elsewhere", "status": "done", "target": str(tmp_path / "other")},
        {"entry_id": "t4", "key": "k4", "title": "Sibling", "status": "done", "target": proj + "-2"}]
    listed = _text(tasks.call(s, "task_list", {}, place=p))
    assert all(f"[{i}]" in listed for i in ("e1", "t1", "t2")) and "[t3]" not in listed and "[t4]" not in listed
    # Follow up on, stop and archive one somebody else started in the folder.
    del calls[:]
    assert _text(tasks.call(s, "task_send", {"task": "t1", "text": "use parquet"}, place=p)).startswith("ok, sent")
    assert _text(tasks.call(s, "task_stop", {"task": "t1"}, place=p)).startswith("ok, stopped")
    assert _text(tasks.call(s, "task_archive", {"task": "t2"}, place=p)).startswith("ok, archived")
    assert [c[0] for c in calls] == ["/api/tasks/k1/send", "/api/tasks/k1/cancel", "/api/tasks/archive"]
    # One outside the folder reads as not there.
    out = tasks.call(s, "task_send", {"task": "t3", "text": "hi"}, place=p)
    assert out["isError"] and 'no task with id "t3" in this folder' in _text(out) and len(calls) == 3
    assert tasks.call(s, "task_stop", {"task": "t4"}, place=p)["isError"]
    # A follow-up on one it started is watched again.
    del watched[:]
    tasks.call(s, "task_send", {"task": "e1", "text": "and the legend"}, place=p)
    assert watched == [(p.home, "e1")]
    assert tasks.running(proj) == 1 and tasks.running("") == 0 and tasks.running(str(tmp_path / "other")) == 0
    # The expert's own main chat still sees only what IT started: none of these.
    assert "No tasks that you started" in _text(tasks.call(s, "task_list", {}))
    assert tasks.call(s, "task_send", {"task": "t1", "text": "x"})["isError"]


def test_the_main_chat_s_start_is_unchanged(world, tmp_path):
    s, proj, p, rows, calls, watched = world
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    out = tasks.call(s, "task_start", {"title": "T", "prompt": "go", "folder": str(elsewhere)})
    assert not out["isError"] and calls[0][1]["target"] == str(elsewhere)  # its `folder` is honoured
    assert calls[0][1]["permission_mode"] == "default" and watched == [(s.home, "e1")]
    assert [r["entry_id"] for r in chat.load(s.home)["tasks"]] == ["e1"] and places.state(p)["tasks"] == []


def test_an_update_waits_in_the_place_until_its_chat_hears_it(world):
    s, proj, p, rows, calls, _ = world
    tasks._tell(p.home, 'The task "Fix" [e1] finished.')  # no live session: kept
    assert places.state(p)["task_notes"] == ['The task "Fix" [e1] finished.']
    assert chat.load(s.home).get("task_notes") in (None, [])
    out = _text(tasks.call(s, "task_list", {}, place=p))
    assert out.startswith("Since you last looked") and 'The task "Fix" [e1] finished.' in out
    assert places.state(p)["task_notes"] == []


def test_a_task_s_end_starts_the_folder_s_chat_again_when_its_session_is_gone(world, monkeypatch):
    """A chat's session ends 30 s after its turn and a task takes longer: the place's chat is started again with
    the update (the same session, the place's own key). Not while a turn is open there, and never the expert's
    own main chat: there the note waits."""
    from fused_render import claude_spawn
    s, proj, p, rows, calls, _ = world
    places.change(p, lambda d: d.update(main="sid-1"))
    chat.change(s.home, lambda d: d.update(main="sid-0"))
    started, live = [], []
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: object())
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda target, prompt, mode, **kw: started.append((target, prompt, mode, kw)) or {"run_id": "r1"})
    monkeypatch.setattr(store, "live_runs", lambda home: list(live))

    tasks._tell(p.home, 'The task "Fix" [e1] finished.')
    (target, prompt, mode, kw), = started
    assert target == p.home and prompt.startswith("[Task update from the app, not typed by the user] The task")
    assert mode == "auto" and kw["session_id"] == "sid-1" and kw["expert"] == p.key
    assert (kw["model"], kw["effort"]) == (s.model, s.effort)
    assert places.state(p)["task_notes"] == []  # delivered, not kept as well

    live.append({"sessions": ["sid-1"]})  # a turn is open in the chat: its next task tool call carries it
    tasks._tell(p.home, "second")
    assert len(started) == 1 and places.state(p)["task_notes"] == ["second"]

    live.clear()
    tasks._tell(s.home, "for the expert itself")  # the main chat is never woken
    assert len(started) == 1 and chat.load(s.home)["task_notes"] == ["for the expert itself"]
