"""Task rows of chats started on a web tab (routers/tasks.py, D1741, D1742, D1816).

A session `web.json` knows carries `web` (profile, site, last page) on the
full row and the pulse; its project is its site's folder, a real one; a task whose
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
    monkeypatch.setattr(claude_session_move, "_hosted_sessions", set)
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
    prefs.write_pref("browser_enabled", True)
    profile = bp.ensure_default()
    sites.record_visit(profile, url, "Cat", now=1)
    home = sites.chat_home(profile["path"], url)
    sites.attach(sid, profile, url, folder=home, now=1)
    sites.record_visit(profile, "https://www.yahoo.com/", "Yahoo", chat=sid, now=2)
    _transcript(env, sid, home)
    return profile


def test_a_web_chat_row_names_its_profile_and_site(client, env):
    profile = _web_chat(env)
    home = os.path.join(profile["path"], "en.wikipedia.org")
    row = _rows(client)["sess-w"]
    assert row["project"] == row["target"] == home
    assert row["web"] == {"profile": profile["id"], "profile_name": "Personal",
                          "profile_colour": "blue", "site": "en.wikipedia.org",
                          "last_url": "https://www.yahoo.com/",
                          "sites": ["en.wikipedia.org", "yahoo.com"]}
    pulse = _pulse(client)["sess-w"]
    assert pulse["web"] == row["web"] and pulse["target"] == home


def test_a_chat_started_on_a_search_is_the_profiles_own(client, env):
    profile = _web_chat(env, url="https://www.google.com/search?q=cats")
    row = _rows(client)["sess-w"]
    assert row["project"] == row["target"] == profile["path"]
    assert row["web"]["site"] is None and row["web"]["profile_name"] == "Personal"
    assert row["web"]["last_url"] == "https://www.yahoo.com/"


def test_an_old_web_chat_is_under_its_site_all_through_the_migration(client, env, monkeypatch):
    """A site file of before D1816, its chat still running: listed under the
    site's folder at once, opened where its transcript is until it is moved."""
    prefs.write_pref("browser_enabled", True)
    profile = bp.ensure_default()
    old = os.path.join(profile["path"], "reddit.com.fusedsite")
    with open(old, "w") as fh:
        json.dump({"v": 1, "site": "reddit.com", "last": 5, "visits": []}, fh)
    tasks_store._update(sites.WEB_FILE, lambda st: (st.update({"sess-w": {
        "profile": profile["id"], "origin": old, "provisional": False,
        "last_url": "https://www.reddit.com/", "updated": 1}}), True))
    _transcript(env, "sess-w", profile["path"])
    running = {"sess-w"}
    monkeypatch.setattr(claude_session_move, "_live_session_ids", lambda d: set(running))
    home = os.path.join(profile["path"], "reddit.com")
    for target in (profile["path"], home):
        bp._RECONCILED["at"] = None
        tasks_mod.reset_cache()
        row = _rows(client)["sess-w"]
        assert (row["project"], row["target"]) == (home, target)
        assert row["web"]["site"] == "reddit.com" and row["folder_missing"] is False
        assert row["status"] != "archived"
        running.clear()


def test_other_rows_and_the_switch_off_carry_no_web(client, env, tmp_path):
    profile = _web_chat(env)
    plain = tmp_path / "Fused" / "local" / "proj"
    plain.mkdir(parents=True)
    _transcript(env, "sess-p", str(plain))
    rows = _rows(client)
    assert rows["sess-p"]["web"] is None
    prefs.write_pref("browser_enabled", False)
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert row["web"] is None
    assert row["project"] == os.path.join(profile["path"], "en.wikipedia.org"), "a plain folder"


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
    assert row["project"] == row["target"] == os.path.join(new, "en.wikipedia.org")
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
    site = "en.wikipedia.org"
    old_file = env / claude_session_move.munge(os.path.join(profile["path"], site)) / "sess-w.jsonl"
    row = _rows(client)["sess-w"]
    assert old_file.exists(), "a running chat's transcript is not moved"
    assert row["status"] != "archived" and row["folder_missing"] is False
    assert row["project"] == os.path.join(new, site)
    assert row["web"]["profile_name"] == "Home"
    running.clear()
    bp._RECONCILED["at"] = None
    tasks_mod.reset_cache()
    row = _rows(client)["sess-w"]
    assert not old_file.exists()
    assert (env / claude_session_move.munge(os.path.join(new, site)) / "sess-w.jsonl").exists()
    assert row["project"] == os.path.join(new, site) and row["status"] != "archived"


