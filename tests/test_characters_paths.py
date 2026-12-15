"""Where characters live on disk (`characters/paths.py`): the root, and the string tests the Tasks listing, the
project queue and the agent ask per folder."""
from _characters_conftest import *  # noqa: F401,F403
import json
import os

import pytest

from fused_render.characters import paths, store


def test_the_root_is_in_the_workspace_and_is_not_created(tmp_path):
    assert paths.root() == str(tmp_path / "ws" / "characters")
    assert paths.state_root() == os.path.join(paths.root(), ".state")
    assert paths.digest_dir("r1") == os.path.join(paths.root(), ".state", "digest", "r1")
    assert paths.distill_dir("c1") == os.path.join(paths.root(), ".state", "distill", "c1")
    assert paths.plugin_dir("c1") == os.path.join(paths.root(), ".state", "plugin", "c1")
    assert not os.path.exists(paths.root())  # asking makes nothing


def test_is_inside_root_is_a_string_test():
    root = paths.root()
    inside = [root, root + os.sep, os.path.join(root, "canvas-bot"), os.path.join(root, ".state", "digest", "r1"),
              os.path.join(root, "canvas-bot", "residents", "alpha-1", "memory.md"),
              os.path.join(root, "x", "..", "canvas-bot")]
    outside = ["", root + "-other", os.path.dirname(root), os.path.join(root, ".."),
               os.path.join(os.path.dirname(root), "experts", "canvas")]
    assert [p for p in inside if not paths.is_inside_root(p)] == []
    assert [p for p in outside if paths.is_inside_root(p)] == []
    assert not os.path.exists(root)  # no disk access made it
    assert paths.inside_a_home(os.path.join(root, "canvas-bot")) and not paths.inside_a_home(root + "-other")


def test_sessions_are_hidden_from_tasks_only_once_the_root_exists(tmp_path):
    cwd = os.path.join(paths.root(), "canvas-bot", "residents", "alpha-1")
    assert not paths.hidden_from_tasks(cwd)  # a machine without characters hides nothing
    os.makedirs(cwd)
    assert paths.hidden_from_tasks(cwd)
    assert paths.hidden_from_tasks(paths.digest_dir("r1"))  # a learning run's folder too
    assert not paths.hidden_from_tasks(str(tmp_path / "ws" / "app"))
    assert not paths.hidden_from_tasks("") and not paths.hidden_from_tasks(None)


def test_hidden_from_tasks_never_raises(monkeypatch):
    monkeypatch.setattr(paths, "root", lambda: 1 / 0)
    assert paths.hidden_from_tasks("/anywhere") is False  # "cannot tell" must not hide a task


def test_scratch_of_names_a_learning_run_s_folder():
    assert paths.scratch_of(paths.digest_dir("r1")) == ("digest", "r1")
    assert paths.scratch_of(os.path.join(paths.digest_dir("r1"), "conversations", "01.md")) == ("digest", "r1")
    assert paths.scratch_of(paths.distill_dir("c1")) == ("distill", "c1")
    for not_one in ("", paths.state_root(), os.path.join(paths.state_root(), "digest"), paths.plugin_dir("c1"),
                    os.path.join(paths.state_root(), "trash", "r1-1"), os.path.join(paths.root(), "canvas-bot"),
                    os.path.join(paths.root(), "digest", "r1"), paths.state_root() + "-x" + os.sep + "digest/r1"):
        assert paths.scratch_of(not_one) is None, not_one


def test_scan_reads_manifests_and_skips_dot_folders():
    root = paths.root()
    for folder, body in (("canvas-bot", {"id": "c1c1c1c1"}), ("other", {"id": "0a1b2c3d"}), (".state", {"id": "c3c3c3c3"}),
                         ("no-id", {"name": "x"}), ("not-an-object", [1]), ("empty-id", {"id": ""})):
        os.makedirs(os.path.join(root, folder))
        with open(os.path.join(root, folder, paths.MANIFEST), "w") as fh:
            json.dump(body, fh)
    os.makedirs(os.path.join(root, "bare"))
    with open(os.path.join(root, "bad-json"), "w") as fh:
        fh.write("{")
    assert paths.scan() == {"c1c1c1c1": os.path.join(root, "canvas-bot"), "0a1b2c3d": os.path.join(root, "other")}
    home = os.path.join(root, "canvas-bot")
    assert paths.scan_residents(home) == {}  # no residents folder yet
    for folder, body in (("alpha-r1", {"id": "a1a1a1a1"}), (".hidden", {"id": "b2b2b2b2"}), ("beta-r3", {})):
        os.makedirs(os.path.join(home, paths.RESIDENTS, folder))
        with open(os.path.join(home, paths.RESIDENTS, folder, paths.RESIDENT_MANIFEST), "w") as fh:
            json.dump(body, fh)
    assert paths.scan_residents(home) == {"a1a1a1a1": os.path.join(home, paths.RESIDENTS, "alpha-r1")}


