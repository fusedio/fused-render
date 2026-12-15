"""`/api/characters*` through the real app (`characters/routes.py`, docs/characters.md §7): each route's shape,
the `X-Fused` guard on every write, and the two doors sessions use."""
from _characters_conftest import *  # noqa: F401,F403
from _characters_conftest import needs_git
import json
import os
import threading
from urllib.parse import quote

import pytest

from fused_render.bots import tasktools
from fused_render.characters import launch, learn, paths, plugin, routes, sources, store
from fused_render.characters import home as hm
from fused_render.claude_agent import agent_module

P = "/api/characters"
ROW_KEYS = {"id", "key", "name", "about", "scope", "face", "model", "effort", "enabled", "residents", "running",
            "waiting", "learning", "last_learned", "updated", "last"}
RESIDENT_KEYS = {"id", "character", "home", "key", "canvas", "status", "session_id", "last", "updated", "created",
                 "memory_lines", "waiting", "tasks_running"}


@pytest.fixture
def c():
    return make_character(face={"shape": "cloud", "color": "#8a4fe0"})


# --------------------------------------------------------------------- list ---
def test_the_list_holds_each_character_s_row(api, c):
    status, out = api("GET", P)
    assert status == 200 and list(out) == ["characters"]
    (row,) = out["characters"]
    assert set(row) == ROW_KEYS
    assert row == {"id": c.id, "key": "canvas", "name": "Canvas Bot", "about": ABOUT, "scope": "canvas",
                   "face": {"shape": "cloud", "color": "#8a4fe0"}, "model": "sonnet", "effort": "medium",
                   "enabled": True, "residents": 0, "running": 0, "waiting": 0, "learning": None,
                   "last_learned": 0.0, "updated": 0.0, "last": None}


def test_the_list_is_empty_while_canvases_is_off(api, c, monkeypatch):
    from fused_render.shell import prefs

    resident_in(c)
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert api("GET", P) == (200, {"characters": []})
    assert api("GET", f"{P}/for?path={quote(make_clone('alpha'))}") == (
        200, {"character": None, "resident": None, "canvas": None})
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    assert [x["id"] for x in api("GET", P)[1]["characters"]] == [c.id]


def test_the_list_without_any_character_is_empty(api):
    assert api("GET", P) == (200, {"characters": []})
    assert api("GET", f"{P}/nope") == (404, {"error": "no such bot"})


def test_the_row_counts_what_happens_in_its_canvases(api, c):
    a, a_clone = resident_in(c, "alpha")
    b, _ = resident_in(c, "beta")
    write_transcript(a_clone, "task-1", [user("Fix the join")])
    sources.add_note(b, "Note", "x")
    hm.write_text(os.path.join(c.home, "lessons", "20261201-010000-r1.md"), "# Lessons from the canvas alpha\n\n- [user] x\n")
    store.change_res_state(b, lambda d: d.update(main="chat-b"))
    write_transcript(b.home, "chat-b", [user("Hi"), dict(said("The basemap is dark."), timestamp="2026-12-02T08:30:00Z")])
    (row,) = api("GET", P)[1]["characters"]
    assert (row["residents"], row["running"], row["waiting"]) == (2, 0, 4)  # 2 conversations, a note, a lesson
    assert row["last"] == {"text": "The basemap is dark.", "at": 1796200200.0, "canvas": "beta"}
    assert row["updated"] >= b.created


# ---------------------------------------------------------------------- for ---
def test_for_answers_whose_canvas_a_folder_is(api, c, tmp_path):
    clone = make_clone("alpha")
    status, out = api("GET", f"{P}/for?path={quote(os.path.join(clone, 'roads.py'))}")
    assert status == 200 and out["character"]["id"] == c.id and set(out["character"]) == ROW_KEYS
    assert out["resident"] is None  # asking moves nobody in
    assert out["canvas"] == {"env": "prod", "name": "alpha", "dir": clone}
    assert store.residents(c) == []
    r = store.ensure_resident(c, store.canvas_of(clone))
    out = api("GET", f"{P}/for?path={quote(clone)}")[1]
    assert out["resident"]["id"] == r.id and set(out["resident"]) == RESIDENT_KEYS
    nobody = (200, {"character": None, "resident": None, "canvas": None})
    assert api("GET", f"{P}/for?path={quote(str(tmp_path))}") == nobody
    assert api("GET", f"{P}/for") == nobody and api("GET", f"{P}/for?path=") == nobody
    store.update(c.id, enabled=False)
    assert api("GET", f"{P}/for?path={quote(clone)}") == nobody


