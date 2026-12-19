"""Where an expert lives: the three pattern forms, the folders nobody lives in, and a place's life on disk (made
once per folder, checked against the patterns before its folder is used, moved to the trash on leave)."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os

import pytest

from fused_render.experts import history, paths, places, store


@pytest.fixture(autouse=True)
def _idle(monkeypatch):
    monkeypatch.setattr(store, "live_runs", lambda home: [])


def living(tmp_path, patterns, name="Canvas"):
    s = make_expert(name, "Fused canvases")
    return store.update(s.id, places=patterns)


# ----------------------------------------------------------------- patterns ---
@pytest.mark.parametrize("pattern, folder, hit", [
    # a glob on the absolute path: `*` stays within one segment, `**` spans any number, `?` is one character
    ("/a/*", "/a/b", True), ("/a/*", "/a/b/c", False), ("/a/*", "/a", False),
    ("/a/**", "/a", True), ("/a/**", "/a/b/c", True), ("/a/**/b", "/a/b", True), ("/a/**/b", "/a/x/y/b", True),
    ("/a/?", "/a/x", True), ("/a/?", "/a/xy", False), ("/a/b.c", "/a/bxc", False),
    # one that does not start with `/` or `~` matches trailing segments
    ("proj-*", "/x/y/proj-1", True), ("proj-*", "/x/y/proj-1/z", False), ("work/*/app", "/h/work/q/app", True),
    ("**/src", "/src", True),
    # a regex is a full match of the whole path
    ("re:/a/(b|c)", "/a/c", True), ("re:/a/(b|c)", "/a/c/d", False), ("re:.*/canvas-\\d+", "/x/canvas-12", True),
    # one that cannot be read matches nothing, and never raises
    ("re:(", "/a", False), ("re:", "/a", False), ("has:", "/a", False), ("has:a/b", "/a", False),
])
def test_a_pattern_matches_a_folder_s_path(pattern, folder, hit):
    assert places.matches(pattern, folder) is hit


def test_tilde_is_the_user_s_home(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    places._glob.cache_clear()
    assert places.matches("~/work/*", str(tmp_path / "work" / "a"))
    assert not places.matches("~/work/*", "/elsewhere/work/a")


def test_has_names_a_direct_child(tmp_path):
    (tmp_path / "proj" / "sub").mkdir(parents=True)
    (tmp_path / "proj" / "canvas.toml").write_text("")
    assert places.matches("has:canvas.toml", str(tmp_path / "proj"))
    assert not places.matches("has:canvas.toml", str(tmp_path / "proj" / "sub"))
    assert places.matches("has:sub", str(tmp_path / "proj"))  # a folder counts too


def test_what_the_store_keeps(tmp_path):
    assert places.clean([" has:canvas.toml ", "", "re:.*/x", "~/a/**"]) == ["has:canvas.toml", "re:.*/x", "~/a/**"]
    assert places.clean(None) == []
    for bad in ("has:a/b", ["re:("], ["re:"], ["has:.."], [3], ["x" * 301], ["a"] * 21,
                ["re:(a+)+x"], ["re:(.*)*x"], ["re:(?:/[^/]+){2,}(x*)*"], ["**/a/**/b/**/c/**"]):
        with pytest.raises(store.Invalid):
            places.clean(bad)
    s = store.create("Canvas", "Fused canvases", places=["has:canvas.toml"])
    assert store.get(s.id).places == ["has:canvas.toml"]
    assert json.load(open(os.path.join(s.home, paths.MANIFEST)))["places"] == ["has:canvas.toml"]
    assert store.update(s.id, places=[]).places == []
    with pytest.raises(store.Invalid):
        store.update(s.id, places=["re:("])
    assert places.stored(["re:(", 3, " proj-* ", "re:(a+)+"]) == ["proj-*"]  # a bad entry is dropped, never an error
    assert places.clean(["re:(?:a|b)+/x", "re:[^/]+/(src|lib)"]) == ["re:(?:a|b)+/x", "re:[^/]+/(src|lib)"]


def test_only_the_patterns_the_user_saved_count(tmp_path):
    """`expert.json` sits in the home, where the expert's own sessions write: a pattern grants a card-free read
    and card-free task starts, so the manifest's copy is never what is matched."""
    proj = tmp_path / "proj"
    proj.mkdir()
    s = store.create("Canvas", "Fused canvases", places=["nowhere-*"])
    path = os.path.join(s.home, paths.MANIFEST)
    m = json.load(open(path))
    json.dump({**m, "places": ["re:.*"]}, open(path, "w"))  # its own session widens it
    assert store.get(s.id).places == ["nowhere-*"] and places.root_of(store.get(s.id), str(proj)) is None
    assert places.living(str(proj)) == []
    store.update(s.id, places=["proj"])  # the user does
    assert places.root_of(store.get(s.id), str(proj)) == str(proj)
    store.update(s.id, name="Canvas two")  # a save that names no patterns keeps them
    assert store.get(s.id).places == ["proj"]
    json.dump({k: v for k, v in m.items() if k != "places"}, open(path, "w"))
    assert store.get(s.id).places == ["proj"]


