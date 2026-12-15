"""An expert's home: its layout, names and slugs, settings, delete to trash, and the shipped Canvas seed."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
import subprocess

import pytest

from fused_render.experts import paths, seed, store


@needs_git
def test_create_lays_out_an_ordinary_claude_code_project():
    s = make_expert("Canvas", "Fused canvases")
    h = s.home
    assert h == os.path.join(paths.root(), "canvas") and paths.home(s.id) == h
    charter = open(os.path.join(h, "CLAUDE.md")).read()
    assert "You are the Canvas expert. Your subject: Fused canvases." in charter and "@memory.md" in charter
    assert open(os.path.join(h, "memory.md")).read() == ""
    assert open(os.path.join(h, ".gitignore")).read() == ".expert/\n"  # inbox/ is tracked
    assert json.load(open(os.path.join(h, ".claude", "settings.json"))) == {"autoMemoryEnabled": False}
    assert os.path.isdir(os.path.join(h, "inbox")) and os.path.isdir(os.path.join(h, ".claude", "skills"))
    assert json.load(open(os.path.join(h, "expert.json"))) == {
        "id": s.id, "name": "Canvas", "about": "Fused canvases", "folder": "", "face": None, "backend": "claude",
        "model": "sonnet", "effort": "medium", "app": "", "places": []}
    log = subprocess.run(["git", "-C", h, "log", "--format=%s"], capture_output=True, text=True).stdout
    assert log.split() == ["Created"]


def test_names_slugs_and_fields(tmp_path):
    a = make_expert("My Canvas!")
    assert os.path.basename(a.home) == "my-canvas"
    b = make_expert("My-Canvas", "x")
    assert os.path.basename(b.home) == "my-canvas-2"
    with pytest.raises(store.Taken):
        make_expert("my canvas!")
    with pytest.raises(store.Invalid):
        make_expert("  ")
    with pytest.raises(store.Invalid):
        make_expert("Other", "")
    with pytest.raises(store.Invalid):
        make_expert("Other", "x", str(tmp_path / "missing"))
    assert store.find("MY CANVAS!").id == a.id and store.find(b.id).id == b.id
    assert [s.name for s in store.all()] == ["My Canvas!", "My-Canvas"]


def test_for_folder(tmp_path):
    (tmp_path / "proj" / "sub").mkdir(parents=True)
    make_expert("Canvas", "x", str(tmp_path / "proj"))
    make_expert("Other", "y")
    assert store.for_folder(str(tmp_path / "proj" / "sub")) == ["Canvas"]
    assert store.for_folder(str(tmp_path / "proj")) == ["Canvas"]
    assert store.for_folder(str(tmp_path / "projx")) == []


def test_update_rewrites_the_charter_and_keeps_its_subject():
    s = store.create("Canvas", "canvases", subject="Some subject text.")
    store.update(s.id, name="Canvasser", about="all canvases", face={"shape": "circle"})
    charter = open(os.path.join(s.home, "CLAUDE.md")).read()
    assert "You are the Canvasser expert. Your subject: all canvases." in charter
    assert charter.endswith("## Subject\nSome subject text.\n")
    assert store.get(s.id).face == {"shape": "circle"}
    with pytest.raises(store.Invalid):
        store.update(s.id, folder="/no/such/folder")
    with pytest.raises(KeyError):
        store.update("nope", name="x")


def test_delete_ends_its_sessions_and_moves_the_home_to_trash(monkeypatch):
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    s = make_expert()
    ended = []
    monkeypatch.setattr(agent, "_live_runs_in", lambda folder, idle=False: iter(
        [{"run_id": "r1", "turn_open": True}, {"run_id": "r2", "turn_open": False}] if folder == s.home else []))
    monkeypatch.setattr(agent, "_cancel_run", lambda run_id, interrupt_first=True: ended.append(run_id))
    store.delete(s.id)
    assert ended == ["r1", "r2"] and not os.path.exists(s.home) and store.get(s.id) is None
    trash = os.listdir(os.path.join(paths.state_root(), "trash"))
    assert len(trash) == 1 and trash[0].startswith(s.id + "-")


def test_seed_installs_each_shipped_expert_once_when_canvases_is_on_too(monkeypatch, tmp_path):
    from fused_render.claude_agent import agent_module
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    seed.seed()
    assert store.all() == []  # Experts on, Canvases off
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    seed.seed()
    canvas, data = store.all()
    assert (canvas.name, canvas.face["shape"], canvas.folder) == ("Canvas", "hexagon", str(tmp_path / "canvas"))
    assert (data.name, data.folder) == ("Data", "")
    assert sorted(os.listdir(os.path.join(data.home, ".claude", "skills")))[0] == "dataset-layouts"
    skills = os.listdir(os.path.join(canvas.home, ".claude", "skills"))
    assert "running-udfs" in skills and len(skills) == 6
    text = open(os.path.join(canvas.home, ".claude", "skills", "running-udfs", "SKILL.md")).read()
    assert text.startswith('---\nname: running-udfs\ndescription: "Running UDFs on Fused. Use when the work involves:')
    assert "## Subject\nYou know how Fused canvases" in open(os.path.join(canvas.home, "CLAUDE.md")).read()
    seed.seed()
    assert len(store.all()) == 2  # once only
    monkeypatch.setattr(agent_module(), "_live_runs_in", lambda folder, idle=False: iter([]))
    store.delete(canvas.id)
    seed.seed()
    assert [s.name for s in store.all()] == ["Data"]  # a deleted one stays deleted


def test_seed_leaves_a_name_the_user_took(monkeypatch, tmp_path):
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    mine = make_expert("Canvas", "my own canvases")
    seed.seed()
    assert sorted(s.about for s in store.all() if s.name == "Canvas") == [mine.about]
    assert {s.name for s in store.all()} == {"Canvas", "Data"}
    seed.seed()  # marked done: no retry
    assert len(store.all()) == 2


def _shipped_copy(tmp_path, monkeypatch):
    """A copy of the shipped experts this test may rewrite, as the next build would ship them."""
    import shutil

    from fused_render.claude_agent import agent_module
    from fused_render.shell import prefs

    copy = tmp_path / "shipped"
    shutil.copytree(seed.SHIPPED, copy)
    monkeypatch.setattr(seed, "SHIPPED", str(copy))
    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    monkeypatch.setattr(agent_module(), "_live_runs_in", lambda folder, idle=False: iter([]))
    return copy


def _next_build(copy):
    """The next build's Data expert: a new about, subject, peeking skill, and one skill more."""
    man = json.loads((copy / "data" / "expert.json").read_text())
    (copy / "data" / "expert.json").write_text(json.dumps({**man, "about": "Newer about"}))
    (copy / "data" / "subject.md").write_text("A newer subject.\n")
    (copy / "data" / "skills" / "peeking-into-files.md").write_text("# Peeking\ntrigger: peek\nNewer body.\n")
    (copy / "data" / "skills" / "brand-new.md").write_text("# Brand new\ntrigger: new\nNew skill.\n")