def test_for_counts_this_canvas_alone(api, c):
    """Asked by every New-task landing in a canvas, every few seconds: never a walk over all the residents."""
    a, a_clone = resident_in(c, "alpha")
    b, b_clone = resident_in(c, "beta")
    sources.add_note(a, "Note", "one")
    sources.add_note(b, "Note", "two")
    sources.add_note(b, "Note", "three")
    assert api("GET", f"{P}/{c.id}")[1]["character"]["residents"] == 2
    out = api("GET", f"{P}/for?path={quote(a_clone)}")[1]
    assert (out["character"]["residents"], out["character"]["waiting"], out["resident"]["waiting"]) == (1, 1, 1)
    assert set(out["character"]) == ROW_KEYS and out["character"]["id"] == c.id
    out = api("GET", f"{P}/for?path={quote(b_clone)}")[1]
    assert (out["character"]["residents"], out["character"]["waiting"], out["resident"]["id"]) == (1, 2, b.id)
    gamma = make_clone("gamma")  # a canvas it has not moved into
    out = api("GET", f"{P}/for?path={quote(gamma)}")[1]
    assert (out["character"]["residents"], out["character"]["waiting"], out["resident"]) == (0, 0, None)


def test_for_answers_nobody_while_canvases_is_off(api, c, monkeypatch):
    from fused_render.shell import prefs

    r, clone = resident_in(c)
    assert api("GET", f"{P}/for?path={quote(clone)}")[1]["resident"]["id"] == r.id
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert api("GET", f"{P}/for?path={quote(clone)}") == (200, {"character": None, "resident": None, "canvas": None})


# ---------------------------------------------------------------- residents ---
def test_posting_a_resident_is_idempotent(api, c, tmp_path):
    clone = make_clone("alpha", marker="col-1")
    status, out = api("POST", f"{P}/{c.id}/residents", {"path": clone})
    assert status == 200 and list(out) == ["resident"]
    row = out["resident"]
    assert set(row) == RESIDENT_KEYS
    assert row["key"] == f"res-{row['id']}:main" and row["character"] == c.id
    assert row["canvas"] == {"kind": "canvas", "id": "col-1", "env": "prod", "name": "alpha", "dir": clone, "exists": True}
    assert (row["status"], row["session_id"], row["last"], row["memory_lines"], row["waiting"], row["tasks_running"]) == (
        "idle", None, None, 0, 0, 0)
    assert os.path.isdir(row["home"]) and row["created"] == row["updated"] > 0
    again = api("POST", f"{P}/{c.id}/residents", {"path": os.path.join(clone, "roads.py")})
    assert again == (200, {"resident": row})
    assert [r.id for r in store.residents(c)] == [row["id"]]
    assert api("POST", f"{P}/{c.id}/residents", {"path": str(tmp_path)}) == (
        400, {"error": "That folder is not a canvas on this machine."})
    assert api("POST", f"{P}/{c.id}/residents", {})[0] == 400
    assert api("POST", f"{P}/nope/residents", {"path": clone}) == (404, {"error": "no such bot"})
    assert len(store.residents(c)) == 1


def test_one_character_with_its_residents_newest_first(api, c):
    a, _ = resident_in(c, "alpha")
    b, _ = resident_in(c, "beta")
    sources.add_note(a, "Note", "x")
    store.change_res_state(a, lambda d: d["sources"].update(s1={"path": "/gone", "at": a.created + 500, "waiting": False}))
    status, out = api("GET", f"{P}/{c.id}")
    assert status == 200 and set(out) == {"character", "residents"}
    assert [r["id"] for r in out["residents"]] == [a.id, b.id]  # alpha had the newest conversation
    assert out["character"]["residents"] == 2 and out["character"]["waiting"] == 1
    assert out["residents"][0]["waiting"] == 1 and out["residents"][0]["updated"] == a.created + 500
    assert api("GET", f"{P}/residents/{b.id}") == (200, {"resident": out["residents"][1]})
    assert api("GET", f"{P}/residents/nope") == (404, {"error": "no such bot"})


def test_a_resident_whose_canvas_folder_is_gone_says_so(api, c):
    import shutil

    r, clone = resident_in(c)
    shutil.rmtree(clone)
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["canvas"]["exists"] is False


def test_a_resident_s_status_follows_its_live_run(api, c, monkeypatch):
    r, _ = resident_in(c)
    agent = agent_module()
    monkeypatch.setattr(store, "live_runs", lambda folder: [{"run_id": "run-1"}] if folder == r.home else [])
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["status"] == "running"
    perm = agent._perm_dir(os.path.join(agent.RUNS, "run-1"))
    os.makedirs(perm)
    with open(os.path.join(perm, "p1.req.json"), "w") as fh:
        fh.write("{}")
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["status"] == "waiting"  # a card is open
    assert api("GET", P)[1]["characters"][0]["running"] == 1
    with open(os.path.join(perm, "p1.res.json"), "w") as fh:
        fh.write("{}")
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["status"] == "running"  # answered


