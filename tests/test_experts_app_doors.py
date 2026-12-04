"""The app doors of experts an app owns (experts/owned.py): the packed `expert-<id>.fusedexpert` file is IN what
leaves (a `.fused` export, a commit a GitHub link or a listing installs), the install page reads it, an install
applies it, an open applies it except in a Try copy, and an uninstall keeps or removes the app's experts.

The routes are called as functions (no server): the doors' own code is what is under test.
"""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
import subprocess

import pytest

from fused_render import appfile
from fused_render.experts import owned, store

PAGE = ('<!doctype html>\n<html><head>\n<meta charset="utf-8">\n<meta name="fused-app" />\n<title>Demo</title>\n'
        '</head><body>hi</body></html>\n')
#: A real entry page is far past the 4 KiB head the meta lines are read from: the install page reads only that.
BIG = PAGE.replace("<body>hi", "<body>" + "<p>hi</p>\n" * 2000)


@pytest.fixture(autouse=True)
def _idle(monkeypatch):
    monkeypatch.setattr(store, "live_runs", lambda home: [])


@pytest.fixture
def applied(monkeypatch):
    """`owned.apply_later` run inline, recording the folders it was asked for."""
    seen = []

    def now(app_dir):
        seen.append(os.path.realpath(app_dir))
        owned.apply(app_dir)
    monkeypatch.setattr(owned, "apply_later", now)
    return seen


def authored(tmp_path, name="demo"):
    """An app folder whose entry page names a source expert with one skill. (app dir, declared id)."""
    app = tmp_path / name
    app.mkdir()
    (app / "index.html").write_text(BIG)
    src = store.create("Canvas", "Fused canvases")
    path = os.path.join(src.home, ".claude", "skills", "maps", "SKILL.md")
    os.makedirs(os.path.dirname(path))
    with open(path, "w") as f:
        f.write("---\nname: maps\ndescription: maps things\n---\nDraw it.\n")
    owned.link(str(app), src.id)
    return str(app), src.id


def exported(app, tmp_path):
    """The GET export route's file, saved; (path, response)."""
    from fused_render.server.routers import appfile as route

    resp = route.api_appfile_export(path=app)
    out = str(tmp_path / "out.fused")
    with open(resp.path, "rb") as src, open(out, "wb") as dst:
        dst.write(src.read())
    return out, resp


def test_export_packs_first_and_the_file_carries_the_packed_expert(tmp_path):
    app, d = authored(tmp_path)
    out, resp = exported(app, tmp_path)
    packed = os.path.join(app, owned.packed_name(d))
    assert os.path.isfile(packed)  # written into the folder by the door
    manifest = appfile.read_manifest(out)
    assert owned.packed_name(d) in {f["path"] for f in manifest["files"]}
    from fused_render import appfile_container as container

    with open(packed, "rb") as f:
        assert container.read_member(out, manifest, owned.packed_name(d), 1 << 24) == f.read()
    assert "x-fused-experts" not in {k.lower() for k in resp.headers}  # the download carries no such header


def test_install_page_lists_it_and_the_install_applies_it_on_another_mac(tmp_path, applied):
    from fused_render.server.routers import appfile as route

    app, d = authored(tmp_path)
    out, _ = exported(app, tmp_path)
    store.delete(d, tombstone=False)  # "another Mac": only the app's packed file is left of it
    target = route.api_appfile_install_state(path=out)
    assert target["experts"] == [{"id": d, "name": "Canvas", "about": "Fused canvases", "skills": 1,
                                  "state": "new"}]
    assert "experts" not in route.api_appfile_install_state(path=out, light="1")
    done = appfile.install_app_file(out)
    assert applied == [os.path.realpath(done["path"])]
    got = owned.local(appfile.app_id_of(appfile.read_manifest(out)), d)
    assert got is not None and got.id != d and got.name == "Canvas"
    assert route.api_appfile_install_state(path=out)["experts"][0]["state"] == "same"