@pytest.mark.parametrize("forged", ["r1", "1a2b3c4", "1a2b3c4d5", "1A2B3C4D", "1a2b3c4g", "../../etc", "1a2b3c4d/..",
                                    " 1a2b3c4d", "1a2b3c4d\n", 12345678, ["1a2b3c4d"], None])
def test_only_an_id_the_app_mints_is_an_id(forged):
    """A manifest sits in a folder its own session can write, and its id is joined into paths the app removes
    (`digest_dir`): eight lowercase hex digits, or the folder is nobody's."""
    c = make_character()
    assert paths.scan() == {c.id: c.home}  # the app's own ids have that shape
    for base, manifest, scan in ((paths.root(), paths.MANIFEST, paths.scan),
                                 (os.path.join(c.home, paths.RESIDENTS), paths.RESIDENT_MANIFEST,
                                  lambda: paths.scan_residents(c.home))):
        folder = os.path.join(base, "forged")
        os.makedirs(folder)
        with open(os.path.join(folder, manifest), "w") as fh:
            json.dump({"id": forged, "character": c.id,
                       "place": {"kind": "canvas", "id": "prod/x", "env": "prod", "name": "x", "dir": "/nowhere"}}, fh)
        paths._reset()
        assert folder not in scan().values(), (forged, manifest)
    assert paths.resident_of_path(os.path.join(c.home, paths.RESIDENTS, "forged")) is None
    assert store.residents(c) == [] and store.all() == [c]


def test_scan_without_a_root_is_empty():
    assert paths.scan() == {} and paths.scan_residents(os.path.join(paths.root(), "nope")) == {}


def test_resident_of_path_finds_the_resident_a_folder_belongs_to(tmp_path):
    c = make_character()
    r, clone = resident_in(c)
    assert paths.resident_of_path(r.home) == r.id
    assert paths.resident_of_path(os.path.join(r.home, "inbox", "note.md")) == r.id
    assert paths.resident_of_path(os.path.join(r.home, "sub", "..", "memory.md")) == r.id
    for not_one in ("", c.home, os.path.join(c.home, "residents"), os.path.join(c.home, "skills", "x"),
                    paths.digest_dir(r.id), os.path.join(c.home, "residents", "no-such-folder"), clone,
                    str(tmp_path)):
        assert paths.resident_of_path(not_one) is None, not_one


def test_resident_of_path_is_not_stuck_on_a_miss_and_forgets_on_reset():
    c = make_character()
    folder = os.path.join(c.home, paths.RESIDENTS, "later-r9")
    assert paths.resident_of_path(folder) is None  # asked before it exists: the miss is not kept
    os.makedirs(folder)
    with open(os.path.join(folder, paths.RESIDENT_MANIFEST), "w") as fh:
        json.dump({"id": "9f9f9f9f", "character": c.id, "place": {"kind": "canvas", "id": "prod/later", "env": "prod", "name": "later",
                                                                 "dir": "/nowhere"}}, fh)
    assert paths.resident_of_path(folder) == "9f9f9f9f"
    os.remove(os.path.join(folder, paths.RESIDENT_MANIFEST))
    assert paths.resident_of_path(folder) == "9f9f9f9f"  # cached per folder: no read per transcript
    paths._reset()
    assert paths.resident_of_path(folder) is None


def test_a_removed_resident_is_forgotten_by_the_store_s_own_reset():
    c = make_character()
    r, _ = resident_in(c)
    assert paths.resident_of_path(r.home) == r.id
    store.delete_resident(c, r)
    assert paths.resident_of_path(r.home) is None