def test_the_bot_leaves_a_canvas_and_a_later_visit_starts_afresh(api, c):
    r, clone = resident_in(c)
    hm.write_text(os.path.join(c.home, "memory.md"), "- [1 · 2026-12-01] The user wants parquet.\n")
    hm.write_text(os.path.join(r.home, "memory.md"), "- [1 · 2026-12-01] Roads joins on osm_id.\n")
    assert api("DELETE", f"{P}/residents/{r.id}") == (200, {"ok": True})
    assert store.residents(c) == [] and not os.path.exists(r.home)
    assert api("GET", f"{P}/residents/{r.id}")[0] == 404 and api("DELETE", f"{P}/residents/{r.id}")[0] == 404
    assert api("GET", f"{P}/for?path={quote(clone)}")[1]["resident"] is None
    # That canvas's memory went to the trash folder, not away; what it learned across canvases stays.
    (kept,) = os.listdir(os.path.join(paths.state_root(), "trash"))
    assert kept.startswith(r.id + "-")
    assert "osm_id" in open(os.path.join(paths.state_root(), "trash", kept, "memory.md")).read()
    assert "parquet" in open(os.path.join(c.home, "memory.md")).read()
    again = api("POST", f"{P}/{c.id}/residents", {"path": clone})[1]["resident"]
    assert again["id"] != r.id and again["memory_lines"] == 0 and again["session_id"] is None


def test_the_bot_cannot_leave_a_canvas_it_is_working_in(api, c, monkeypatch):
    r, _ = resident_in(c)
    monkeypatch.setattr(store, "live_runs", lambda folder: [{"run_id": "run-1"}] if folder == r.home else [])
    status, out = api("DELETE", f"{P}/residents/{r.id}")
    assert (status, out["error"]) == (409, "It is working in this canvas; try again when it is done.")
    monkeypatch.setattr(store, "live_runs", lambda folder: [])
    store.change_res_state(r, lambda d: d.update(run={"session": "s1", "dir": "/x", "started": 1}))  # a digest
    assert api("DELETE", f"{P}/residents/{r.id}")[0] == 409
    assert os.path.isdir(r.home) and len(store.residents(c)) == 1
    store.change_res_state(r, lambda d: d.update(run=None))
    assert api("DELETE", f"{P}/residents/{r.id}")[0] == 200


# -------------------------------------------------------------------- patch ---
def test_patch_changes_the_settings(api, c):
    status, out = api("PATCH", f"{P}/{c.id}", {"model": "opus", "effort": "high", "name": "ignored"})
    assert status == 200 and (out["character"]["model"], out["character"]["effort"]) == ("opus", "high")
    assert out["character"]["name"] == "Canvas Bot" and set(out["character"]) == ROW_KEYS
    assert api("PATCH", f"{P}/{c.id}", {"effort": "wild"}) == (400, {"error": "Unknown thinking level."})
    assert api("PATCH", f"{P}/{c.id}", {"model": ""}) == (400, {"error": "Pick a model."})
    assert api("PATCH", f"{P}/{c.id}", {"enabled": False})[1]["character"]["enabled"] is False
    assert store.get(c.id).enabled is False and store.get(c.id).model == "opus"
    assert api("PATCH", f"{P}/nope", {"model": "opus"}) == (404, {"error": "no such bot"})


# ------------------------------------------------------------------- memory ---
def test_the_character_s_memory_reads_and_writes(api, c):
    assert api("GET", f"{P}/{c.id}/memory") == (200, {"text": ""})
    assert api("PUT", f"{P}/{c.id}/memory", {"text": "- The user wants parquet."}) == (
        200, {"text": "- The user wants parquet.\n"})  # ends with a newline, for the next append
    assert open(os.path.join(c.home, "memory.md")).read() == "- The user wants parquet.\n"
    assert api("GET", f"{P}/{c.id}/memory") == (200, {"text": "- The user wants parquet.\n"})
    refused = (400, {"error": "Memory is plain text, at most 64 KB."})
    assert api("PUT", f"{P}/{c.id}/memory", {"text": ["a"]}) == refused
    assert api("PUT", f"{P}/{c.id}/memory", {}) == refused
    assert api("PUT", f"{P}/{c.id}/memory", {"text": "x" * (routes.MEMORY_MAX + 1)}) == refused
    assert api("GET", f"{P}/{c.id}/memory")[1]["text"] == "- The user wants parquet.\n"
    assert api("PUT", f"{P}/{c.id}/memory", {"text": ""}) == (200, {"text": ""})
    assert api("GET", f"{P}/nope/memory")[0] == 404 and api("PUT", f"{P}/nope/memory", {"text": "x"})[0] == 404


