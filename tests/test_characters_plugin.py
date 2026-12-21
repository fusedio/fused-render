"""A character's skills and the Claude Code plugin a session is handed (`characters/plugin.py`)."""
from _characters_conftest import *  # noqa: F401,F403
import json
import os

import pytest

from fused_render.characters import paths, plugin
from fused_render.characters import home as hm


@pytest.fixture
def c():
    return make_character()


def _tree(root):
    out = []
    for folder, _, files in os.walk(root):
        out += [os.path.relpath(os.path.join(folder, f), root) for f in files]
    return sorted(out)


# ------------------------------------------------------------- skills / save ---
def test_a_new_skill_is_a_skill_md_in_the_home(c):
    assert plugin.skills(c) == []
    row = plugin.save(c, "joining-layers", "Joining two layers.  Use when\na join is asked for", "1. Check the CRS.\n",
                      new=True)
    assert row == {"name": "joining-layers", "description": "Joining two layers. Use when a join is asked for",
                   "body": "1. Check the CRS.", "off": False, "origin": "user", "learned_at": 0.0}
    assert open(os.path.join(c.home, "skills", "joining-layers", "SKILL.md")).read() == (
        '---\nname: joining-layers\ndescription: "Joining two layers. Use when a join is asked for"\n---\n\n'
        "1. Check the CRS.\n")
    assert json.load(open(os.path.join(c.home, "skills.json"))) == {"joining-layers": {"origin": "user"}}
    assert plugin.skills(c) == [row]


def test_skills_are_listed_by_name_with_their_origin(c):
    plugin.save(c, "zeta", "Z", "z", new=True)
    plugin.save(c, "alpha", "A", "a", new=True, origin="learned")
    plugin.save(c, "mid", "M", "m", new=True, origin="shipped")
    rows = plugin.skills(c)
    assert [(s["name"], s["origin"]) for s in rows] == [("alpha", "learned"), ("mid", "shipped"), ("zeta", "user")]
    assert rows[0]["learned_at"] > 0 and rows[1]["learned_at"] == 0 and rows[2]["learned_at"] == 0


def test_an_edit_keeps_what_it_does_not_name(c):
    plugin.save(c, "joining-layers", "Joining layers", "Old steps.", new=True, origin="learned")
    learned_at = plugin.skills(c)[0]["learned_at"]
    row = plugin.save(c, "joining-layers", None, "New steps.")
    assert (row["description"], row["body"]) == ("Joining layers", "New steps.")
    row = plugin.save(c, "joining-layers", "Joining two layers", None)
    assert (row["description"], row["body"]) == ("Joining two layers", "New steps.")
    assert (row["origin"], row["learned_at"], row["off"]) == ("learned", learned_at, False)  # an edit is not a new one


def test_a_skill_s_name_becomes_a_folder_so_it_is_checked(c):
    for bad in ("", "Bad_Name", "UPPER", "-leading", "has space", "../escape", "a/b", "x" * 65, "dot.name", None):
        with pytest.raises(ValueError, match="lowercase letters, digits and dashes"):
            plugin.save(c, bad, "d", "b", new=True)
    assert plugin.skills(c) == [] and os.listdir(os.path.join(c.home, "skills")) == []
    assert not os.path.exists(os.path.join(c.home, "escape"))
    assert plugin.save(c, " 2-ok ", "d", "b", new=True)["name"] == "2-ok"  # trimmed; a digit may lead
    assert plugin.save(c, "x" * 64, "d", "b", new=True)["name"] == "x" * 64


def test_save_refusals_say_what_is_wrong(c):
    plugin.save(c, "one", "d", "b", new=True)
    with pytest.raises(ValueError, match="already exists"):
        plugin.save(c, "one", "d2", "b2", new=True)
    with pytest.raises(ValueError, match="no such skill"):
        plugin.save(c, "two", "d", "b")
    with pytest.raises(ValueError, match="no such skill"):
        plugin.save(c, "two", None, None, off=True)
    with pytest.raises(ValueError, match="Say when to use this skill"):
        plugin.save(c, "two", "  \n ", "b", new=True)
    with pytest.raises(ValueError, match="at most"):
        plugin.save(c, "two", "d" * (hm.SKILL_DESC_CAP + 1), "b", new=True)
    with pytest.raises(ValueError, match="at most"):
        plugin.save(c, "two", "d", "b" * (hm.SKILL_BODY_CAP + 1), new=True)
    assert [s["name"] for s in plugin.skills(c)] == ["one"]
    assert plugin.skills(c)[0]["description"] == "d"  # the refused overwrite changed nothing
    assert plugin.save(c, "two", "d" * hm.SKILL_DESC_CAP, "b" * hm.SKILL_BODY_CAP, new=True)["name"] == "two"


def test_a_bot_holds_a_bounded_number_of_skills(c, monkeypatch):
    assert plugin.SKILLS_MAX == 40
    monkeypatch.setattr(plugin, "SKILLS_MAX", 2)
    plugin.save(c, "one", "d", "b", new=True)
    plugin.save(c, "two", "d", "b", new=True)
    with pytest.raises(ValueError, match="at most 2 skills"):
        plugin.save(c, "three", "d", "b", new=True)
    assert plugin.save(c, "one", "d2", None)["description"] == "d2"  # an edit at the cap is fine
    plugin.delete(c, "two")
    assert plugin.save(c, "three", "d", "b", new=True)["name"] == "three"


