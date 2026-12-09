"""What the `git` view is FOR, and where it is offered.

Two things are pinned here, and they are the same view seen from two sides.

**`git` is commit management, and that INCLUDES the commits.** Staging,
discarding, stashing, committing, branches, push/pull — the things you do to a
working tree — plus the log of what those acts produced, scoped to the same path
the working-tree lists are scoped to. This is the "what just happened under this
path" that belongs beside the tree you are about to change; a repo-wide timeline
is what `git log` in a terminal is for, and the separate per-path timeline mode
that used to overlap with this one is gone. The section is fed by the overview read's own
`commits`/`has_more`/`capped` fields, so it costs no extra round trip, and
selecting a row fills the SAME diff pane a working-tree row fills.

**`git` is FOLDER-ONLY.** Staging, discarding, stashing, committing, branches,
push/pull are all repository-level acts — you do not stash a file, you stash a
tree — and the working tree a file sits in is its FOLDER's. So `git` is offered
on the universal `/` directory key and on no file extension at all, and its gate
refuses anything that is not a directory. The per-file question — which commits
touched THIS path, and what did it look like at one of them — is answered by this
same view: the commit list is scoped to the open target, and selecting a commit
puts the whole shell into `_snapshot=<sha>`, materialising the enclosing app
folder at that commit (`/api/git/snapshot`) so the open file — and every
other read the app makes — renders as of it.

`git` did once ride along on file keys, and the reason is gone. The explorer used
to give a FOLDER no mode switcher of its own — the only mode surface a browsing
user had was the preview pane's, which acted on the SELECTED ROW, always a file —
so a mode bound to `/` alone was unreachable without typing `?_mode=git`, and
riding the file keys was the workaround. The preview pane now selects and
previews FOLDER rows too (the folder peek), so a folder's mode switcher is
reachable and the workaround is retired.
"""
import importlib.util
import json
import os
import subprocess

import pytest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_TEMPLATES = os.path.join(_ROOT, "fused_render", "templates")


def _load(name):
    path = os.path.join(_TEMPLATES, name, "condition.py")
    spec = importlib.util.spec_from_file_location(f"_cond_{name}", path)
    # Asserted rather than assumed: `spec_from_file_location` returns None for a
    # path with no loader, and `module_from_spec(None)` fails several lines later
    # with an error about NoneType instead of about the file that is missing.
    assert spec is not None and spec.loader is not None, f"no condition.py for {name}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def registry():
    with open(os.path.join(_TEMPLATES, "registry.json"), encoding="utf-8") as f:
        return json.load(f)


@pytest.fixture()
def work_tree(tmp_path, monkeypatch):
    """A real repository with a nested folder and a tracked file in it."""
    root = tmp_path / "repo"
    (root / "pkg").mkdir(parents=True)
    (root / "pkg" / "mod.py").write_text("x = 1\n")
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    subprocess.run(["git", "init", "-q", str(root)], check=True, env=env)
    subprocess.run(["git", "-C", str(root), "add", "-A"], check=True, env=env)
    subprocess.run(
        ["git", "-C", str(root), "-c", "user.name=T", "-c", "user.email=t@e",
         "commit", "-qm", "init"], check=True, env=env)
    # A workspace elsewhere, so the app-dir rules are not accidentally in play.
    monkeypatch.setenv("FUSED_RENDER_WORKSPACE", str(tmp_path / "workspace"))
    return root


# ------------------------------------------------------------------ bindings


def test_git_is_offered_on_the_directory_key_alone(registry):
    # The working tree is a property of the FOLDER, so the folder is where the
    # mode lives: the universal "/" directory key, and nothing else. It used to
    # ride along on the text/code/data file keys, because a folder had no mode
    # surface to reach it from; the preview pane peeks folders now, so it does
    # not need the ride.
    offered = [key for key, value in registry.items()
               if isinstance(value, list) and "git" in value]
    assert offered == ["/"]


def test_no_key_still_binds_the_removed_timeline_mode(registry):
    # The per-path timeline mode that `git` used to defer the per-file question
    # to is gone, and it was bound to 48 keys. Pinned by name so a stale binding
    # cannot survive a merge: a key naming a template folder that does not exist
    # renders nothing and reports nothing.
    assert [key for key, value in registry.items()
            if value == "history"
            or (isinstance(value, list) and "history" in value)] == []


def test_git_is_still_never_a_default(registry):
    # A gated mode cannot be the default anyway (PT-8); the order is deliberate
    # too — the content view leads every list.
    leads = [key for key, value in registry.items()
             if isinstance(value, list) and value and value[0] == "git"]
    assert leads == []


# ------------------------------------------------------ folder-only vs. a file


def test_a_file_in_a_work_tree_is_git_s_no(work_tree):
    # The whole change in one line. The file is inside a real work tree, so the
    # old gate said True; the working tree it is inside belongs to its FOLDER,
    # so the folder-only gate says False. The question a file DOES have an
    # answer for — what happened to this file — is answered by the folder's own
    # view, whose commit list is scoped to whatever path it was opened on.
    target = str(work_tree / "pkg" / "mod.py")
    assert _load("git").main(target) is False


def test_git_refuses_a_file_even_at_the_repository_root(work_tree):
    # Not a nesting rule: a file directly in the root of the work tree is still
    # a file, so it is still refused.
    (work_tree / "README.md").write_text("hi\n")
    assert _load("git").main(str(work_tree / "README.md")) is False
    # ...while the folder that holds it is exactly what the mode is for.
    assert _load("git").main(str(work_tree)) is True


def test_the_gate_takes_every_folder_in_the_work_tree(work_tree):
    # `git` is the WORKING TREE of the repository a folder sits in, which every
    # folder in a work tree has — so it takes them all, page or no page. Its
    # removed peer asked a second question (is there anything to PREVIEW as of a
    # commit?) and so refused a folder with no top-level page; nothing here does,
    # because the working tree is there either way.
    for target in (str(work_tree), str(work_tree / "pkg")):
        assert _load("git").main(target) is True, target

    (work_tree / "pkg" / "page.html").write_text("<html></html>")
    assert _load("git").main(str(work_tree / "pkg")) is True


def test_the_gate_does_not_step_aside_on_an_app_folder(tmp_path, monkeypatch):
    # The old exclusions were symmetric refusals between `git` and a per-path
    # timeline peer — `git` stepped aside inside a fused app, the peer stepped
    # aside outside one — held in place by a comment in each file telling the
    # reader to keep the two in step. Both are gone: a work tree is a work tree
    # whoever else claims the folder.
    workspace = tmp_path / "workspace"
    app = workspace / "tag" / "myapp"
    app.mkdir(parents=True)
    (app / "index.html").write_text("<p>hi</p>")
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    subprocess.run(["git", "init", "-q", str(app)], check=True, env=env)
    monkeypatch.setenv("FUSED_RENDER_WORKSPACE", str(workspace))

    assert _load("git").main(str(app)) is True


def test_a_path_outside_any_repository_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_WORKSPACE", str(tmp_path / "workspace"))
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "a.txt").write_text("hi")
    assert _load("git").main(str(plain)) is False