def test_a_resident_s_memory_reads_and_writes(api, c):
    r, _ = resident_in(c)
    other, _ = resident_in(c, "beta")
    url = f"{P}/residents/{r.id}/memory"
    assert api("GET", url) == (200, {"text": ""})
    assert api("PUT", url, {"text": "- [1 · 2026-12-14] Join on osm_id.\n- Dark basemap.\n"})[0] == 200
    assert api("GET", url)[1]["text"] == "- [1 · 2026-12-14] Join on osm_id.\n- Dark basemap.\n"
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["memory_lines"] == 2
    assert api("GET", f"{P}/residents/{other.id}/memory") == (200, {"text": ""})  # each canvas its own
    assert api("GET", f"{P}/{c.id}/memory") == (200, {"text": ""})
    assert api("PUT", url, {"text": 7})[0] == 400
    assert api("GET", f"{P}/residents/nope/memory")[0] == 404 and api("PUT", f"{P}/residents/nope/memory", {"text": ""})[0] == 404


A = "- [1 · 2026-12-01] The roads join on osm_id.\n"
B = "- [1 · 2026-12-14] Learned overnight.\n"
C_ = "- [1 · 2026-12-14] Typed by the user.\n"


@needs_git
@pytest.mark.parametrize("which", ["character", "resident"])
def test_a_save_over_a_memory_that_moved_on_keeps_both_sides_lines(api, c, which):
    """The editor's draft began from `base`; a learning run landed (or the chat wrote a line) meanwhile."""
    r, _ = resident_in(c)
    home, url = (c.home, f"{P}/{c.id}/memory") if which == "character" else (r.home, f"{P}/residents/{r.id}/memory")
    path = os.path.join(home, "memory.md")
    hm.write_text(path, A)
    base = api("GET", url)[1]["text"]
    hm.write_text(path, A + B)  # … while the editor was open
    status, out = api("PUT", url, {"text": A + C_, "base": base})
    assert status == 200 and sorted(out["text"].splitlines()) == sorted((A + B + C_).splitlines())
    assert open(path).read() == out["text"] and out["text"].endswith("\n")
    assert api("GET", url)[1]["text"] == out["text"]


def test_a_save_from_where_the_file_still_is_writes_the_draft(api, c):
    path = os.path.join(c.home, "memory.md")
    hm.write_text(path, A + B)
    # The draft removes a line: with nothing changed underneath, that is what is saved.
    assert api("PUT", f"{P}/{c.id}/memory", {"text": A, "base": A + B}) == (200, {"text": A})
    # Whitespace at the ends is not "moved on" (the editor may trim what it was given).
    assert api("PUT", f"{P}/{c.id}/memory", {"text": B, "base": A.rstrip("\n")}) == (200, {"text": B})
    assert api("PUT", f"{P}/{c.id}/memory", {"text": "", "base": B}) == (200, {"text": ""})


def test_a_save_without_a_base_writes_the_draft_as_before(api, c):
    path = os.path.join(c.home, "memory.md")
    hm.write_text(path, A + B)
    assert api("PUT", f"{P}/{c.id}/memory", {"text": C_}) == (200, {"text": C_})
    for not_text in (7, None, ["x"], {"a": 1}):  # a base that is not text is no base
        hm.write_text(path, A + B)
        assert api("PUT", f"{P}/{c.id}/memory", {"text": C_, "base": not_text}) == (200, {"text": C_}), not_text


def test_a_save_that_cannot_be_merged_writes_the_draft(api, c, monkeypatch):
    from fused_render.characters import history

    path = os.path.join(c.home, "memory.md")
    hm.write_text(path, A + B)
    monkeypatch.setattr(history, "merge_lines", lambda current, base, new: None)  # no git on this machine
    assert api("PUT", f"{P}/{c.id}/memory", {"text": A + C_, "base": A}) == (200, {"text": A + C_})


@needs_git
def test_a_draft_without_its_final_newline_does_not_double_a_line_when_merged(api, c):
    """A textarea's text often ends without a newline. Saved over a memory that gained a line meanwhile, every
    fact is still there once."""
    path = os.path.join(c.home, "memory.md")
    hm.write_text(path, A + B)  # B landed while the editor was open on A
    status, out = api("PUT", f"{P}/{c.id}/memory", {"text": A.rstrip("\n"), "base": A})
    assert status == 200 and out["text"] == A + B


@needs_git
def test_a_hand_edit_of_memory_is_a_change_in_the_feed(api, c):
    r, _ = resident_in(c)
    api("PUT", f"{P}/{c.id}/memory", {"text": "- The user wants parquet.\n"})
    api("PUT", f"{P}/residents/{r.id}/memory", {"text": "- Join on osm_id.\n"})
    status, out = api("GET", f"{P}/{c.id}/changes")
    assert status == 200 and [(x["kind"], x["label"]) for x in out["changes"]] == [
        ("edit", "You edited what it knows about alpha"), ("edit", "You edited what it knows across canvases")]
    assert dirty(c.home) == []
    assert api("GET", P)[1]["characters"][0]["last_learned"] == 0.0  # an edit is the user's, not something learned


