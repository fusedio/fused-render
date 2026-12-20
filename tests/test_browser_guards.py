"""Browser profiles are private (D1741, scope J1/J2, BT-15): `browser/` is
never served through the LAN/phone door, nothing in it (and no `.fusedsite`
anywhere) can be shared, and app discovery and the app-git logic never treat
a profile folder as an app."""
import os

import pytest

from fused_render import app_git, app_listing, lan, share_file, tasks_store
from fused_render.shell import browser_profiles as bp
from fused_render.shell import prefs


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "state"))
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    prefs.write_pref("browser_tabs_enabled", True)


def _browser(tmp_path):
    return tmp_path / "Fused" / "browser"


def test_lan_never_serves_browser(tmp_path):
    row = bp.ensure_default()
    roots = [str(tmp_path / "Fused"), row["path"]]
    site = os.path.join(row["path"], "google.com.fusedsite")
    assert not lan._inside_root(site, roots)
    assert not lan._inside_root(row["path"], roots)
    assert not lan._inside_root(str(_browser(tmp_path)), roots)
    assert not lan._inside_root(str(tmp_path / "Fused" / "BROWSER" / "Personal"), roots)
    (tmp_path / "Fused" / "local").mkdir()
    assert lan._inside_root(str(tmp_path / "Fused" / "local"), roots)
    assert lan._inside_root(str(tmp_path / "Fused" / "browserish"), roots)


def test_share_refuses_site_files_and_profile_folders(tmp_path):
    row = bp.ensure_default()
    note = os.path.join(row["path"], "notes.md")
    open(note, "w").write("x")
    loose = str(tmp_path / "Fused" / "copy.fusedsite")
    open(loose, "w").write("{}")
    for path in (os.path.join(row["path"], "google.com.fusedsite"), note, loose):
        abspath, refusal = share_file._resolve_path(path)
        assert abspath is None and refusal == "browser profile files cannot be shared"
    ok = str(tmp_path / "Fused" / "page.html")
    open(ok, "w").write("<p>")
    assert share_file._resolve_path(ok) == (ok, None)


def test_app_git_and_discovery_skip_browser(tmp_path):
    row = bp.ensure_default()
    tagged = '<html><head><meta name="fused-app" /></head><body>hi</body></html>'
    open(os.path.join(row["path"], "index.html"), "w").write(tagged)
    assert app_git.app_dir_for(row["path"]) is None
    assert app_git.app_dir_for(os.path.join(row["path"], "index.html")) is None
    app = tmp_path / "Fused" / "local" / "demo"
    app.mkdir(parents=True)
    (app / "index.html").write_text(tagged)
    assert app_git.app_dir_for(str(app)) == str(app)
    paths = [a["path"] for a in app_listing.workspace_apps(str(tmp_path / "Fused"))]
    assert str(app) in paths
    assert not any("browser" in p for p in paths)