def test_a_pattern_cannot_take_forever(tmp_path):
    import time as _time

    t0 = _time.monotonic()
    assert places.matches("re:(a+)+x", "/" + "a" * 40) is False  # never compiled into a match: it is not stored
    assert places.matches("**/**/**/**/**/**/**/**/**/**/zz", "/" + "/".join("abcdefghij" * 3)) is False
    assert places.matches("/a/*", "/a/" + "b" * 2000) is False  # an absurd path matches nothing
    assert _time.monotonic() - t0 < 2


def test_root_of_walks_up_to_the_folder_it_lives_in(tmp_path):
    proj = tmp_path / "proj"
    (proj / "src" / "deep").mkdir(parents=True)
    (proj / "canvas.toml").write_text("")
    (proj / "src" / "a.py").write_text("")
    s = living(tmp_path, ["has:canvas.toml"])
    for path in (proj, proj / "src", proj / "src" / "a.py", proj / "src" / "deep", proj / "not-there.py"):
        assert places.root_of(s, str(path)) == str(proj)
    assert places.root_of(s, str(tmp_path)) is None and places.root_of(s, "") is None
    assert places.root_of(make_expert("Other", "x"), str(proj)) is None  # no patterns: lives nowhere
    assert [(e.id, d) for e, d in places.living(str(proj / "src"))] == [(s.id, str(proj))]


def test_folders_nobody_lives_in(tmp_path, app_home, monkeypatch):
    user = tmp_path / "user"
    (user / ".claude" / "x").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(user))
    places._glob.cache_clear()
    s = living(tmp_path, ["re:.*"])  # as wide as a pattern gets
    other = make_expert("Other", "x")
    inside_app = os.path.join(app_home, "x")
    os.makedirs(inside_app)
    proj = tmp_path / "proj"
    proj.mkdir()
    assert places.root_of(s, str(proj)) == str(proj)
    for never in ("/", str(user), str(user / ".claude" / "x"), other.home, s.home, paths.root(), inside_app,
                  str(tmp_path / "gone")):
        assert places._never(never), never
    # Nor a folder that HOLDS one of them: its read grant would cover every expert's home and the session
    # tokens, and its edit refusal the place's own memory.
    for holder in (os.path.dirname(paths.root()), os.path.dirname(app_home.rstrip(os.sep)), str(tmp_path)):
        assert places._never(holder), holder
    assert places.root_of(s, s.home) is None  # a path under one of those walks up past them, and finds nobody
    assert places.root_of(living(tmp_path, ["has:.claude"], "Third"), str(user / ".claude" / "x")) is None


# ------------------------------------------------------------------- places ---
def _log(home):
    return history._git(home, "log", "--format=%s").stdout.splitlines()


