"""One star per app, and a star that follows its file (D1700).

- `bookmarks.plain_star_path` is the server's half of the app-star normaliser
  (frontend platform/lib/app-star.ts `plainStarPath`): a favourite saved on an
  app's folder, its entry page or its app page names the same app; a saved view
  (an address with parameters) does not.
- The /apps gallery's Favourites view lists an app starred in any of those
  forms — the explorer used to star the folder, the gallery the entry page, and
  neither saw the other's star.
- A rename or move through /api/fs/rename re-points every favourite naming the
  old path: a file's, a folder's and anything under it, and an app page's.
  A trip into the bin does not.
"""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render._view_url_codec import app_page_path, explorer_view_path
from fused_render.server import create_app
from fused_render.server.fs_mutate import _fs_rename as RENAME
from fused_render.server.fs_mutate import _fs_trash_move as TRASH_MOVE
from fused_render.shell import bookmarks

HDR = {"X-Fused": "1"}


@pytest.fixture()
def home(tmp_path, monkeypatch):
    h = tmp_path / "home"
    h.mkdir()
    monkeypatch.setenv("FUSED_RENDER_HOME", str(h))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    return h


@pytest.fixture()
def workspace(tmp_path, monkeypatch, home):
    fdir = tmp_path / "Fused"
    fdir.mkdir()
    monkeypatch.setenv("FUSED_RENDER_DIR", str(fdir))
    return fdir


def _save(home, items):
    (home / "bookmarks.json").write_text(json.dumps(items))


def _urls(home):
    out = []

    def walk(items):
        for it in items:
            if it.get("type") == "folder":
                walk(it["children"])
            else:
                out.append(it["url"])

    walk(json.loads((home / "bookmarks.json").read_text()))
    return out


def _app(workspace, name, tag="local"):
    d = workspace / tag / name
    d.mkdir(parents=True)
    (d / "index.html").write_text('<html><head><meta name="fused-app" /></head></html>')
    return d


# ------------------------------------------------------------ the normaliser

def test_plain_star_path_reads_every_form_of_an_app_star():
    folder = "/Users/me/Fused/local/Pomodoro Timer"
    entry = folder + "/index.html"
    assert bookmarks.plain_star_path(explorer_view_path(folder)) == folder
    assert bookmarks.plain_star_path(explorer_view_path(folder) + "/") == folder
    assert bookmarks.plain_star_path(explorer_view_path(entry)) == entry
    assert bookmarks.plain_star_path(app_page_path(folder)) == folder
    # A pre-/explorer address still names its path.
    assert bookmarks.plain_star_path("/view/Users/me/a.txt") == "/Users/me/a.txt"


@pytest.mark.parametrize("url", [
    "/explorer/view/Users/me/Fused/local/App?_layout=split",  # a saved view
    "/explorer/view/Users/me/a.txt#top",
    "/explorer/view/_prefs",                                   # a shell page
    "/explorer/view/s3:/bucket/key",                           # remote
    "/apps",                                                   # the gallery
    "/apps/_new",
    "/tasks",
    "",
])
def test_plain_star_path_ignores_views_and_shell_pages(url):
    assert bookmarks.plain_star_path(url) is None


def test_plain_star_path_survives_garbage():
    assert bookmarks.plain_star_path(None) is None  # type: ignore[arg-type]
    assert bookmarks.plain_star_path(42) is None  # type: ignore[arg-type]


# ---------------------------------------------------- the gallery's Favourites

@pytest.mark.parametrize("form", ["folder", "entry", "app page"])
def test_gallery_favourites_list_an_app_starred_in_any_form(workspace, home, tmp_path, form):
    app = _app(workspace, "Pomodoro")
    _app(workspace, "Other")
    url = {
        "folder": explorer_view_path(str(app)),
        "entry": explorer_view_path(str(app / "index.html")),
        "app page": app_page_path(str(app)),
    }[form]
    _save(home, [{"type": "folder", "name": "Work", "collapsed": False, "children": [
        {"id": "a", "name": "Pomodoro", "url": url, "created_at": 1},
    ]}])
    client = TestClient(create_app(start_dir=str(tmp_path)))
    r = client.get("/api/apps", params={"starred": True, "limit": 50})
    assert r.status_code == 200, r.text
    assert [a["name"] for a in r.json()["apps"]] == ["Pomodoro"]


def test_gallery_favourites_skip_a_saved_view_of_the_app(workspace, home, tmp_path):
    app = _app(workspace, "Pomodoro")
    _save(home, [{"id": "a", "name": "Pomodoro split",
                  "url": explorer_view_path(str(app)) + "?_layout=split", "created_at": 1}])
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.get("/api/apps", params={"starred": True, "limit": 50}).json()["apps"] == []


# ------------------------------------------------------------- rename follows

