"""Characters and their residents (`characters/store.py`), and the shipped one (`characters/seed.py`)."""
from _characters_conftest import *  # noqa: F401,F403
from _characters_conftest import needs_git
import json
import os
import shutil

import pytest

from fused_render.characters import history, paths, plugin, seed, store
from fused_render.characters import home as hm


# ----------------------------------------------------------------- characters ---
def test_create_makes_the_home_and_its_manifest():
    c = make_character(face={"shape": "cloud"})
    assert c.home == os.path.join(paths.root(), "canvas-bot")
    assert json.load(open(os.path.join(c.home, "character.json"))) == {
        "id": c.id, "key": "canvas", "name": "Canvas Bot", "about": ABOUT, "scope": "canvas",
        "face": {"shape": "cloud"}, "model": "sonnet", "effort": "medium", "enabled": True}
    assert len(c.id) == 8 and c.plugin_name == "canvasbot"
    for d in ("skills", "lessons", "lessons-archive", "residents", ".character"):
        assert os.path.isdir(os.path.join(c.home, d)), d
    assert open(os.path.join(c.home, "memory.md")).read() == ""
    assert json.load(open(os.path.join(c.home, "skills.json"))) == {}
    assert open(os.path.join(c.home, ".gitignore")).read() == ".character/\nresidents/*/.resident/\n"
    assert store.get(c.id) == c and store.by_key("canvas") == c and store.all() == [c]
    assert store.for_scope("canvas") == c and store.for_scope("repo") is None
    assert store.get("nope") is None and store.get("") is None and store.by_key("nope") is None


@needs_git
def test_create_starts_the_home_s_history():
    c = make_character()
    assert subjects(c.home) == ["Created"] and dirty(c.home) == []
    assert history.changes(c.home) == []  # bookkeeping is not something it learned


def test_a_second_home_of_the_same_name_gets_its_own_folder():
    a, b = make_character(), make_character(key="other")
    assert (os.path.basename(a.home), os.path.basename(b.home)) == ("canvas-bot", "canvas-bot-2")
    assert a.id != b.id and {c.id for c in store.all()} == {a.id, b.id}


def test_create_refuses_an_unknown_scope_and_tidies_its_text():
    with pytest.raises(store.Invalid):
        make_character(scope="repo")
    assert store.all() == []
    c = make_character(name="  Canvas \n Bot ", about=" lives\nin  canvases ")
    assert (c.name, c.about) == ("Canvas Bot", "lives in canvases")


@needs_git
def test_update_changes_the_settings_in_one_commit():
    c = make_character()
    got = store.update(c.id, model="opus", effort="high")
    assert (got.model, got.effort, got.enabled) == ("opus", "high", True)
    assert (store.get(c.id).model, store.get(c.id).effort) == ("opus", "high")
    assert subjects(c.home) == ["Settings", "Created"]
    for bad in ({"model": ""}, {"model": "x" * 81}, {"effort": "wild"}):
        with pytest.raises(store.Invalid):
            store.update(c.id, **bad)
    with pytest.raises(store.Invalid):
        store.update("nope", model="opus")
    assert store.update(c.id, effort="").effort == ""  # the agent's own default
    assert store.update(c.id, enabled=False).enabled is False
    assert store.for_scope("canvas") is None  # switched off: it lives nowhere
    assert store.get(c.id).enabled is False and store.update(c.id, enabled=True).enabled is True


def test_the_cycle_s_state_is_the_app_s_and_not_in_git():
    c = make_character()
    assert store.state(c) == {"last_cycle": 0, "cycle": None}
    assert store.change_state(c, lambda d: d.update(last_cycle=5.0))["last_cycle"] == 5.0
    assert store.state(c) == {"last_cycle": 5.0, "cycle": None}
    with open(os.path.join(c.home, ".character", "state.json"), "w") as fh:
        fh.write("[1, 2]")  # not a state: read as none
    assert store.state(c) == {"last_cycle": 0, "cycle": None}


# -------------------------------------------------------------------- canvas ---
def test_canvas_of_a_clone_without_a_marker_is_known_by_env_and_name():
    clone = make_clone("alpha")
    want = {"kind": "canvas", "id": "prod/alpha", "env": "prod", "name": "alpha", "dir": clone}
    assert store.canvas_of(clone) == want
    assert store.canvas_of(os.path.join(clone, "canvas.toml")) == want
    assert store.canvas_of(os.path.join(clone, "nodes", "deep", "udf.py")) == want
    assert store.canvas_of(clone + os.sep) == want


