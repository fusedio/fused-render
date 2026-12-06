"""An app opened on its ENTRY page is opened on the desk — and put there when
it is not (D1595): every quick link to an app now opens its entry page in the
explorer, so the rail's Recent must list an app reached that way even when it
never was on the desk. POST /api/current-apps/open-entry; the server decides
whether the page is its folder's entry, the client only asks for `.html`."""
import os

import pytest
from fastapi.testclient import TestClient

from fused_render import current_apps
from fused_render._view_url_codec import canonical_fs_path
from fused_render.server import create_app

FUSED = {"X-Fused": "1"}


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    d = tmp_path / "Fused" / "app" / "my app"
    d.mkdir(parents=True)
    (d / "index.html").write_text(
        '<!doctype html><html><head><meta name="fused-app" /></head></html>')
    (d / "notes.html").write_text("<!doctype html><p>not the entry</p>")
    return canonical_fs_path(str(d)).rstrip("/")


def _rows():
    return {a["path"]: a for a in current_apps.list_apps()}


def test_an_entry_page_puts_its_app_on_the_desk_opened(env):
    folder = env
    assert current_apps.open_entry(folder + "/index.html", 1000.0) == (folder, True)
    row = _rows()[folder]
    assert row["opened_at"] == 1000.0 and row["unread"] is False
    # Already there: stamped again, never a second row.
    assert current_apps.open_entry(folder + "/index.html", 2000.0) == (folder, False)
    assert list(_rows()) == [folder] and _rows()[folder]["opened_at"] == 2000.0


def test_any_other_page_touches_nothing(env, tmp_path):
    folder = env
    assert current_apps.open_entry(folder + "/notes.html", 1.0) == (None, False)
    assert current_apps.open_entry(folder + "/missing.html", 1.0) == (None, False)
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "index.html").write_text("<p>no marker</p>")
    assert current_apps.open_entry(str(plain / "index.html"), 1.0) == (None, False)
    assert current_apps.open_entry(str(tmp_path / "gone" / "index.html"), 1.0) == (None, False)
    assert _rows() == {}


def test_open_entry_route(env, tmp_path):
    folder = env
    client = TestClient(create_app(start_dir=str(tmp_path)))
    r = client.post("/api/current-apps/open-entry", json={"path": folder + "/index.html"})
    assert r.status_code == 403  # a desk write: same-origin pages only
    r = client.post("/api/current-apps/open-entry", json={"path": folder + "/index.html"}, headers=FUSED)
    body = r.json()
    assert r.status_code == 200 and body["opened"] is True and body["app"] == folder
    assert body["added"] is True and body["opened_at"] > 0
    assert [a["path"] for a in body["apps"]] == [folder]
    r = client.post("/api/current-apps/open-entry", json={"path": folder + "/index.html"}, headers=FUSED)
    assert r.json()["opened"] is True and r.json()["added"] is False
    r = client.post("/api/current-apps/open-entry", json={"path": "app/my app/index.html"}, headers=FUSED)
    assert r.status_code == 400  # a relative path names nothing a page means
    r = client.post("/api/current-apps/open-entry", json={"path": folder + "/notes.html"}, headers=FUSED)
    assert r.status_code == 200 and r.json() == {
        "ok": True, "opened": False, "app": None, "added": False, "opened_at": None, "apps": None}


def test_an_app_taken_off_the_desk_comes_back_when_opened_on_its_entry(env):
    folder = env
    current_apps.add(folder)
    assert current_apps.remove(folder)
    assert current_apps.open_entry(os.path.join(folder, "index.html"), 5.0) == (folder, True)
    assert list(_rows()) == [folder]


def test_a_plain_page_never_lists_its_folder(env, monkeypatch):
    from fused_render import app_listing

    def boom(_dir):
        raise AssertionError("listed the folder for a page with no marker")

    monkeypatch.setattr(app_listing, "app_entry", boom)
    assert current_apps.open_entry(env + "/notes.html", 1.0) == (None, False)


def test_another_spelling_of_a_desk_app_stamps_its_row(env, tmp_path):
    folder = env
    current_apps.add(folder)
    link = tmp_path / "link"
    os.symlink(folder, link)
    # Opened through the symlink: the row already on the desk is stamped,
    # never a second row under the link's spelling.
    assert current_apps.open_entry(str(link / "index.html"), 7.0) == (folder, False)
    rows = _rows()
    assert list(rows) == [folder] and rows[folder]["opened_at"] == 7.0