def test_a_bad_packed_file_is_its_own_row_and_never_blocks(tmp_path, applied):
    app = tmp_path / "bad"
    app.mkdir()
    page = PAGE.replace('<meta name="fused-app" />',
                        '<meta name="fused-app" />\n<meta name="fused-app-expert" content="deadbeef" />')
    (app / "index.html").write_text(page)
    (app / owned.packed_name("deadbeef")).write_bytes(b"not a package")
    (app / owned.packed_name("0badc0de")).write_bytes(b"not declared, never read")
    out = str(tmp_path / "bad.fused")
    appfile.export_app_file(str(app), out)
    rows = appfile.packed_experts(out)
    assert [r["id"] for r in rows] == ["deadbeef"] and rows[0]["error"]
    assert appfile.install_app_file(out)["action"] == "installed"


@needs_git
def test_the_commit_door_commits_exactly_the_packed_file(tmp_path):
    from fused_render.contrib import ownsync

    app, d = authored(tmp_path)
    (tmp_path / "demo" / "notes.txt").write_text("an edit of the user's, never swept in")

    def git(*args):
        return subprocess.run(["git", "-C", app, *args], check=True, capture_output=True, text=True).stdout

    git("init", "-q")
    git("add", "index.html")
    git("commit", "-q", "-m", "first")
    # An earlier door (an export, a share, the app page's Pack) wrote the file and left it uncommitted: the
    # publish's pack rewrites nothing, and must still commit it.
    assert appfile.pack_experts(app)["written"]
    res = ownsync.pack_experts(app)
    assert res["written"] == [] and res["committed"] and res["included"][0]["id"] == d
    assert owned.packed_name(d) in git("ls-tree", "--name-only", "HEAD").split()
    assert git("status", "--porcelain") == "?? notes.txt\n"
    assert ownsync.pack_experts(app)["committed"] is None  # nothing left to commit


def test_open_applies_but_never_in_a_try_copy(tmp_path, monkeypatch):
    from fused_render.contrib import trycopy
    from fused_render.server.routers import apps

    asked = []
    monkeypatch.setattr(owned, "apply_later", lambda d: asked.append(d))
    app, d = authored(tmp_path)
    apps.record_app_open(app)
    assert asked == []  # no packed file yet: not even the experts layer is reached
    appfile.pack_experts(app)
    apps.record_app_open(app)
    assert asked == [app]
    trial = os.path.join(trycopy.try_root(), "me__demo-1")
    os.makedirs(trial)
    for n in ("index.html", owned.packed_name(d)):
        with open(os.path.join(app, n), "rb") as src, open(os.path.join(trial, n), "wb") as dst:
            dst.write(src.read())
    apps.record_app_open(trial)
    assert asked == [app]


def _in_workspace(tmp_path, shelf):
    """An authored app moved under the workspace's `shelf` (`app` = kind folder, `showcase` = kind showcase)."""
    import shutil

    app, d = authored(tmp_path)
    dest = tmp_path / "ws" / shelf / "demo"
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(app, dest)
    store.update(d, folder=str(dest))
    return str(dest), d


@pytest.mark.parametrize("remove", [False, True])
def test_uninstall_lists_the_experts_and_keeps_or_removes_them(tmp_path, remove):
    from fused_render.server.routers import app_uninstall

    app, d = _in_workspace(tmp_path, "app")
    pre = app_uninstall.api_uninstall_preflight(path=app)
    assert pre["kind"] == "folder"
    assert pre["experts"] == [{"id": d, "name": "Canvas", "memory_lines": 0, "skills": 1}]
    out = app_uninstall.api_uninstall({"path": app, "remove_experts": remove, "mode": "delete"}, x_fused="1")
    assert out["removed_files"] and not os.path.exists(app)
    assert out["experts"] == [{"id": d, "name": "Canvas", "removed": remove}]
    assert (store.get(d) is None) if remove else (store.get(d).app == "")