def test_canvas_of_a_marked_clone_carries_the_canvas_s_own_id():
    clone = make_clone("alpha", marker="col-123")
    assert store.canvas_of(clone) == {"kind": "canvas", "id": "col-123", "env": "prod", "name": "alpha", "dir": clone}
    other = make_clone("beta", env="staging", marker="col-9")
    assert store.canvas_of(os.path.join(other, "a.py")) == {"kind": "canvas", "id": "col-9", "env": "staging", "name": "beta",
                                                           "dir": other}


def test_canvas_of_is_none_for_what_is_not_a_live_clone(tmp_path):
    from fused_render import canvases

    reference = make_clone("mirrored", marker="col-1", sync="mirror")
    team = os.path.join(canvases.canvases_root("prod"), "team", "shared")
    os.makedirs(team)
    make_clone("alpha")
    for not_one in ("", None, str(tmp_path), reference, os.path.join(reference, "a.py"), team,
                    canvases.clones_root("prod"), os.path.join(canvases.clones_root("prod"), "never-pulled"),
                    "relative/path"):
        assert store.canvas_of(not_one) is None, not_one


def test_canvas_of_never_raises(monkeypatch):
    from fused_render import canvases

    clone = make_clone("alpha")
    monkeypatch.setattr(canvases, "clone_dir_for", lambda p: 1 / 0)
    assert store.canvas_of(clone) is None


# ----------------------------------------------------------------- residents ---
def test_a_resident_is_made_once_per_canvas():
    c = make_character()
    clone = make_clone("alpha")
    canvas = store.canvas_of(clone)
    r = store.ensure_resident(c, canvas)
    assert r.key == f"res-{r.id}:main" and len(r.id) == 8 and r.character == c.id
    assert r.home == os.path.join(c.home, "residents", f"alpha-{r.id}") and r.place == canvas and r.created > 0
    assert json.load(open(os.path.join(r.home, "resident.json"))) == {
        "id": r.id, "character": c.id, "place": canvas, "created": r.created}
    for d in ("inbox", "inbox-archive", ".resident", ".claude"):
        assert os.path.isdir(os.path.join(r.home, d)), d
    assert open(os.path.join(r.home, "memory.md")).read() == ""
    assert open(os.path.join(r.home, "CLAUDE.md")).read() == hm.charter(c.name, c.about, canvas)
    assert open(os.path.join(r.home, ".claude", "settings.json")).read() == hm.SETTINGS_TEXT
    # Asked again (another task on the canvas, a file inside it, the page): the same one.
    again = [store.ensure_resident(c, store.canvas_of(p)) for p in (clone, os.path.join(clone, "a.py"))]
    assert [x.id for x in again] == [r.id, r.id] and again[0] == r
    assert [x.id for x in store.residents(c)] == [r.id] and os.listdir(os.path.join(c.home, "residents")) == [
        os.path.basename(r.home)]
    assert store.resident(r.id) == (c, r) and store.resident_for(c, canvas) == r
    assert store.resident("nope") == (None, None) and store.resident("") == (None, None)


def test_each_canvas_has_its_own_resident():
    c = make_character()
    a, _ = resident_in(c, "alpha")
    b, _ = resident_in(c, "beta")
    s, _ = resident_in(c, "alpha", env="staging")  # the same name in another environment is another canvas
    assert len({a.id, b.id, s.id}) == 3
    assert sorted(r.place["id"] for r in store.residents(c)) == ["prod/alpha", "prod/beta", "staging/alpha"]
    assert store.resident_for(c, {"id": "prod/gamma", "env": "prod", "name": "gamma", "dir": "/x"}) is None


@needs_git
def test_a_new_resident_is_one_commit_and_its_state_stays_out_of_git():
    c = make_character()
    r, _ = resident_in(c)
    assert subjects(c.home) == ["Moved into alpha", "Created"]
    store.change_res_state(r, lambda d: d.update(main="sess-1"))
    store.change_state(c, lambda d: d.update(last_cycle=1.0))
    assert dirty(c.home) == []  # .resident/ and .character/ are ignored
    resident_in(c)  # asked again: nothing new to commit
    assert subjects(c.home) == ["Moved into alpha", "Created"]