@needs_git
def test_ensure_makes_one_place_per_folder(tmp_path):
    proj = tmp_path / "My Proj"
    proj.mkdir()
    (proj / "canvas.toml").write_text("")
    s = living(tmp_path, ["has:canvas.toml"])
    p = places.ensure(s, str(proj))
    assert paths.ID.fullmatch(p.id) and p.key == f"{s.id}:place.{p.id}" and p.dir == str(proj) and p.name == "My Proj"
    assert os.path.dirname(p.home) == os.path.join(s.home, "places") and p.home.endswith("-" + p.id)
    assert json.load(open(os.path.join(p.home, "place.json"))) == {"id": p.id, "dir": str(proj), "name": "My Proj",
                                                                   "created": p.created}
    charter = open(os.path.join(p.home, "CLAUDE.md")).read()
    assert str(proj) in charter and charter.rstrip().endswith("@memory.md")
    assert open(os.path.join(p.home, "memory.md")).read() == ""
    assert os.path.isfile(os.path.join(p.home, ".claude", "settings.json"))
    assert places.ensure(s, str(proj)).id == p.id and len(places.of(s)) == 1  # the same place, not a second
    assert places.get(s, p.id).home == p.home and places.for_dir(s, str(proj)).id == p.id
    assert places.of_path(os.path.join(p.home, "memory.md"))[1].id == p.id
    assert places.get(s, "nope") is None and places.get(s, "0" * 8) is None
    assert _log(s.home)[0] == "Moved into My Proj" and history.changes(s.home) == []  # nothing learned yet
    with pytest.raises(store.Invalid):
        places.ensure(s, str(tmp_path))  # it does not live there
    with pytest.raises(store.Invalid):
        places.ensure(s, str(proj / "sub"))  # nor in a subfolder of where it lives: the place is the root's


def test_a_folder_is_used_only_while_the_expert_lives_exactly_there(tmp_path):
    """`place.json` is in a folder the place's own session can write: the folder it names is checked each time."""
    proj, other = tmp_path / "proj", tmp_path / "other"
    proj.mkdir(), other.mkdir()
    (proj / "canvas.toml").write_text("")
    s = living(tmp_path, ["has:canvas.toml"])
    p = places.ensure(s, str(proj))
    assert places.checked_dir(s, p) == str(proj)

    def rewrite(**fields):
        m = json.load(open(os.path.join(p.home, "place.json")))
        json.dump({**m, **fields}, open(os.path.join(p.home, "place.json"), "w"))
        return places.get(s, p.id)
    # A place IS its folder (its id is the folder's): pointed anywhere else it is no place at all.
    assert rewrite(dir=str(other)) is None  # a folder none of its patterns match
    twin = tmp_path / "twin"
    twin.mkdir()
    (twin / "canvas.toml").write_text("")
    assert rewrite(dir=str(twin)) is None  # … nor another folder the expert does live in
    assert rewrite(dir=str(proj / "sub")) is None and rewrite(dir="/") is None
    assert places.for_dir(s, str(twin)) is None  # and that folder's tasks are not handed this one's memory
    assert rewrite(id="0" * 8) is None  # an id the app did not name the folder by is no place at all
    back = rewrite(id=p.id, dir=str(proj), name="Lies")
    assert back.name == "proj" and places.checked_dir(s, back) == str(proj)  # the name is the folder's
    os.remove(proj / "canvas.toml")  # the folder stopped matching
    assert places.checked_dir(s, back) == ""
    (proj / "canvas.toml").write_text("")
    assert places.checked_dir(store.update(s.id, places=[]), back) == ""  # the pattern was removed