# ------------------------------------------------------------------- skills ---
def test_skills_are_added_edited_switched_off_and_removed(api, c):
    url = f"{P}/{c.id}/skills"
    assert api("GET", url) == (200, {"skills": []})
    status, out = api("PUT", f"{url}/joining-layers", {"description": "Joining layers", "body": "Check the CRS.", "new": True})
    assert status == 200 and out == {"skill": {"name": "joining-layers", "description": "Joining layers",
                                               "body": "Check the CRS.", "off": False, "origin": "user", "learned_at": 0.0}}
    assert api("GET", url)[1]["skills"] == [out["skill"]]
    assert api("PUT", f"{url}/joining-layers", {"body": "Check both CRS."})[1]["skill"]["body"] == "Check both CRS."
    off = api("PUT", f"{url}/joining-layers", {"off": True})[1]["skill"]
    assert (off["off"], off["body"], off["description"]) == (True, "Check both CRS.", "Joining layers")
    assert plugin.build(c) == ""  # switched off: it reaches no session
    assert api("PUT", f"{url}/joining-layers", {"off": False})[1]["skill"]["off"] is False
    assert os.listdir(os.path.join(plugin.build(c), "skills")) == ["joining-layers"]
    assert api("DELETE", f"{url}/joining-layers") == (200, {"ok": True})
    assert api("GET", url) == (200, {"skills": []}) and plugin.build(c) == ""


def test_skill_refusals_are_sentences(api, c):
    url = f"{P}/{c.id}/skills"
    api("PUT", f"{url}/one", {"description": "d", "body": "b", "new": True})
    assert api("PUT", f"{url}/one", {"description": "d", "body": "b", "new": True}) == (
        400, {"error": "A skill with this name already exists. Edit that one, or use another name."})
    assert api("PUT", f"{url}/gone", {"description": "d", "body": "b"}) == (400, {"error": "There is no such skill."})
    assert api("PUT", f"{url}/Bad_Name", {"description": "d", "body": "b", "new": True})[0] == 400
    assert api("PUT", f"{url}/two", {"body": "b", "new": True})[0] == 400  # no description
    assert api("PUT", f"{url}/two", {"description": "d", "body": "b", "new": "yes"})[0] == 400  # `new` must be true
    assert api("DELETE", f"{url}/gone") == (400, {"error": "There is no such skill."})
    assert api("DELETE", f"{url}/%2e%2e")[0] in (400, 404, 405)
    assert api("GET", f"{P}/nope/skills")[0] == 404 and api("DELETE", f"{P}/nope/skills/one")[0] == 404
    assert [s["name"] for s in api("GET", url)[1]["skills"]] == ["one"] and os.path.isdir(c.home)


def test_the_off_switch_takes_only_a_boolean(api, c):
    url = f"{P}/{c.id}/skills"
    api("PUT", f"{url}/one", {"description": "d", "body": "b", "new": True})
    assert api("PUT", f"{url}/one", {"off": "true"})[1]["skill"]["off"] is False  # not a boolean: not a switch
    assert api("PUT", f"{url}/one", {"off": True, "body": "b2"})[1]["skill"] == {
        "name": "one", "description": "d", "body": "b2", "off": True, "origin": "user", "learned_at": 0.0}


@needs_git
def test_a_skill_edit_is_a_change_with_a_diff(api, c):
    url = f"{P}/{c.id}/skills"
    api("PUT", f"{url}/one", {"description": "When one", "body": "Step one.", "new": True})
    api("PUT", f"{url}/one", {"off": True})
    api("DELETE", f"{url}/one")
    changes = api("GET", f"{P}/{c.id}/changes")[1]["changes"]
    assert [x["label"] for x in changes] == ["You edited the skill one (removed)", "You edited the skill one",
                                             "You edited the skill one"]
    assert {x["kind"] for x in changes} == {"edit"} and dirty(c.home) == []
    status, first = api("GET", f"{P}/{c.id}/changes/{changes[-1]['sha']}")
    assert status == 200 and set(first) == {"sha", "at", "kind", "label", "canvas", "said", "diff"}
    assert first["diff"].splitlines()[0] == "### skills/one/SKILL.md" and "+Step one." in first["diff"].splitlines()
    assert api("GET", f"{P}/{c.id}/changes/{changes[-1]['sha'][:8]}")[1]["sha"] == changes[-1]["sha"]
    assert api("GET", f"{P}/{c.id}/changes/{'0' * 40}") == (404, {"error": "no such change"})
    assert api("GET", f"{P}/{c.id}/changes/HEAD") == (404, {"error": "no such change"})
    assert api("GET", f"{P}/nope/changes")[0] == 404 and api("GET", f"{P}/nope/changes/{changes[0]['sha']}")[0] == 404