def test_a_chat_in_a_site_folder_without_a_web_record_is_a_web_chat(client, env, tmp_path):
    """Started from "New task here" on a site (or the task form): no
    `web.json` record — the row's `web` is derived from the folder (D1742)."""
    prefs.write_pref("browser_enabled", True)
    profile = bp.ensure_default()
    path = sites.ensure_file(profile["path"], "en.wikipedia.org")
    data = sites.read_file(path)
    data["last_url"] = "https://en.wikipedia.org/wiki/Dog"
    sites.write_file(path, data)
    _transcript(env, "sess-f", path)
    _transcript(env, "sess-g", sites.ensure_file(profile["path"], "news.ycombinator.com"))
    own = os.path.join(profile["path"], "notes.org")
    os.mkdir(own)
    _transcript(env, "sess-h", own)
    rows = _rows(client)
    assert rows["sess-f"]["project"] == rows["sess-f"]["target"] == path
    assert rows["sess-f"]["web"] == {"profile": profile["id"], "profile_name": "Personal",
                                     "profile_colour": "blue", "site": "en.wikipedia.org",
                                     "last_url": "https://en.wikipedia.org/wiki/Dog",
                                     "sites": ["en.wikipedia.org"]}
    # A site with no page yet opens its front page.
    assert rows["sess-g"]["web"]["last_url"] == "https://news.ycombinator.com/"
    # A folder of the person's own is a plain folder.
    assert rows["sess-h"]["web"] is None


def test_a_chat_in_the_profile_folder_without_a_record_is_the_profiles(client, env):
    prefs.write_pref("browser_enabled", True)
    profile = bp.ensure_default()
    _transcript(env, "sess-n", profile["path"])
    row = _rows(client)["sess-n"]
    assert row["project"] == row["target"] == profile["path"]
    assert row["web"] == {"profile": profile["id"], "profile_name": "Personal", "profile_colour": "blue",
                          "site": None, "last_url": "", "sites": []}


def test_a_web_chat_resumes_where_its_transcript_is(env, tmp_path, monkeypatch):
    """A page that opened the chat before it was moved (or after) still names
    the other folder: `--resume` runs where the transcript is filed."""
    from fused_render.claude_agent import agent

    monkeypatch.setattr(agent, "PROJECTS", str(env))
    profile = _web_chat(env)
    home = os.path.join(profile["path"], "en.wikipedia.org")
    store = tmp_path / "home" / "claude-sessions"
    store.mkdir(parents=True, exist_ok=True)
    (store / "web.json").write_text(json.dumps(tasks_store.load_state("web.json")))
    assert agent._web_home(profile["path"], "sess-w") == home
    assert agent._web_home(home, "sess-w") == home
    os.rename(env / claude_session_move.munge(home), env / claude_session_move.munge(profile["path"]))
    assert agent._web_home(home, "sess-w") == profile["path"]
    assert agent._web_home(home, "other") == home and agent._web_home(str(tmp_path), "sess-w") == str(tmp_path)


def test_a_site_folder_says_so_to_the_explorer(client, env):
    prefs.write_pref("browser_enabled", True)
    profile = bp.ensure_default()
    own = os.path.join(profile["path"], "notes.org")
    os.mkdir(own)
    site = os.path.join(profile["path"], "google.com")

    def flags():
        rows = client.get("/api/fs/list", params={"path": profile["path"]}).json()["entries"]
        return {e["name"]: e.get("site") for e in rows if not e["name"].startswith(".")}
    assert flags() == {"google.com": True, "notes.org": None}

    def names(path):
        return [e["name"] for e in client.get("/api/fs/list", params={"path": path}).json()["entries"]]
    os.mkdir(os.path.join(own, ".fused"))
    assert ".fused" not in names(profile["path"]) and names(site) == [], "the app's own record is no row"
    assert names(own) == [".fused"], "nowhere else"
    # A recent site opens the site, whichever way its url was stored.
    from fused_render.shell import recents
    assert recents._local_exists(site) and not recents._local_exists(own)
    view = "/explorer/view" + site
    for url in (view, view + bp.SITE_DOOR):
        assert recents._site_door({"url": url})["url"] == view + "?_site=1"
    assert recents._site_door({"url": "/explorer/view" + own})["url"] == "/explorer/view" + own
    prefs.write_pref("browser_enabled", False)
    assert flags() == {"google.com": None, "notes.org": None}
    assert ".fused" in names(profile["path"]) and names(site) == [".fused"], "off: plain folders"