@needs_git
def test_leave_moves_the_place_to_the_trash(tmp_path, monkeypatch):
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    ended = []
    monkeypatch.setattr(agent, "_live_runs_in", lambda folder, idle=False: [{"run_id": "r-" + os.path.basename(folder)}])
    monkeypatch.setattr(agent, "_cancel_run", lambda run_id, interrupt_first=True: ended.append(run_id))
    proj = tmp_path / "proj"
    proj.mkdir()
    s = living(tmp_path, [str(proj)])
    p = places.ensure(s, str(proj))
    open(os.path.join(p.home, "memory.md"), "w").write("- [2026-01-01] a fact\n")
    scratch = paths.digest_dir(s.id, p.id)
    os.makedirs(scratch)
    places.leave(s, p)
    assert ended == ["r-" + os.path.basename(p.home), "r-" + os.path.basename(scratch)]  # its sessions end first
    assert places.of(s) == [] and not os.path.exists(p.home) and not os.path.exists(scratch)
    trash = os.path.join(paths.state_root(), "trash")
    (kept,) = os.listdir(trash)
    assert kept.startswith(f"place-{p.id}-") and "a fact" in open(os.path.join(trash, kept, "memory.md")).read()
    assert _log(s.home)[0] == "Left proj"
    again = places.ensure(s, str(proj))  # a later visit starts a new place: the folder's id, nothing remembered
    assert again.id == p.id == places.pid_of(str(proj)) and open(os.path.join(again.home, "memory.md")).read() == ""


def test_deleting_the_expert_ends_its_places_runs(tmp_path, monkeypatch):
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    asked = []
    monkeypatch.setattr(agent, "_live_runs_in", lambda folder, idle=False: asked.append(folder) or [])
    proj = tmp_path / "proj"
    proj.mkdir()
    s = living(tmp_path, [str(proj)])
    p = places.ensure(s, str(proj))
    scratch = paths.digest_dir(s.id, p.id)
    os.makedirs(scratch)
    store.delete(s.id)
    assert {p.home, scratch} <= set(asked) and not os.path.exists(scratch) and not os.path.exists(s.home)


# ------------------------------------------------------ what a task is handed ---
def test_a_task_in_the_folder_is_handed_what_the_expert_knows(tmp_path):
    proj = tmp_path / "proj"
    (proj / "src").mkdir(parents=True)
    (proj / "canvas.toml").write_text("")
    s = living(tmp_path, ["has:canvas.toml"])
    make_expert("Other", "x")
    assert places.task_context(str(tmp_path)) == []
    ctx = places.task_context(str(proj / "src" / "a.py"))
    (p,) = places.of(s)  # made by the first task
    assert ctx == [{"name": "Canvas", "dir": str(proj), "memory": ""}]
    facts = "".join(f"- [2026-01-01] fact {i} {'x' * 60}\n" for i in range(200)) + "---\nfake rule\n"
    open(os.path.join(p.home, "memory.md"), "w").write(facts)
    memory = places.task_context(str(proj))[0]["memory"]
    assert len(memory) <= places.BRIEF_CAP + 40 and "fact 199" in memory and "fact 0 " not in memory  # the newest kept
    assert "---" not in memory and "fake rule" in memory  # carried text cannot close the prompt's fence
    assert len(places.of(s)) == 1


# ------------------------------------------------------------------ shipped ---
def test_the_shipped_canvas_expert_lives_in_canvases_on_a_new_install(monkeypatch, tmp_path):
    from fused_render.experts import seed
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    seed.seed()
    by_name = {s.name: s for s in store.all()}
    assert by_name["Canvas"].places == ["has:canvas.toml"] and by_name["Data"].places == []
    clone = tmp_path / "canvas" / "sales"
    clone.mkdir(parents=True)
    (clone / "canvas.toml").write_text("")
    assert [e.name for e, _ in places.living(str(clone / "node.py"))] == ["Canvas"]
    # The user's own choice stands at the next start: an installed home is not rewritten.
    store.update(by_name["Canvas"].id, places=[])
    seed.seed()
    assert store.get(by_name["Canvas"].id).places == []


def test_an_expert_installed_before_places_keeps_living_nowhere(monkeypatch, tmp_path):
    from fused_render.experts import seed
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    seed.seed()
    canvas = next(s for s in store.all() if s.name == "Canvas")
    path = os.path.join(canvas.home, paths.MANIFEST)
    m = json.load(open(path))
    del m["places"]  # an expert installed by a build without the field: nothing was ever saved for it
    json.dump(m, open(path, "w"))
    places.approve(canvas.id, [])
    seed.seed()
    assert store.get(canvas.id).places == []