def test_a_renamed_canvas_keeps_its_resident():
    c = make_character()
    old = make_clone("alpha", marker="col-1")
    r = store.ensure_resident(c, store.canvas_of(old))
    with open(os.path.join(r.home, "memory.md"), "w") as fh:
        fh.write("- [1 · 2026-12-01] The user wants parquet.\n")
    new = make_clone("renamed", marker="col-1")  # the same canvas id under its new name
    shutil.rmtree(old)
    moved = store.ensure_resident(c, store.canvas_of(new))
    assert moved.id == r.id and moved.home == r.home  # the folder keeps its first name
    assert moved.place == {"kind": "canvas", "id": "col-1", "env": "prod", "name": "renamed", "dir": new}
    assert store.resident(r.id)[1].place["name"] == "renamed"  # the record moved along
    assert "the canvas **renamed**" in open(os.path.join(r.home, "CLAUDE.md")).read()
    assert open(os.path.join(r.home, "memory.md")).read() == "- [1 · 2026-12-01] The user wants parquet.\n"
    assert len(store.residents(c)) == 1


def test_a_clone_that_gains_its_marker_keeps_its_resident():
    c = make_character()
    r, clone = resident_in(c, "alpha")  # known by <env>/<name>
    assert r.place["id"] == "prod/alpha"
    make_clone("alpha", marker="col-7")  # the marker is written later
    got = store.ensure_resident(c, store.canvas_of(clone))
    assert got.id == r.id and got.place["id"] == "col-7" and len(store.residents(c)) == 1


def test_two_canvases_with_ids_of_their_own_are_two_canvases_even_under_one_name():
    """The first canvas was removed and another took its name: the newcomer does not inherit the first one's
    memory. A name alone matches only while one side has no id of its own yet."""
    c = make_character()
    clone = make_clone("alpha", marker="col-1")
    first = store.ensure_resident(c, store.canvas_of(clone))
    make_clone("alpha", marker="col-2")  # a different canvas, same environment and name
    canvas = store.canvas_of(clone)
    assert canvas["id"] == "col-2" and store.resident_for(c, canvas) is None
    second = store.ensure_resident(c, canvas)
    assert second.id != first.id and second.home != first.home and len(store.residents(c)) == 2
    assert store.resident_for(c, canvas).id == second.id
    assert store.resident_for(c, dict(canvas, id="col-1")).id == first.id


def test_a_name_matches_while_either_side_has_no_id_of_its_own():
    same = store._same_place
    real = {"id": "col-1", "env": "prod", "name": "alpha"}
    assert same(real, dict(real, name="renamed", env="staging"))        # the id decides
    assert same(real, {"id": "prod/alpha", "env": "prod", "name": "alpha"})   # the clone lost / never had a marker
    assert same({"id": "prod/alpha", "env": "prod", "name": "alpha"}, real)
    assert same(real, {"id": "", "env": "prod", "name": "alpha"}) and same({"env": "prod", "name": "alpha"}, real)
    assert not same(real, {"id": "col-2", "env": "prod", "name": "alpha"})
    assert not same(real, {"id": "prod/alpha", "env": "staging", "name": "alpha"})
    assert not same(real, {"id": "prod/beta", "env": "prod", "name": "beta"})
    assert not same({"id": "", "env": "prod", "name": "alpha"}, {"id": "", "env": "prod", "name": "beta"})
    # `<env>/<name>` of ANOTHER place is an id like any other, not a placeholder for this one.
    assert not same({"id": "staging/alpha", "env": "prod", "name": "alpha"}, real)
    # Places of two kinds are never one place, whatever their ids and names say.
    assert not same(dict(real, kind="canvas"), dict(real, kind="project"))
    assert same(dict(real, kind="canvas"), dict(real, kind="canvas", name="renamed"))


def test_the_manifest_names_a_place_and_its_kind():
    """What is stored is not named after one kind of place (D1688): `place.kind` says what the rest means."""
    c = make_character()
    r, clone = resident_in(c)
    d = json.load(open(os.path.join(r.home, "resident.json")))
    assert set(d) == {"id", "character", "place", "created"}
    assert d["place"] == {"kind": "canvas", "id": "prod/alpha", "env": "prod", "name": "alpha", "dir": clone}
    # A kind this build does not know keeps its record and gets no folder: nothing to read, nowhere to start a task.
    got = _forge(r, kind="project")
    assert (got.place["kind"], got.place["name"], got.place["dir"]) == ("project", "alpha", "")
    assert _forge(r, kind="").place["dir"] == ""
    assert _forge(r, kind="canvas").place["dir"] == clone


def _forge(r, **canvas):
    path = os.path.join(r.home, "resident.json")
    d = json.load(open(path))
    d["place"].update(canvas)
    with open(path, "w") as fh:
        json.dump(d, fh)
    return store.resident(r.id)[1]


