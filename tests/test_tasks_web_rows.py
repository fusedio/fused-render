"""Task rows of chats started on a web tab (routers/tasks.py, D1741 / D1742).

A session `web.json` knows carries `web` (profile, site, last page) on the
full row and the pulse, and opens on its ORIGIN domain file; a task whose
folder is a browser profile carries no repo / branch / PR tags; and a profile
folder renamed in Finder is found again before the missing-folder pass can
file its chats away. Every path is under tmp_path.
"""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render import claude_session_move, tasks_store
from fused_render.server import create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs

T9 = "2026-08-16T09:00:00Z"


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    projects = tmp_path / "claude-projects"
    projects.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(projects))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(projects))
    monkeypatch.setattr(claude_session_move, "PROJECTS_DIR", str(projects))
    monkeypatch.setattr(claude_session_move, "SESSIONS_DIR", str(tmp_path / "claude-sessions"))
    state = tmp_path / "state" / "claude-sessions"
    state.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(state))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(state))
    from fused_render import schedule_wake
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    tasks_mod.reset_cache()
    yield projects
    tasks_mod.reset_cache()


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _transcript(projects, sid, cwd, text="hi"):
    d = projects / claude_session_move.munge(cwd)
    d.mkdir(parents=True, exist_ok=True)
    rec = {"type": "user", "timestamp": T9, "cwd": cwd, "sessionId": sid, "uuid": sid + "-0",
           "message": {"role": "user", "content": [{"type": "text", "text": text}]}}
    reply = {"type": "assistant", "timestamp": T9, "cwd": cwd, "sessionId": sid,
             "uuid": sid + "-1",
             "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}}
    (d / f"{sid}.jsonl").write_text(json.dumps(rec) + "\n" + json.dumps(reply) + "\n")


def _rows(client):
    r = client.get("/api/tasks")
    assert r.status_code == 200, r.text
    return {t["key"]: t for t in r.json()["tasks"]}


def _pulse(client):
    r = client.get("/api/tasks/pulse")
    assert r.status_code == 200, r.text
    return {t["key"]: t for t in r.json()["tasks"]}


def _web_chat(env, sid="sess-w", url="https://en.wikipedia.org/wiki/Cat"):
    prefs.write_pref("browser_tabs_enabled", True)
    profile = bp.ensure_default()
    sites.attach(sid, profile, url, now=1)
    sites.record_visit(profile, "https://www.yahoo.com/", "Yahoo", chat=sid, now=2)
    _transcript(env, sid, profile["path"])
    return profile


def test_a_web_chat_row_names_its_profile_and_site(client, env):
    profile = _web_chat(env)
    origin = os.path.join(profile["path"], "en.wikipedia.org.fusedsite")
    row = _rows(client)["sess-w"]
    assert row["project"] == profile["path"]
    assert row["target"] == origin
    assert row["web"] == {"profile": profile["id"], "profile_name": "Personal",
                          "profile_colour": "blue", "site": "en.wikipedia.org",
                          "last_url": "https://www.yahoo.com/",
                          "sites": ["en.wikipedia.org", "yahoo.com"], "provisional": False}
    pulse = _pulse(client)["sess-w"]
    assert pulse["web"] == row["web"] and pulse["target"] == origin


def test_a_gone_origin_file_falls_back_to_the_profile_folder(client, env):
    profile = _web_chat(env)
    os.remove(os.path.join(profile["path"], "en.wikipedia.org.fusedsite"))
    row = _rows(client)["sess-w"]
    assert row["target"] == profile["path"]
    assert row["web"]["site"] == "en.wikipedia.org"


def test_other_rows_and_the_switch_off_carry_no_web(client, env, tmp_path):
    profile = _web_chat(env)
    plain = tmp_path / "Fused" / "local" / "proj"
    plain.mkdir(parents=True)
    _transcript(env, "sess-p", str(plain))
    rows = _rows(client)
    assert rows["sess-p"]["web"] is None
    prefs.write_pref("browser_tabs_enabled", False)
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert row["web"] is None
    assert row["target"] == profile["path"]


def test_no_repo_branch_or_pr_tags_under_browser(client, env, tmp_path):
    # The whole workspace sits in a GitHub checkout.
    git = tmp_path / ".git"
    git.mkdir()
    (git / "config").write_text('[remote "origin"]\n\turl = https://github.com/a/b\n')
    profile = _web_chat(env)
    plain = tmp_path / "Fused" / "local" / "proj"
    plain.mkdir(parents=True)
    _transcript(env, "sess-p", str(plain))
    tasks_store.record_prs("sess-w", [{"repo": "a/b", "number": 7}])
    tasks_mod._REPO_CACHE.clear()
    rows = _rows(client)
    assert rows["sess-p"]["repo"] == "a/b"
    assert rows["sess-w"]["repo"] == ""
    assert rows["sess-w"]["prs"] == [] and rows["sess-w"]["branches"] == []
    assert profile["path"].startswith(str(tmp_path))


def test_a_profile_renamed_in_finder_keeps_its_chats(client, env, tmp_path, monkeypatch):
    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    profile = _web_chat(env)
    assert _rows(client)["sess-w"]["status"] != "archived"
    new = str(tmp_path / "Fused" / "browser" / "Home")
    os.rename(profile["path"], new)
    bp._RECONCILED["at"] = None
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert row["status"] != "archived"
    assert row["folder_missing"] is False
    assert row["project"] == new
    assert row["target"] == os.path.join(new, "en.wikipedia.org.fusedsite")
    assert row["web"]["profile_name"] == "Home"


def test_a_deleted_profiles_chat_keeps_its_last_known_name(client, env):
    import shutil

    profile = _web_chat(env)
    bp.create("Work")
    shutil.rmtree(profile["path"])
    reg = bp._read_registry()
    reg["profiles"][profile["id"]]["deleted"] = 1
    bp._write_registry(reg)
    bp._RECONCILED["at"] = None
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert row["web"]["profile_name"] == "Personal"


@pytest.mark.parametrize("how", ["app", "finder"])
def test_a_running_chat_left_behind_by_a_rename_stays_the_profiles(client, env, tmp_path,
                                                                    monkeypatch, how):
    """Renamed while its CLI runs: the transcript stays under the old path
    (relocate's pending); the row is the profile's meanwhile — never missing,
    never filed — and the reconcile carries it once the session stops."""
    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    profile = _web_chat(env)
    running = {"sess-w"}
    monkeypatch.setattr(claude_session_move, "_live_session_ids", lambda d: set(running))
    new = str(tmp_path / "Fused" / "browser" / "Home")
    if how == "app":
        assert bp.rename(profile["id"], "Home")[1] is None
    else:
        os.rename(profile["path"], new)
    bp._RECONCILED["at"] = None
    tasks_mod.reset_cache()
    old_file = env / claude_session_move.munge(profile["path"]) / "sess-w.jsonl"
    row = _rows(client)["sess-w"]
    assert old_file.exists(), "a running chat's transcript is not moved"
    assert row["status"] != "archived" and row["folder_missing"] is False
    assert row["project"] == new
    assert row["web"]["profile_name"] == "Home"
    running.clear()
    bp._RECONCILED["at"] = None
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert not old_file.exists()
    assert (env / claude_session_move.munge(new) / "sess-w.jsonl").exists()
    assert row["project"] == new and row["status"] != "archived"


def test_a_chat_on_a_site_file_without_a_web_record_is_a_web_chat(client, env, tmp_path):
    """Started from "New task here" on a site file (or the task form): no
    `web.json` record, its target the file — the row's `web` is derived
    from the folder's profile and the file (D1742)."""
    prefs.write_pref("browser_tabs_enabled", True)
    profile = bp.ensure_default()
    path = sites.ensure_file(profile["path"], "en.wikipedia.org")
    data = sites.read_file(path)
    data["last_url"] = "https://en.wikipedia.org/wiki/Dog"
    sites.write_file(path, data)
    state = json.dumps({"entry": path})
    _transcript(env, "sess-f", profile["path"],
                text=f"<live-app-state>Pane {state}</live-app-state>\nsummarize")
    fresh = sites.ensure_file(profile["path"], "news.ycombinator.com")
    _transcript(env, "sess-g", profile["path"],
                text=f"<live-app-state>Pane {json.dumps({'entry': fresh})}</live-app-state>\nhi")
    plain = tmp_path / "Fused" / "local" / "x.fusedsite"
    plain.parent.mkdir(parents=True)
    plain.write_text("{}")
    _transcript(env, "sess-h", str(plain.parent),
                text=f"<live-app-state>Pane {json.dumps({'entry': str(plain)})}</live-app-state>\nhi")
    rows = _rows(client)
    assert rows["sess-f"]["target"] == path
    assert rows["sess-f"]["web"] == {"profile": profile["id"], "profile_name": "Personal",
                                     "profile_colour": "blue", "site": "en.wikipedia.org",
                                     "last_url": "https://en.wikipedia.org/wiki/Dog",
                                     "sites": ["en.wikipedia.org"], "provisional": False}
    # A file with no page yet opens the site's front page.
    assert rows["sess-g"]["web"]["last_url"] == "https://news.ycombinator.com/"
    # A .fusedsite outside a profile folder is a plain file.
    assert rows["sess-h"]["web"] is None