@pytest.mark.parametrize("where", ["linked", "showcase"])
def test_an_uninstall_that_leaves_the_folder_forgets_no_expert(tmp_path, where):
    """Item 6: a linked or showcase folder stays and still names its expert: none is listed or forgotten."""
    from fused_render.server.routers import app_uninstall

    app, d = authored(tmp_path) if where == "linked" else _in_workspace(tmp_path, "showcase")
    aid = owned.app_id_of(app)
    pre = app_uninstall.api_uninstall_preflight(path=app)
    assert pre["kind"] == where and pre["experts"] == []
    out = app_uninstall.api_uninstall({"path": app, "remove_experts": True, "mode": "delete"}, x_fused="1")
    assert out["experts"] == [] and os.path.isdir(app)
    assert store.get(d).app == aid and owned.declared(app) == [d]


def test_the_install_page_discloses_exactly_what_apply_installs(tmp_path, applied, monkeypatch):
    """Item 4: ids without a packed file never take a place under the cap, on the page or in apply."""
    app = tmp_path / "multi"
    app.mkdir()
    (app / "index.html").write_text(BIG)
    one, two = store.create("One", "First"), store.create("Two", "Second")
    owned.link(str(app), one.id)
    owned.link(str(app), two.id)
    page = (app / "index.html").read_text()
    # A declared id with no packed file, first in the page.
    page = page.replace(f'<meta name="fused-app-expert" content="{one.id}" />',
                        f'<meta name="fused-app-expert" content="0badc0de" />\n'
                        f'<meta name="fused-app-expert" content="{one.id}" />')
    (app / "index.html").write_text(page)
    assert owned.declared(str(app)) == ["0badc0de", one.id, two.id]
    out = str(tmp_path / "multi.fused")
    appfile.pack_experts(str(app))
    appfile.export_app_file(str(app), out)
    for s in (one, two):
        store.delete(s.id, tombstone=False)  # "another Mac"
    monkeypatch.setattr(owned, "MAX_APPLIED", 1)
    assert [r["id"] for r in appfile.packed_experts(out)] == [one.id]
    done = appfile.install_app_file(out)
    aid = appfile.app_id_of(appfile.read_manifest(out))
    assert owned.local(aid, one.id) is not None and owned.local(aid, two.id) is None
    assert [r["state"] for r in owned.resolve(done["path"])] == ["missing", "ready", "missing"]


@needs_git
def test_github_publish_packs_the_app_folder_inside_its_repository(tmp_path):
    """Item 9: an app that is a subfolder of its repository is packed there, and committed from the top."""
    from fused_render import github_setup

    repo = tmp_path / "repo"
    (repo / "apps").mkdir(parents=True)
    app, d = authored(repo / "apps")

    def git(*args):
        return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout

    git("init", "-q")
    git("add", "-A")
    git("commit", "-q", "-m", "first")
    github_setup._pack_experts(os.path.realpath(repo), os.path.realpath(app))
    assert f"apps/demo/{owned.packed_name(d)}" in git("ls-tree", "-r", "--name-only", "HEAD").split()
    assert not os.path.exists(repo / owned.packed_name(d))  # never into the repository root


def _listing_world(tmp_path, monkeypatch):
    """An own copy of an app with an expert, cloned from a local bare `origin`; GitHub's tip is that origin's."""
    from fused_render.contrib import gh

    app, d = authored(tmp_path)
    bare = str(tmp_path / "origin.git")

    def git(*args, cwd=app):
        return subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-q", "-b", "main")
    git("add", "-A")
    git("commit", "-q", "-m", "first")
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", bare], check=True)
    git("remote", "add", "origin", bare)
    git("push", "-q", "origin", "main")
    git("fetch", "-q", "origin")
    monkeypatch.setattr(gh, "repo", lambda full: {"full_name": full, "default_branch": "main"})
    monkeypatch.setattr(gh, "branch_tip", lambda full, branch: git("rev-parse", branch, cwd=bare))
    return app, d, git, bare


