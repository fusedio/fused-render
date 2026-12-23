"""Browser profiles are private (D1741, scope J1/J2, BT-15): `browser/` is
never served through the LAN/phone door, nothing in it (and no `.fusedsite`
anywhere) can be shared, and app discovery and the app-git logic never treat
a profile folder as an app."""
import os

import pytest

from fused_render import app_git, app_listing, lan, share_file, tasks_store
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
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
    prefs.write_pref("browser_enabled", True)


def _browser(tmp_path):
    return tmp_path / "Fused" / "browser"


def test_lan_never_serves_browser(tmp_path):
    row = bp.ensure_default()
    roots = [str(tmp_path / "Fused"), row["path"]]
    site = os.path.join(row["path"], "google.com")
    in_site = os.path.join(site, "notes.md")
    open(in_site, "w").write("x")
    for path in (site, in_site, sites.record_path(site), row["path"], str(_browser(tmp_path))):
        assert not lan._inside_root(path, roots + [site])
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
    in_site = os.path.join(row["path"], "google.com", "page.html")
    open(in_site, "w").write("<p>")
    for path in (os.path.join(row["path"], "google.com", ".fused", "site.json"), in_site, note, loose):
        abspath, refusal = share_file._resolve_path(path)
        assert abspath is None and refusal == "browser profile files cannot be shared"
    ok = str(tmp_path / "Fused" / "page.html")
    open(ok, "w").write("<p>")
    assert share_file._resolve_path(ok) == (ok, None)


def test_app_git_and_discovery_skip_browser(tmp_path):
    row = bp.ensure_default()
    tagged = '<html><head><meta name="fused-app" /></head><body>hi</body></html>'
    open(os.path.join(row["path"], "index.html"), "w").write(tagged)
    in_site = os.path.join(row["path"], "google.com", "index.html")
    open(in_site, "w").write(tagged)
    assert app_git.app_dir_for(row["path"]) is None
    assert app_git.app_dir_for(in_site) is None
    assert app_git.app_dir_for(os.path.join(row["path"], "index.html")) is None
    app = tmp_path / "Fused" / "local" / "demo"
    app.mkdir(parents=True)
    (app / "index.html").write_text(tagged)
    assert app_git.app_dir_for(str(app)) == str(app)
    paths = [a["path"] for a in app_listing.workspace_apps(str(tmp_path / "Fused"))]
    assert str(app) in paths
    assert not any("browser" in p for p in paths)


# ---- the switch off: inert (a `browser/` folder of the user's own is theirs) ----


def _own_browser_app(tmp_path):
    """A `browser/` folder the user made themselves, before or without
    profiles: an app in it and a note."""
    app = _browser(tmp_path) / "demo"
    app.mkdir(parents=True)
    (app / "index.html").write_text(
        '<html><head><meta name="fused-app" /></head><body>hi</body></html>')
    (app / "notes.md").write_text("x")
    return app


def test_switch_off_leaves_a_users_own_browser_folder_alone(tmp_path):
    prefs.write_pref("browser_enabled", False)
    app = _own_browser_app(tmp_path)
    roots = [str(tmp_path / "Fused")]
    assert lan._inside_root(str(app / "notes.md"), roots)
    assert lan._inside_root(str(_browser(tmp_path)), roots)
    note = str(app / "notes.md")
    assert share_file._resolve_path(note) == (note, None)
    assert app_git.app_dir_for(str(app / "index.html")) == str(app)
    paths = [a["path"] for a in app_listing.workspace_apps(str(tmp_path / "Fused"))]
    assert str(app) in paths
    # …and the same folder is the profiles' once the switch is on.
    prefs.write_pref("browser_enabled", True)
    assert not lan._inside_root(note, roots)
    assert share_file._resolve_path(note)[0] is None
    assert app_git.app_dir_for(str(app / "index.html")) is None
    paths = [a["path"] for a in app_listing.workspace_apps(str(tmp_path / "Fused"))]
    assert str(app) not in paths


def test_switch_off_still_keeps_a_left_profile_folder_private(tmp_path):
    """A profile made while the switch was on keeps its browsing records off
    the LAN door and out of Share after the switch goes off; a plain folder
    beside it is the user's."""
    row = bp.ensure_default()
    note = os.path.join(row["path"], "notes.md")
    open(note, "w").write("x")
    site = os.path.join(row["path"], "google.com")
    prefs.write_pref("browser_enabled", False)
    roots = [str(tmp_path / "Fused")]
    assert not lan._inside_root(note, roots)
    assert not lan._inside_root(row["path"], roots)
    assert not lan._inside_root(site, roots)
    assert share_file._resolve_path(sites.record_path(site))[0] is None
    assert share_file._resolve_path(note)[0] is None
    plain = _own_browser_app(tmp_path) / "notes.md"
    assert lan._inside_root(str(plain), roots)
    assert share_file._resolve_path(str(plain)) == (str(plain), None)


def test_task_tags_drop_only_while_the_switch_is_on(tmp_path):
    from fused_render.server.routers import tasks as tasks_router

    row = {"project": str(_browser(tmp_path) / "demo"), "target": ""}
    prefs.write_pref("browser_enabled", False)
    assert tasks_router._in_browser_profiles(row) is False
    prefs.write_pref("browser_enabled", True)
    assert tasks_router._in_browser_profiles(row) is True
    assert tasks_router._in_browser_profiles({"project": str(tmp_path / "Fused" / "local")}) is False