def test_changes_of_a_new_character_is_an_empty_feed(api, c):
    assert api("GET", f"{P}/{c.id}/changes") == (200, {"changes": []})


# ------------------------------------------------------------------ lessons ---
def test_lessons_and_what_waits_in_a_canvas(api, c):
    r, clone = resident_in(c)
    assert api("GET", f"{P}/{c.id}/lessons") == (200, {"lessons": []})
    assert api("GET", f"{P}/residents/{r.id}/waiting") == (200, {"items": []})
    hm.write_text(os.path.join(c.home, "lessons", "20261201-010000-r1.md"),
                  "# Lessons from the canvas alpha (2026-12-01)\n\n- [user] Always use parquet.\n")
    (lesson,) = api("GET", f"{P}/{c.id}/lessons")[1]["lessons"]
    assert (lesson["file"], lesson["canvas"], lesson["text"]) == ("20261201-010000-r1.md", "alpha", "- [user] Always use parquet.")
    write_transcript(clone, "task-1", [user("Fix the join")])
    sources.note(r, "task-1", clone, "task")  # its turn's end was polled (the disk is asked only now and then)
    sources.add_note(r, 'Note from task "Fix the join"', "Always join on osm_id.")
    items = api("GET", f"{P}/residents/{r.id}/waiting")[1]["items"]
    assert sorted((x["kind"], x["title"]) for x in items) == [("note", 'Note from task "Fix the join"'), ("task", "Fix the join")]
    assert all(set(x) == {"kind", "title", "at"} for x in items)
    assert api("GET", f"{P}/residents/nope/waiting")[0] == 404 and api("GET", f"{P}/nope/lessons")[0] == 404


# -------------------------------------------------------------------- learn ---
def test_learn_answers_409_while_a_cycle_is_going(api, c):
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    learn._RUNNING[c.id] = threading.Event()
    busy = (409, {"error": "Canvas Bot is already learning."})
    assert api("POST", f"{P}/{c.id}/learn") == busy
    assert api("POST", f"{P}/residents/{r.id}/learn") == busy
    assert store.state(c)["cycle"] is None  # the refused start recorded nothing


def test_learn_with_nothing_waiting_starts_nothing(api, c):
    r, _ = resident_in(c)
    assert api("POST", f"{P}/{c.id}/learn") == (200, {"started": False})
    assert api("POST", f"{P}/residents/{r.id}/learn") == (200, {"started": False})
    assert learn._RUNNING == {}
    assert api("POST", f"{P}/nope/learn")[0] == 404 and api("POST", f"{P}/residents/nope/learn")[0] == 404


def test_learn_now_starts_a_cycle_and_the_row_shows_it(api, c, monkeypatch):
    """The route's own part: it starts the cycle (`learn.start`), and the list shows it while it runs. The run
    is a fake that holds until the test has read the row, then fails, so nothing lands."""
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    real = learn._cycle

    def spawn(c_, folder, prompt, key, record, stop_ev):
        record("learn-1")
        entered.set()
        assert release.wait(60)
        return ""

    def cycle(*args):
        try:
            real(*args)
        finally:
            finished.set()

    monkeypatch.setattr(learn, "_spawn", spawn)
    monkeypatch.setattr(learn, "_cycle", cycle)
    try:
        assert api("POST", f"{P}/{c.id}/learn") == (200, {"started": True})
        assert entered.wait(60)
        shown = api("GET", P)[1]["characters"][0]["learning"]
        assert (shown["phase"], shown["canvas"], shown["done"], shown["total"]) == ("digest", "alpha", 0, 1)
        assert api("POST", f"{P}/{c.id}/learn")[0] == 409
        assert api("POST", f"{P}/{c.id}/learn/stop") == (200, {"ok": True})
        assert learn._RUNNING[c.id].is_set()
    finally:
        release.set()
    assert finished.wait(60)
    for t in [t for t in threading.enumerate() if t.name == "character-learn"]:
        t.join(60)
    assert api("GET", P)[1]["characters"][0]["learning"] is None and learn._RUNNING == {}
    assert sources.count(r) == 1  # the stopped run landed nothing


def test_stop_without_a_cycle_is_fine(api, c):
    assert api("POST", f"{P}/{c.id}/learn/stop") == (200, {"ok": True})
    assert api("POST", f"{P}/nope/learn/stop")[0] == 404