def test_the_canvas_folder_of_a_manifest_is_kept_only_when_it_is_that_canvas_s_clone(tmp_path):
    """`resident.json` is in a folder the resident's own session can write, and `canvas.dir` decides what that
    session may read and where its tasks start."""
    c = make_character()
    r, clone = resident_in(c)
    beta = make_clone("beta")
    staging = make_clone("alpha", env="staging")
    assert store.resident(r.id)[1].place["dir"] == clone == store.residents(c)[0].place["dir"]
    assert _forge(r, dir=clone + os.sep).place["dir"] in (clone, clone + os.sep)  # the same folder, spelled twice
    (tmp_path / "private").mkdir()
    for forged in (str(tmp_path / "private"), os.path.expanduser("~"), "/", paths.root(), r.home,
                   beta,                             # a clone, of another canvas
                   staging,                          # the same name in another environment
                   os.path.join(clone, "nodes"),     # inside the clone is not the clone
                   os.path.dirname(clone), "relative/alpha", "", 7, None, ["x"]):
        got = _forge(r, dir=forged)
        assert got.place["dir"] == "", forged
        assert (got.place["id"], got.place["env"], got.place["name"]) == ("prod/alpha", "prod", "alpha")
    assert _forge(r, dir=clone).place["dir"] == clone
    # … and a manifest cannot move the canvas under a folder either: env and name must be the folder's own.
    assert _forge(r, dir=beta, name="beta").place["dir"] == beta
    assert _forge(r, dir=beta, name="alpha").place["dir"] == ""
    assert _forge(r, dir=staging, env="prod", name="alpha").place["dir"] == ""


def test_a_clone_that_is_gone_is_still_the_canvas_s_folder():
    """Whether the folder exists is asked where it matters (launch.spec, sources.discover): the record keeps its
    place, so the pane can say the canvas is gone."""
    c = make_character()
    r, clone = resident_in(c)
    shutil.rmtree(clone)
    assert store.resident(r.id)[1].place["dir"] == clone


def test_a_canvas_folder_that_cannot_be_checked_is_no_folder(monkeypatch):
    from fused_render import canvases

    c = make_character()
    r, clone = resident_in(c)
    monkeypatch.setattr(canvases, "clone_dir_for", lambda p: 1 / 0)
    assert store.resident(r.id)[1].place["dir"] == ""


def test_no_character_acts_on_its_own_while_canvases_is_off(monkeypatch):
    from fused_render.shell import prefs

    c = make_character()
    assert store.for_scope("canvas") == c
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert store.for_scope("canvas") is None
    assert store.get(c.id) == c and store.all() == [c]  # still there to read; nothing is removed
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    assert store.for_scope("canvas") == c
    store.update(c.id, enabled=False)
    assert store.for_scope("canvas") is None  # its own switch does the same


def test_a_resident_s_state_has_its_defaults():
    c = make_character()
    r, _ = resident_in(c)
    blank = {"main": None, "folded": [], "sources": {}, "tasks": [], "task_notes": [], "run": None, "last_digest": 0}
    assert store.res_state(r) == blank
    got = store.change_res_state(r, lambda d: d["sources"].update(s1={"path": "/p", "line": 3}))
    assert got["sources"] == {"s1": {"path": "/p", "line": 3}}
    assert store.res_state(r) == dict(blank, sources={"s1": {"path": "/p", "line": 3}})
    assert json.load(open(os.path.join(r.home, ".resident", "state.json")))["sources"]["s1"]["line"] == 3


def test_delete_resident_moves_the_folder_to_the_trash():
    c = make_character()
    r, clone = resident_in(c)
    other, _ = resident_in(c, "beta")
    with open(os.path.join(r.home, "memory.md"), "w") as fh:
        fh.write("- kept in the trash\n")
    store.delete_resident(c, r)
    assert not os.path.exists(r.home) and store.resident(r.id) == (None, None)
    assert [x.id for x in store.residents(c)] == [other.id]
    (trashed,) = os.listdir(os.path.join(paths.state_root(), "trash"))
    assert trashed.startswith(r.id + "-")
    assert open(os.path.join(paths.state_root(), "trash", trashed, "memory.md")).read() == "- kept in the trash\n"
    again = store.ensure_resident(c, store.canvas_of(clone))  # the canvas is opened again: a new, empty one
    assert again.id != r.id and open(os.path.join(again.home, "memory.md")).read() == ""