@needs_git
def test_a_listing_packs_and_pushes_only_from_a_level_copy(tmp_path, monkeypatch):
    """Item 7: level with GitHub: exactly the pack commit is pushed, and the answer names what it carries."""
    from fused_render.contrib import listing

    app, d, git, bare = _listing_world(tmp_path, monkeypatch)
    tip = git("rev-parse", "HEAD")
    out = listing._pack_experts(app, {"repo": "me/demo"})
    head = git("rev-parse", "HEAD")
    assert head != tip and git("rev-parse", "HEAD^") == tip and git("rev-parse", "main", cwd=bare) == head
    assert owned.packed_name(d) in git("ls-tree", "--name-only", "HEAD").split()
    assert [r["id"] for r in out["included"]] == [d] and out["refused"] == []
    assert listing._pack_experts(app, {"repo": "me/demo"})["committed"] is None  # nothing new: no commit


@needs_git
def test_a_listing_never_packs_or_pushes_a_copy_with_unpushed_commits(tmp_path, monkeypatch):
    from fused_render.contrib import listing

    app, d, git, bare = _listing_world(tmp_path, monkeypatch)
    with open(os.path.join(app, "notes.txt"), "w") as f:
        f.write("mine, not published yet\n")
    git("add", "notes.txt")
    git("commit", "-q", "-m", "unpushed")
    origin_tip = git("rev-parse", "main", cwd=bare)
    assert listing._pack_experts(app, {"repo": "me/demo"}) is None
    assert git("rev-parse", "main", cwd=bare) == origin_tip  # nothing pushed: the gate speaks as before
    assert not os.path.exists(os.path.join(app, owned.packed_name(d)))  # and nothing packed


def test_uninstalling_a_workspace_copy_leaves_a_linked_folder_s_experts_alone(tmp_path):
    """Item 5: the experts of a linked folder (their home) with the same app id are not the copy's to forget."""
    import shutil

    from fused_render.server.routers import app_uninstall

    app, d = authored(tmp_path)  # outside the workspace: a linked folder, the expert's home
    aid = owned.app_id_of(app)
    copy = tmp_path / "ws" / "app" / "demo"
    copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(app, copy)
    assert owned.app_id_of(str(copy)) == aid and owned.declared(str(copy)) == [d]
    pre = app_uninstall.api_uninstall_preflight(path=str(copy))
    assert pre["kind"] == "folder" and pre["experts"] == []
    out = app_uninstall.api_uninstall({"path": str(copy), "remove_experts": True, "mode": "delete"}, x_fused="1")
    assert out["removed_files"] and out["experts"] == []
    assert store.get(d).app == aid and owned.is_home(store.get(d), app)


@pytest.mark.parametrize("remove", [False, True])
def test_uninstalling_a_folder_already_gone_frees_its_experts(tmp_path, remove):
    """Item 5: a retry after a crash (the folder went, the experts did not) still honours the choice."""
    import shutil

    from fused_render.server.routers import app_uninstall

    app, d = _in_workspace(tmp_path, "app")
    owned.link(app, d)  # the moved app adopts its expert
    shutil.rmtree(app)
    pre = app_uninstall.api_uninstall_preflight(path=app)
    assert pre["exists"] is False and pre["experts"] == [{"id": d, "name": "Canvas", "memory_lines": 0,
                                                          "skills": 1}]
    out = app_uninstall.api_uninstall({"path": app, "remove_experts": remove, "mode": "delete"}, x_fused="1")
    assert out["experts"] == [{"id": d, "name": "Canvas", "removed": remove}]
    assert (store.get(d) is None) if remove else (store.get(d).app == "")


def test_the_install_page_says_when_another_copy_provides_the_expert(tmp_path):
    """Item 6: the probe reads the home as apply does: `elsewhere` when another folder of the app is its home."""
    app, d = authored(tmp_path)
    out, _ = exported(app, tmp_path)
    store.delete(d, tombstone=False)  # "another Mac"
    mine = owned.apply(app)[0]["id"]  # this folder installed it: its home
    other = str(tmp_path / "elsewhere")
    rows = appfile.packed_experts(out, target_dir=other)
    assert [(r["state"], r.get("provider")) for r in rows] == [("elsewhere", "demo")]
    assert appfile.packed_experts(out, target_dir=app)[0]["state"] == "same"
    from fused_render.server.routers import appfile as route

    assert route.api_appfile_install_state(path=out)["experts"][0]["state"] == "elsewhere"  # lands in app/
    assert owned.is_home(store.get(mine), app)