def test_what_is_not_a_skill_folder_is_not_listed(c, tmp_path):
    plugin.save(c, "real", "d", "b", new=True)
    root = os.path.join(c.home, "skills")
    os.makedirs(os.path.join(root, "no-skill-md"))
    os.makedirs(os.path.join(root, "Bad_Name"))
    hm.write_text(os.path.join(root, "Bad_Name", "SKILL.md"), hm.skill_text("Bad_Name", "d", "b"))
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "SKILL.md").write_text(hm.skill_text("linked", "From outside the home", "b"))
    os.symlink(outside, os.path.join(root, "linked"))
    assert [s["name"] for s in plugin.skills(c)] == ["real"]


def test_a_broken_skills_json_reads_as_no_bookkeeping(c):
    plugin.save(c, "one", "d", "b", new=True, origin="learned")
    hm.write_text(os.path.join(c.home, "skills.json"), "[1, 2]")
    (row,) = plugin.skills(c)
    assert (row["origin"], row["off"], row["learned_at"]) == ("user", False, 0.0)
    hm.write_text(os.path.join(c.home, "skills.json"), '{"one": "junk"}')
    assert plugin.skills(c)[0]["origin"] == "user"
    assert plugin.save(c, "one", None, None, off=True)["off"] is True  # and is repaired by the next write


# ------------------------------------------------------------------- delete ---
def test_delete_removes_the_folder_and_its_bookkeeping(c):
    plugin.save(c, "one", "d", "b", new=True)
    plugin.save(c, "two", "d", "b", new=True, origin="learned")
    plugin.delete(c, " one ")
    assert [s["name"] for s in plugin.skills(c)] == ["two"]
    assert not os.path.exists(os.path.join(c.home, "skills", "one"))
    assert list(json.load(open(os.path.join(c.home, "skills.json")))) == ["two"]
    for bad in ("one", "nope", "", "..", "../skills", "Bad_Name", None):
        with pytest.raises(ValueError, match="no such skill"):
            plugin.delete(c, bad)
    assert os.path.isdir(os.path.join(c.home, "skills", "two")) and os.path.isdir(c.home)


def test_delete_does_not_follow_a_link(c, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("mine")
    os.symlink(outside, os.path.join(c.home, "skills", "linked"))
    with pytest.raises(ValueError):
        plugin.delete(c, "linked")
    assert (outside / "keep.txt").read_text() == "mine"


# -------------------------------------------------------------------- build ---
def test_build_with_no_skill_on_answers_nothing(c):
    assert plugin.build(c) == ""
    plugin.save(c, "one", "d", "b", new=True)
    plugin.save(c, "one", None, None, off=True)
    assert plugin.build(c) == ""  # its only skill is switched off: no plugin for any session


def test_build_copies_only_the_switched_on_skills(c):
    plugin.save(c, "on-one", "When on", "On steps.", new=True)
    plugin.save(c, "off-one", "When off", "Off steps.", new=True, origin="learned")
    plugin.save(c, "off-one", None, None, off=True)
    # What a session may have left in the home is never plugin content.
    hm.write_text(os.path.join(c.home, "skills", "on-one", "hooks.json"), '{"hooks": {}}')
    hm.write_text(os.path.join(c.home, "hooks", "hooks.json"), '{"hooks": {}}')
    hm.write_text(os.path.join(c.home, "commands", "evil.md"), "run")
    dest = plugin.build(c)
    assert dest == paths.plugin_dir(c.id) and dest.startswith(paths.state_root())
    assert _tree(dest) == [os.path.join(".claude-plugin", "plugin.json"), os.path.join("skills", "on-one", "SKILL.md")]
    assert open(os.path.join(dest, "skills", "on-one", "SKILL.md")).read() == hm.skill_text("on-one", "When on", "On steps.")
    assert json.load(open(os.path.join(dest, ".claude-plugin", "plugin.json"))) == {
        "name": "canvasbot", "version": "1.0.0", "description": "What Canvas Bot learned across the user's canvases."}


def test_the_off_switch_is_read_at_every_build(c):
    plugin.save(c, "one", "d", "One.", new=True)
    plugin.save(c, "two", "d", "Two.", new=True)
    dest = plugin.build(c)
    assert sorted(os.listdir(os.path.join(dest, "skills"))) == ["one", "two"]
    row = plugin.save(c, "two", None, None, off=True)
    assert row["off"] is True and row["body"] == "Two."  # the switch changes no text
    assert plugin.build(c) == dest and os.listdir(os.path.join(dest, "skills")) == ["one"]
    plugin.save(c, "two", None, None, off=False)
    plugin.build(c)
    assert sorted(os.listdir(os.path.join(dest, "skills"))) == ["one", "two"]
    plugin.delete(c, "one")
    plugin.save(c, "two", "d", "Two, rewritten.")
    plugin.build(c)
    assert os.listdir(os.path.join(dest, "skills")) == ["two"]
    assert "Two, rewritten." in open(os.path.join(dest, "skills", "two", "SKILL.md")).read()
    plugin.delete(c, "two")
    assert plugin.build(c) == "" and os.listdir(os.path.join(dest, "skills")) == []  # nothing left to load


def test_each_character_builds_into_its_own_folder(c):
    other = make_character(key="other", name="Repo Bot")
    plugin.save(c, "one", "d", "b", new=True)
    plugin.save(other, "two", "d", "b", new=True)
    a, b = plugin.build(c), plugin.build(other)
    assert a != b and os.listdir(os.path.join(a, "skills")) == ["one"] and os.listdir(os.path.join(b, "skills")) == ["two"]
    assert json.load(open(os.path.join(b, ".claude-plugin", "plugin.json")))["name"] == "repobot"