@needs_git
def test_delete_resident_is_a_commit():
    c = make_character()
    r, _ = resident_in(c)
    store.delete_resident(c, r)
    assert subjects(c.home)[0] == "Left alpha" and dirty(c.home) == []


def test_a_broken_resident_folder_is_skipped():
    c = make_character()
    r, _ = resident_in(c)
    bad = os.path.join(c.home, "residents", "broken-1")
    os.makedirs(bad)
    with open(os.path.join(bad, "resident.json"), "w") as fh:
        json.dump({"id": "bad1", "place": "not-an-object"}, fh)
    assert [x.id for x in store.residents(c)] == [r.id] and store.resident("bad1") == (None, None)


# ---------------------------------------------------------------------- seed ---
def test_seed_installs_the_canvas_bot_once_while_canvases_are_on(monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert seed.on() is False
    seed.seed()
    assert store.all() == [] and not os.path.exists(paths.root())  # Canvases off: nothing is made
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    assert seed.on() is True
    seed.seed()
    (c,) = store.all()
    assert (c.key, c.name, c.scope, c.enabled) == ("canvas", "Canvas Bot", "canvas", True)
    assert c.face["shape"] == "cloud" and c.about.startswith("the bot that lives in each of your canvases")
    skills = plugin.skills(c)
    assert [s["name"] for s in skills] == ["briefing-a-canvas-task", "getting-oriented-in-a-canvas"]
    assert {s["origin"] for s in skills} == {"shipped"} and not any(s["off"] for s in skills)
    assert all(s["description"] and s["body"] for s in skills)
    # The first cycle is the first night after it arrives.
    assert store.state(c)["last_cycle"] > 0
    seed.seed()
    assert [x.id for x in store.all()] == [c.id]  # once only


def test_seed_on_never_raises(monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "canvases_enabled", lambda: 1 / 0)
    assert seed.on() is False


@needs_git
def test_seeding_leaves_nothing_uncommitted():
    seed.seed()
    (c,) = store.all()
    assert dirty(c.home) == [] and subjects(c.home) == ["Settings", "Created"]
    assert history.changes(c.home) == []  # the shipped skills arriving is not something it learned
    seed.seed()
    assert subjects(c.home) == ["Settings", "Created"]


def _shipped_copy(tmp_path, monkeypatch):
    copy = tmp_path / "shipped"
    shutil.copytree(seed.SHIPPED, copy)
    monkeypatch.setattr(seed, "SHIPPED", str(copy))
    return copy / "canvas" / "skills"


def test_an_app_update_refreshes_an_untouched_shipped_skill_only(tmp_path, monkeypatch):
    skills = _shipped_copy(tmp_path, monkeypatch)
    seed.seed()
    (c,) = store.all()
    plugin.save(c, "getting-oriented-in-a-canvas", "My own words", "My own steps.")  # the user edited this one
    for name in ("briefing-a-canvas-task", "getting-oriented-in-a-canvas"):
        (skills / f"{name}.md").write_text(f"# {name} v2\ntrigger: the next build says so\n\nNew body of {name}.\n")
    (skills / "brand-new.md").write_text("# Brand new\n\nA skill the next build adds.\n")
    seed.seed()
    by = {s["name"]: s for s in plugin.skills(c)}
    assert by["briefing-a-canvas-task"]["body"] == "New body of briefing-a-canvas-task."
    assert by["briefing-a-canvas-task"]["description"] == \
        "briefing-a-canvas-task v2. Use when the next build says so"
    assert (by["getting-oriented-in-a-canvas"]["description"], by["getting-oriented-in-a-canvas"]["body"]) == (
        "My own words", "My own steps.")
    assert (by["brand-new"]["origin"], by["brand-new"]["description"]) == ("shipped", "Brand new")


def test_a_shipped_skill_the_user_deleted_stays_deleted(tmp_path, monkeypatch):
    _shipped_copy(tmp_path, monkeypatch)
    seed.seed()
    (c,) = store.all()
    plugin.delete(c, "briefing-a-canvas-task")
    seed.seed()
    assert [s["name"] for s in plugin.skills(c)] == ["getting-oriented-in-a-canvas"]


def test_a_switched_off_shipped_skill_stays_off_across_a_seed():
    seed.seed()
    (c,) = store.all()
    plugin.save(c, "briefing-a-canvas-task", None, None, off=True)
    seed.seed()
    by = {s["name"]: s for s in plugin.skills(c)}
    assert by["briefing-a-canvas-task"]["off"] is True and by["briefing-a-canvas-task"]["origin"] == "shipped"