def _data_text(data, skill):
    return open(os.path.join(data.home, ".claude", "skills", skill, "SKILL.md")).read()


@needs_git
@pytest.mark.parametrize("legacy", [False, True])
def test_a_newer_build_updates_only_what_the_user_left_untouched(tmp_path, monkeypatch, legacy):
    """`legacy`: installed before the record existed — the home's first commit stands in for it."""
    copy = _shipped_copy(tmp_path, monkeypatch)
    seed.seed()
    data = next(s for s in store.all() if s.name == "Data")
    if legacy:
        os.remove(os.path.join(paths.state_root(), "shipped.json"))
        # The app's rename commit rewrote words in the subject: still untouched, not an edit.
        charter = os.path.join(data.home, "CLAUDE.md")
        open(charter, "w").write(open(charter).read().replace("## Subject\n", "## Subject\nRenamed. "))
        from fused_render.experts import history

        history.commit(data.home, "Specialists are now experts")
    # The user (or a learning run) rewrites one skill; the others stay as shipped.
    edited = os.path.join(data.home, ".claude", "skills", "finding-datasets", "SKILL.md")
    open(edited, "w").write("mine\n")
    (copy / "data" / "skills" / "finding-datasets.md").write_text("# Finding\ntrigger: find\nShipped again.\n")
    _next_build(copy)
    seed.seed()
    data = store.get(data.id)
    assert data.about == "Newer about"
    charter = open(os.path.join(data.home, "CLAUDE.md")).read()
    assert "Your subject: Newer about." in charter and charter.endswith("## Subject\nA newer subject.\n")
    assert "Newer body." in _data_text(data, "peeking-into-files")
    assert "New skill." in _data_text(data, "brand-new")
    assert open(edited).read() == "mine\n"  # theirs stands
    log = subprocess.run(["git", "-C", data.home, "log", "--format=%s"], capture_output=True, text=True).stdout
    assert log.split("\n")[0] == "Shipped update"
    # Still theirs on the build after that, and nothing else to do.
    (copy / "data" / "skills" / "finding-datasets.md").write_text("# Finding\ntrigger: find\nThird.\n")
    seed.seed()
    assert open(edited).read() == "mine\n"


@needs_git
def test_updates_never_touch_the_users_own_expert_of_a_shipped_name(tmp_path, monkeypatch):
    copy = _shipped_copy(tmp_path, monkeypatch)
    mine = make_expert("Data", "my own data")
    seed.seed()
    _next_build(copy)
    seed.seed()
    assert store.get(mine.id).about == "my own data"
    assert not os.path.exists(os.path.join(mine.home, ".claude", "skills", "brand-new"))