# --------------------------------------------------------------------- chat ---
def test_a_resident_has_one_chat_and_new_chat_folds_it(api, c, monkeypatch):
    r, _ = resident_in(c)
    url = f"{P}/residents/{r.id}/chat"
    assert api("GET", url) == (200, {"session_id": None, "folded": []})
    assert routes.main_session(r.key) == ""
    routes.record_start(r.key, "sess-1")
    routes.record_start(r.key, "sess-1")  # the same answer twice: still one chat
    assert api("GET", url) == (200, {"session_id": "sess-1", "folded": []}) and routes.main_session(r.key) == "sess-1"
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["session_id"] == "sess-1"
    monkeypatch.setattr(store, "live_runs", lambda folder: [{"run_id": "run-1"}])
    assert api("POST", url + "/clear") == (409, {"error": "It is working; clear the chat when it is done."})
    monkeypatch.setattr(store, "live_runs", lambda folder: [])
    status, out = api("POST", url + "/clear")
    assert status == 200 and out["session_id"] is None and [f["session_id"] for f in out["folded"]] == ["sess-1"]
    assert out["folded"][0]["at"] > 0 and api("GET", url)[1] == out and routes.main_session(r.key) == ""
    assert api("POST", url + "/clear")[1] == out  # nothing to fold: unchanged
    routes.record_start(r.key, "sess-2")
    routes.record_start(r.key, "sess-3")  # a start that did not continue the chat folds the earlier one
    got = api("GET", url)[1]
    assert got["session_id"] == "sess-3" and [f["session_id"] for f in got["folded"]] == ["sess-1", "sess-2"]
    assert api("GET", f"{P}/residents/nope/chat")[0] == 404 and api("POST", f"{P}/residents/nope/chat/clear")[0] == 404


def test_only_a_resident_s_main_chat_is_recorded(c):
    r, _ = resident_in(c)
    for key, sid in ((f"res-{r.id}:digest", "learn-1"), (f"char-{c.id}:distill", "learn-2"), ("res-nope:main", "x"),
                     (r.key, ""), ("", "x"), (None, "x"), (f"{r.id}:main", "x")):
        routes.record_start(key, sid)
        assert routes.main_session(key) == ""
    assert store.res_state(r)["main"] is None and store.res_state(r)["folded"] == []


def test_the_agent_router_continues_and_records_a_resident_s_one_chat(c):
    """`routers/claude_agent.py`'s two hooks: a start that names no session continues the recorded chat, and a
    start's answer is recorded as the chat."""
    from fused_render.server.routers import claude_agent as router

    r, _ = resident_in(c)
    params = {"action": "start", "expert": r.key, "file": r.home, "message": "hi"}
    router._expert_main_resume(params)
    assert "session_id" not in params  # no chat yet: a fresh start
    router._expert_after(params, {"result": {"session_id": "sess-1", "run_id": "run-1"}})
    assert store.res_state(r)["main"] == "sess-1"
    second = {"action": "start", "expert": r.key, "file": r.home, "message": "again"}
    router._expert_main_resume(second)
    assert second["session_id"] == "sess-1"  # the other mount's first message continues it
    router._expert_after(second, {"result": {"session_id": "sess-1"}})
    assert store.res_state(r)["folded"] == []
    # A learning run's start is never the chat; neither is a refused start.
    router._expert_after({"action": "start", "expert": f"res-{r.id}:digest"}, {"result": {"session_id": "learn-1"}})
    router._expert_after({"action": "start", "expert": r.key}, {"result": {"error": "x", "reason": "character_off"}})
    router._expert_after({"action": "poll", "expert": r.key}, {"result": {"session_id": "other"}})
    assert store.res_state(r)["main"] == "sess-1" and store.res_state(r)["folded"] == []
    named = {"action": "start", "expert": r.key, "session_id": "sess-9"}
    router._expert_main_resume(named)
    assert named["session_id"] == "sess-9"  # a start that names a session is left alone


# ----------------------------------------------------------------- X-Fused ---
def test_every_write_needs_x_fused(api, c):
    r, clone = resident_in(c)
    plugin.save(c, "one", "d", "b", new=True)
    sources.add_note(r, "Note", "x")
    token = launch.new_token(r.id)
    writes = [
        ("PATCH", f"{P}/{c.id}", {"enabled": False}),
        ("POST", f"{P}/{c.id}/residents", {"path": make_clone("beta")}),
        ("PUT", f"{P}/{c.id}/memory", {"text": "- sneaked in\n"}),
        ("PUT", f"{P}/residents/{r.id}/memory", {"text": "- sneaked in\n"}),
        ("PUT", f"{P}/{c.id}/skills/two", {"description": "d", "body": "b", "new": True}),
        ("PUT", f"{P}/{c.id}/skills/one", {"off": True}),
        ("DELETE", f"{P}/{c.id}/skills/one", None),
        ("POST", f"{P}/{c.id}/learn", None),
        ("POST", f"{P}/{c.id}/learn/stop", None),
        ("POST", f"{P}/residents/{r.id}/learn", None),
        ("POST", f"{P}/residents/{r.id}/chat/clear", None),
        ("DELETE", f"{P}/residents/{r.id}", None),
        ("POST", f"{P}/tools/note", {"run_id": "run-1", "note": "x"}),
        ("POST", f"{P}/residents/{r.id}/character_tasks/tool", {"token": token, "name": "task_list", "args": {}}),
    ]
    routes.record_start(r.key, "sess-1")
    for method, path, body in writes:
        status, out = api(method, path, body, fused=False)
        assert status == 403 and "error" in out, (method, path, status, out)
    # Nothing happened.
    assert store.get(c.id).enabled is True and len(store.residents(c)) == 1
    assert open(os.path.join(c.home, "memory.md")).read() == "" and open(os.path.join(r.home, "memory.md")).read() == ""
    assert [(s["name"], s["off"]) for s in plugin.skills(c)] == [("one", False)]
    assert learn._RUNNING == {} and store.state(c)["cycle"] is None
    assert store.res_state(r)["main"] == "sess-1" and len(sources.notes(r)) == 1