def test_renaming_a_starred_file_keeps_its_star(home, tmp_path):
    src = tmp_path / "report.csv"
    src.write_text("a,b\n")
    other = tmp_path / "keep.txt"
    other.write_text("x")
    _save(home, [
        {"id": "a", "name": "report.csv", "url": explorer_view_path(str(src)), "created_at": 1},
        {"id": "b", "name": "view", "url": explorer_view_path(str(src)) + "?_mode=table", "created_at": 2},
        {"id": "c", "name": "keep", "url": explorer_view_path(str(other)), "created_at": 3},
    ])
    dst = tmp_path / "sales 2026.csv"
    assert RENAME({"src": str(src), "dst": str(dst)}, x_fused="1")["path"] == str(dst)
    assert _urls(home) == [
        explorer_view_path(str(dst)),
        explorer_view_path(str(dst)) + "?_mode=table",  # a saved view keeps its params
        explorer_view_path(str(other)),
    ]


def test_a_default_favourite_name_follows_the_rename_and_a_chosen_one_stays(home, tmp_path):
    src = tmp_path / "notes.txt"
    src.write_text("x")
    url = explorer_view_path(str(src))
    _save(home, [
        {"id": "a", "name": "notes.txt", "url": url, "created_at": 1},
        {"id": "b", "name": "notes.txt-1", "url": url, "created_at": 2},
        {"id": "c", "name": "My notes", "url": url, "created_at": 3},
        {"id": "d", "name": "notes.txt", "url": url + "?_mode=code", "created_at": 4},
    ])
    RENAME({"src": str(src), "dst": str(tmp_path / "meeting.txt")}, x_fused="1")
    names = [b["name"] for b in json.loads((home / "bookmarks.json").read_text())]
    assert names == ["meeting.txt", "meeting.txt", "My notes", "meeting.txt"]


def test_moving_a_starred_file_into_another_folder_keeps_its_star(home, tmp_path):
    src = tmp_path / "a.txt"
    src.write_text("hi")
    (tmp_path / "sub").mkdir()
    _save(home, [{"type": "folder", "name": "F", "collapsed": False, "children": [
        {"id": "a", "name": "a.txt", "url": explorer_view_path(str(src)), "created_at": 1},
    ]}])
    dst = tmp_path / "sub" / "a.txt"
    RENAME({"src": str(src), "dst": str(dst)}, x_fused="1")
    assert _urls(home) == [explorer_view_path(str(dst))]


def test_renaming_a_starred_app_folder_keeps_every_form_of_its_star(workspace, home):
    app = _app(workspace, "Pomodoro")
    inner = app / "notes.md"
    inner.write_text("x")
    _save(home, [
        {"id": "a", "name": "Pomodoro", "url": explorer_view_path(str(app)), "created_at": 1},
        {"id": "b", "name": "page", "url": explorer_view_path(str(app / "index.html")), "created_at": 2},
        {"id": "c", "name": "app page", "url": app_page_path(str(app)), "created_at": 3},
        {"id": "d", "name": "notes", "url": explorer_view_path(str(inner)), "created_at": 4},
    ])
    dst = app.parent / "Focus Timer"
    RENAME({"src": str(app), "dst": str(dst)}, x_fused="1")
    assert _urls(home) == [
        explorer_view_path(str(dst)),
        explorer_view_path(str(dst / "index.html")),
        app_page_path(str(dst)),
        explorer_view_path(str(dst / "notes.md")),
    ]


def test_a_sibling_with_a_longer_name_is_not_rewritten(home, tmp_path):
    src = tmp_path / "app"
    src.mkdir()
    sibling = tmp_path / "app-2"
    sibling.mkdir()
    _save(home, [{"id": "a", "name": "app-2", "url": explorer_view_path(str(sibling)), "created_at": 1}])
    RENAME({"src": str(src), "dst": str(tmp_path / "renamed")}, x_fused="1")
    assert _urls(home) == [explorer_view_path(str(sibling))]


def test_a_refused_rename_leaves_the_stars_alone(home, tmp_path):
    src = tmp_path / "a.txt"
    src.write_text("1")
    dst = tmp_path / "b.txt"
    dst.write_text("2")
    url = explorer_view_path(str(src))
    _save(home, [{"id": "a", "name": "a.txt", "url": url, "created_at": 1}])
    r = RENAME({"src": str(src), "dst": str(dst)}, x_fused="1")
    assert getattr(r, "status_code", 200) == 409
    assert _urls(home) == [url]


def test_a_trip_into_the_bin_does_not_move_the_star(home, tmp_path):
    src = tmp_path / "a.txt"
    src.write_text("1")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    url = explorer_view_path(str(src))
    _save(home, [{"id": "a", "name": "a.txt", "url": url, "created_at": 1}])
    TRASH_MOVE({"from": str(src), "to": str(bin_dir / "a.txt")}, x_fused="1")
    assert not src.exists()
    assert _urls(home) == [url]


def test_rename_without_a_bookmark_file_writes_none(home, tmp_path):
    src = tmp_path / "a.txt"
    src.write_text("1")
    RENAME({"src": str(src), "dst": str(tmp_path / "b.txt")}, x_fused="1")
    assert not (home / "bookmarks.json").exists()
    assert os.path.exists(tmp_path / "b.txt")