@needs_git
def test_a_deleted_shipped_expert_stays_deleted_through_updates(tmp_path, monkeypatch):
    copy = _shipped_copy(tmp_path, monkeypatch)
    seed.seed()
    data = next(s for s in store.all() if s.name == "Data")
    store.delete(data.id)
    _next_build(copy)
    seed.seed()
    assert [s.name for s in store.all()] == ["Canvas"]


def test_the_agent_is_claude_unless_set_and_only_the_ones_the_seams_serve():
    """`backend` (docs/experts.md §3): the manifest carries it, a manifest from before the field reads as
    Claude, and only Claude, Copilot and Cursor are accepted (agent.py folds the launch spec into those argvs)."""
    s = make_expert()
    assert s.backend == "claude" and store.get(s.id).backend == "claude"
    store.update(s.id, backend="copilot")
    assert store.get(s.id).backend == "copilot"
    assert json.load(open(os.path.join(s.home, "expert.json")))["backend"] == "copilot"
    # A new agent has its own catalog: the pair restarts on its defaults (Copilot's "auto") unless the same
    # update names a model.
    assert (store.get(s.id).model, store.get(s.id).effort) == ("auto", "medium")
    with pytest.raises(store.Invalid):
        store.update(s.id, backend="gemini")
    c = store.create("Other", "x", backend="copilot")
    assert c.backend == "copilot"
    assert store.create("Third", "x", backend="cursor").backend == "cursor"
    m = json.load(open(os.path.join(s.home, "expert.json")))
    del m["backend"]
    json.dump(m, open(os.path.join(s.home, "expert.json"), "w"))
    paths._reset()
    assert store.get(s.id).backend == "claude"


def test_the_model_and_effort_are_fixed_per_expert():
    """`model` / `effort` (docs/experts.md §3): a new expert is Sonnet on medium; the manifest carries the pair;
    a manifest from before the fields reads as the defaults; only the agent's own catalog is accepted."""
    s = make_expert()
    assert (s.model, s.effort) == ("sonnet", "medium") == (store.DEFAULT_MODEL, store.DEFAULT_EFFORT)
    store.update(s.id, model="opus", effort="high")
    m = json.load(open(os.path.join(s.home, "expert.json")))
    assert (m["model"], m["effort"]) == ("opus", "high") == (store.get(s.id).model, store.get(s.id).effort)
    with pytest.raises(store.Invalid):
        store.update(s.id, model="gpt-5.4")  # Copilot's, not Claude's
    with pytest.raises(store.Invalid):
        store.update(s.id, model="")
    with pytest.raises(store.Invalid):
        store.update(s.id, effort="wild")
    store.update(s.id, effort="")  # the agent's own default
    assert store.get(s.id).effort == ""
    store.update(s.id, model="claude-opus-9[1m]")  # an id the catalog has not caught up with passes
    assert store.get(s.id).model == "claude-opus-9[1m]"
    # Agent and model together: the model is checked against the new agent.
    store.update(s.id, backend="copilot", model="gpt-5.4", effort="low")
    assert (store.get(s.id).backend, store.get(s.id).model, store.get(s.id).effort) == ("copilot", "gpt-5.4", "low")
    c = store.create("Other", "x", backend="copilot")
    assert (c.model, c.effort) == ("auto", "medium")  # a new expert: its agent's default model
    assert store.default_model("copilot") == "auto" and store.default_model("claude") == "sonnet"
    # Cursor takes no effort level: a Cursor expert's effort is "" (the agent's own), and medium is refused there.
    cu = store.create("Cur", "x", backend="cursor")
    assert (cu.model, cu.effort) == ("auto", "") and store.default_effort("cursor") == ""
    with pytest.raises(store.Invalid):
        store.update(cu.id, effort="medium")
    del m["model"], m["effort"]
    json.dump(m, open(os.path.join(s.home, "expert.json"), "w"))
    paths._reset()
    assert (store.get(s.id).model, store.get(s.id).effort) == ("sonnet", "medium")
    # …and a Copilot expert from before the fields reads as Copilot's default model, not Claude's.
    json.dump({**m, "backend": "copilot"}, open(os.path.join(s.home, "expert.json"), "w"))
    paths._reset()
    assert (store.get(s.id).backend, store.get(s.id).model) == ("copilot", "auto")


def test_settle_backend_resets_the_pair_even_when_the_write_fails(monkeypatch):
    """`store.settle_backend`'s fallback answers what `update` would have: the new agent AND its default pair,
    never the old agent's model on the new agent."""
    from fused_render.agent_backends import registry
    s = make_expert()
    store.update(s.id, backend="copilot", model="gpt-5.4", effort="high")
    s = store.get(s.id)
    monkeypatch.setattr(registry, "is_enabled", lambda b: b == "claude")
    monkeypatch.setattr(store, "update", lambda *a, **kw: (_ for _ in ()).throw(OSError("disk")))
    moved = store.settle_backend(s)
    assert (moved.backend, moved.model, moved.effort) == ("claude", "sonnet", "medium")