def test_reads_need_no_header(api, c):
    r, clone = resident_in(c)
    for path in (P, f"{P}/for?path={quote(clone)}", f"{P}/{c.id}", f"{P}/{c.id}/memory", f"{P}/{c.id}/skills",
                 f"{P}/{c.id}/lessons", f"{P}/{c.id}/changes", f"{P}/residents/{r.id}", f"{P}/residents/{r.id}/chat",
                 f"{P}/residents/{r.id}/memory", f"{P}/residents/{r.id}/waiting"):
        assert api("GET", path, fused=False)[0] == 200, path


# ------------------------------------------------------------ session doors ---
def test_the_resident_s_tool_server_is_behind_its_token(api, c, monkeypatch):
    r, clone = resident_in(c)
    other, _ = resident_in(c, "beta")
    token = launch.new_token(r.id)
    base = f"{P}/residents/{r.id}/character_tasks"
    status, out = api("GET", f"{base}/tools?token={token}", fused=False)  # botmcp's GET carries no header
    assert status == 200 and [t["name"] for t in out["tools"]] == ["task_start", "task_list", "task_read", "task_send", "task_stop"]
    refused = (403, {"error": "bad or expired session token"})
    assert api("GET", f"{base}/tools?token=guess") == refused and api("GET", f"{base}/tools") == refused
    assert api("GET", f"{P}/residents/{other.id}/character_tasks/tools?token={token}") == refused  # one resident's token
    assert api("GET", f"{P}/residents/nope/character_tasks/tools?token={token}")[0] == 404
    assert api("GET", f"{P}/residents/{r.id}/expert_services/tools?token={token}") == (400, {"error": "unknown server"})
    monkeypatch.setattr(tasktools, "rows", lambda bot_id="": [
        {"entry_id": "e1", "key": "k1", "title": "Fix the join", "status": "in_progress", "target": clone},
        {"entry_id": "e2", "key": "k2", "title": "Elsewhere", "status": "in_progress", "target": "/elsewhere"}])
    status, out = api("POST", f"{base}/tool", {"token": token, "name": "task_list", "args": {}})
    assert status == 200 and out["isError"] is False
    assert "Fix the join" in out["content"][0]["text"] and "Elsewhere" not in out["content"][0]["text"]
    assert api("POST", f"{base}/tool", {"token": "guess", "name": "task_list"}) == refused
    assert api("POST", f"{base}/tool", {"name": "task_list"}) == refused
    assert api("POST", f"{P}/residents/{other.id}/character_tasks/tool", {"token": token, "name": "task_list"}) == refused
    status, out = api("POST", f"{base}/tool", {"token": token, "name": "rm_rf", "args": "junk"})
    assert status == 200 and out["isError"] is True


def test_a_task_s_note_arrives_through_the_note_door(api, c):
    r, clone = resident_in(c)
    run_dir = os.path.join(agent_module().RUNS, "run-1")
    os.makedirs(run_dir)
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"file": os.path.join(clone, "roads.py"), "resumed_from": "sess-1"}, fh)
    assert api("POST", f"{P}/tools/note", {"run_id": "run-1", "note": "Always join on osm_id."}) == (
        200, {"text": "Sent to Canvas Bot. It keeps it with what it knows about this canvas."})
    assert [n["text"] for n in sources.notes(r)] == ["Always join on osm_id."]
    assert api("GET", f"{P}/residents/{r.id}")[1]["resident"]["waiting"] == 1
    assert api("POST", f"{P}/tools/note", {"run_id": "no-such-run", "note": "x"}) == (
        404, {"error": "This task is not working in a canvas that has a bot; nothing was sent."})
    assert api("POST", f"{P}/tools/note", {"run_id": "run-1"})[0] == 400
    assert api("POST", f"{P}/tools/note", {"run_id": "run-1", "note": "x" * 3000})[0] == 400
    assert api("POST", f"{P}/tools/note")[0] in (400, 404, 422)  # no body at all: refused, nothing written
    assert len(sources.notes(r)) == 1
