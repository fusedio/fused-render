"""Per-profile history and address-field picks (shell/browser_profile_history.py,
the profile half of shell/browser_history.py's routes, D1743 / SPEC BT-17).

Every path is under tmp_path: the workspace (FUSED_RENDER_DIR, where the
profile folders and their domain files live), the app home (FUSED_RENDER_HOME:
the registry, the old global history file) and the per-session stores.
"""
import json
import os
import shutil

import pytest
from fastapi.testclient import TestClient

from fused_render import claude_session_move, tasks_store
from fused_render.server import create_app
from fused_render.server.routers import browser_profiles as routes
from fused_render.shell import browser_history as bh
from fused_render.shell import browser_profile_history as bph
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs

H = {"X-Fused": "1"}
NOW = 1_800_000_000


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    (tmp_path / "state").mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    monkeypatch.setitem(bp._ENGINE, "started", False)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    monkeypatch.setattr(routes, "_engine_supports_profiles", lambda: True)
    monkeypatch.setattr(claude_session_move, "relocate", lambda a, b, **k: {})
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    bph.forget_index()


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _on():
    prefs.write_pref("browser_enabled", True)


def _two_profiles():
    _on()
    personal = bp.ensure_default()
    work, err = bp.create("Work", "teal")
    assert err is None
    return personal, work


def _visit(row, url, title="", now=NOW, typed=False):
    assert sites.record_visit(row, url, title, typed=typed, now=now) is not None


def _file(row, key):
    return os.path.join(row["path"], key)


# ---- the index ------------------------------------------------------------------


def test_index_lists_one_profile_newest_first_and_follows_every_write(tmp_path):
    personal, work = _two_profiles()
    _visit(personal, "https://en.wikipedia.org/wiki/Cat", "Cat", now=NOW)
    _visit(personal, "https://github.com/", "GitHub", now=NOW + 10)
    _visit(work, "https://jira.example.com/", "Jira", now=NOW + 5)
    assert [v["url"] for v in bph.index(personal["path"])] == [
        "https://github.com/", "https://en.wikipedia.org/wiki/Cat"]
    assert [v["site"] for v in bph.index(work["path"])] == ["jira.example.com"]
    # A write through browser_sites shows at the next read (same second too).
    _visit(personal, "https://github.com/a", "A", now=NOW + 10)
    assert "https://github.com/a" in [v["url"] for v in bph.index(personal["path"])]


def test_a_site_deleted_in_finder_drops_out(tmp_path):
    personal, _ = _two_profiles()
    _visit(personal, "https://github.com/", "GitHub")
    _visit(personal, "https://example.com/", "Ex")
    assert len(bph.index(personal["path"])) == 2
    shutil.rmtree(_file(personal, "github.com"))  # not through browser_sites
    assert [v["url"] for v in bph.index(personal["path"])] == ["https://example.com/"]


def test_a_gone_profile_folder_has_no_history(tmp_path):
    personal, _ = _two_profiles()
    _visit(personal, "https://github.com/")
    path = personal["path"]
    for name in os.listdir(path):
        full = os.path.join(path, name)
        if os.path.isfile(full):
            os.unlink(full)
    os.rename(path, path + "-gone")
    assert bph.index(path) == []


def test_page_searches_and_pages_without_splitting_a_second(tmp_path):
    personal, _ = _two_profiles()
    for i in range(5):
        _visit(personal, f"https://example.com/p{i}", f"Page {i}", now=NOW + i)
    _visit(personal, "https://example.com/same", "Same second", now=NOW + 2)
    first = bph.page(personal["path"], limit=3)
    assert [v["url"] for v in first["visits"]] == [
        "https://example.com/p4", "https://example.com/p3", "https://example.com/p2",
        "https://example.com/same"]
    assert first["next"] == NOW + 2
    rest = bph.page(personal["path"], before=first["next"], limit=3)
    assert [v["url"] for v in rest["visits"]] == ["https://example.com/p1", "https://example.com/p0"]
    assert rest["next"] is None
    found = bph.page(personal["path"], q="PAGE 3")
    assert [v["url"] for v in found["visits"]] == ["https://example.com/p3"]
    assert bph.page(personal["path"], q="example.com/same")["visits"][0]["title"] == "Same second"


# ---- routes ------------------------------------------------------------------------


def test_get_with_a_profile_reads_only_that_profile(client):
    personal, work = _two_profiles()
    _visit(personal, "https://personal.example/", "Mine")
    _visit(work, "https://work.example/", "Theirs")
    body = client.get("/api/browser/history", params={"profile": work["id"]}).json()
    assert [v["url"] for v in body["visits"]] == ["https://work.example/"]
    assert body["shortcuts"] == []
    page = client.get("/api/browser/history",
                      params={"profile": personal["id"], "q": "mine", "limit": 10}).json()
    assert [v["url"] for v in page["visits"]] == ["https://personal.example/"] and page["next"] is None
    assert client.get("/api/browser/history", params={"profile": "../x"}).status_code == 400


def test_waiting_for_a_restart_the_global_file_is_used(client, monkeypatch):
    # The switch turned on mid-run: a profile in the request is ignored, nothing is made.
    prefs.write_pref("browser_enabled", True)
    monkeypatch.setitem(bp._ENGINE, "started", True)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    client.post("/api/browser/history/visit", json={"url": "https://a.example/"}, headers=H)
    body = client.get("/api/browser/history", params={"profile": "bp_0123456789ab"}).json()
    assert [v["url"] for v in body["visits"]] == ["https://a.example/"]
    assert client.post("/api/browser/history/forget",
                       json={"url": "https://a.example/", "profile": "bp_0123456789ab"},
                       headers=H).json() == {"ok": True}
    assert client.get("/api/browser/history").json()["visits"] == []
    r = client.post("/api/browser/history/clear", json={"profile": "bp_0123456789ab"}, headers=H)
    assert r.status_code == 409
    assert not os.path.exists(bp.browser_dir())


def test_waiting_for_restart_is_not_live(client, monkeypatch):
    _on()
    monkeypatch.setitem(bp._ENGINE, "started", True)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    client.post("/api/browser/history/visit", json={"url": "https://a.example/"}, headers=H)
    body = client.get("/api/browser/history", params={"profile": "bp_0123456789ab"}).json()
    assert [v["url"] for v in body["visits"]] == ["https://a.example/"]


def test_forget_removes_the_page_from_its_site_file_and_its_picks(client):
    personal, work = _two_profiles()
    _visit(personal, "https://github.com/", "GitHub")
    _visit(personal, "https://github.com/x", "X")
    _visit(work, "https://github.com/", "GitHub at work")
    client.post("/api/browser/history/shortcut", headers=H, json={
        "profile": personal["id"], "text": "gi", "kind": "url", "href": "https://github.com/",
        "name": "GitHub"})
    r = client.post("/api/browser/history/forget", headers=H,
                    json={"profile": personal["id"], "url": "https://github.com/"})
    assert r.json() == {"ok": True}
    data = sites.read_file(_file(personal, "github.com"))
    assert [v["url"] for v in data["visits"]] == ["https://github.com/x"]
    assert data["last_url"] == "https://github.com/x"
    assert bph.read_shortcuts(personal["path"]) == []
    # Work's own copy is untouched.
    assert [v["url"] for v in sites.read_file(_file(work, "github.com"))["visits"]] == [
        "https://github.com/"]
    # The last page of a site with no chats: the file goes too.
    client.post("/api/browser/history/forget", headers=H,
                json={"profile": personal["id"], "url": "https://github.com/x"})
    assert not os.path.exists(_file(personal, "github.com"))


# ---- clear -----------------------------------------------------------------------------


def test_clear_last_hour_keeps_older_pages_and_files_with_chats(client):
    personal, work = _two_profiles()
    hour_ago = NOW - 3600
    _visit(personal, "https://old.example/", "Old", now=hour_ago - 100)
    _visit(personal, "https://new.example/", "New", now=NOW - 10)
    _visit(personal, "https://mixed.example/a", "A", now=hour_ago - 50)
    _visit(personal, "https://mixed.example/b", "B", now=NOW - 5)
    _visit(work, "https://work.example/", "W", now=NOW - 1)
    # A chat lives in new.example's file: the file stays, its chats kept.
    path = _file(personal, "new.example")
    data = sites.read_file(path)
    data["chats"]["s1"] = {"started": NOW - 20, "origin_url": "https://new.example/",
                           "last_url": "https://new.example/", "trail": []}
    sites.write_file(path, data)
    r = client.post("/api/browser/history/clear", headers=H,
                    json={"profile": personal["id"], "since": hour_ago})
    assert r.json() == {"ok": True, "removed": 2}
    assert [v["url"] for v in bph.index(personal["path"])] == [
        "https://mixed.example/a", "https://old.example/"]
    kept = sites.read_file(path)
    assert kept["visits"] == [] and "s1" in kept["chats"] and kept["last_url"] == ""
    assert sites.read_file(_file(personal, "mixed.example"))["last_url"] == "https://mixed.example/a"
    # Work is untouched.
    assert [v["url"] for v in bph.index(work["path"])] == ["https://work.example/"]


def test_clear_all_time_deletes_files_left_empty(client):
    personal, _ = _two_profiles()
    _visit(personal, "https://a.example/", now=NOW - 10)
    _visit(personal, "https://b.example/", now=NOW - 99999)
    bph.learn(personal["path"], {"text": "a", "kind": "url", "href": "https://a.example/",
                                  "name": "A", "sub": "", "path": ""}, now=NOW)
    r = client.post("/api/browser/history/clear", headers=H, json={"profile": personal["id"]})
    assert r.json()["removed"] == 2
    assert sites.list_sites(personal["path"]) == []
    assert bph.read_shortcuts(personal["path"]) == []
    assert client.post("/api/browser/history/clear", headers=H, json={}).status_code == 400
    assert client.post("/api/browser/history/clear", headers=H,
                       json={"profile": personal["id"], "since": "x"}).status_code == 400
    assert client.post("/api/browser/history/clear", json={"profile": personal["id"]}).status_code == 403


def test_clear_a_range_spares_picks_made_before_it(tmp_path):
    personal, _ = _two_profiles()
    entry = {"text": "gi", "kind": "url", "href": "https://github.com/", "name": "G",
             "sub": "", "path": ""}
    bph.learn(personal["path"], entry, now=NOW - 7200)
    bph.learn(personal["path"], {**entry, "text": "ex", "href": "https://example.com/"}, now=NOW)
    bph.clear(personal["path"], since=NOW - 3600)
    assert [s["text"] for s in bph.read_shortcuts(personal["path"])] == ["gi"]


# ---- shortcuts per profile -----------------------------------------------------------


def test_picks_are_per_profile_with_the_global_rules(client):
    personal, work = _two_profiles()
    body = {"text": "GI", "kind": "url", "href": "https://github.com/", "name": "GitHub"}
    for _ in range(2):
        assert client.post("/api/browser/history/shortcut", headers=H,
                           json={**body, "profile": work["id"]}).json() == {"ok": True}
    [s] = client.get("/api/browser/history", params={"profile": work["id"]}).json()["shortcuts"]
    assert (s["text"], s["n"]) == ("gi", 2)
    assert client.get("/api/browser/history", params={"profile": personal["id"]}).json()["shortcuts"] == []
    assert os.path.isfile(bph.shortcuts_path(work["path"]))
    # A pick whose path is gone is hidden, never deleted.
    bph.learn(work["path"], {"text": "no", "kind": "file", "href": "/explorer/view/nope",
                             "name": "nope", "sub": "", "path": "/no/such/file"}, now=NOW)
    shown = client.get("/api/browser/history", params={"profile": work["id"]}).json()["shortcuts"]
    assert [s["text"] for s in shown] == ["gi"]
    assert len(bph.read_shortcuts(work["path"])) == 2
    # Never into the global file.
    assert not os.path.exists(bh._path())


def test_picks_never_make_a_gone_profile_folder(tmp_path):
    folder = str(tmp_path / "nope")
    with pytest.raises(OSError):
        bph.learn(folder, {"text": "a", "kind": "url", "href": "https://a.example/",
                           "name": "", "sub": "", "path": ""})
    assert not os.path.exists(folder)


# ---- the old global file --------------------------------------------------------------


def _global_history():
    bh.visit("https://github.com/", "GitHub", typed=True, now=NOW - 100)
    bh.visit("https://github.com/", "GitHub", now=NOW - 50 + bh.THROTTLE_S)
    bh.visit("https://en.wikipedia.org/wiki/Cat", "Cat", now=NOW - 10)
    bh.shortcut({"text": "gi", "kind": "url", "href": "https://github.com/", "name": "GitHub",
                 "sub": "", "path": ""}, now=NOW)


def test_migration_moves_the_old_file_into_personal_once(client):
    _global_history()
    personal, work = _two_profiles()
    assert bph.migrate_global(personal["path"], now=NOW) is True
    assert not os.path.exists(bh._path()) and os.path.isfile(bph.migrated_path())
    gh = sites.read_file(_file(personal, "github.com"))
    [v] = gh["visits"]
    assert (v["count"], v["typed"]) == (2, 1)
    assert gh["last_url"] == "https://github.com/"
    assert sites.is_site(_file(personal, "en.wikipedia.org"))
    assert [s["text"] for s in bph.read_shortcuts(personal["path"])] == ["gi"]
    assert not os.path.exists(_file(work, "github.com"))
    # Twice: nothing to move, nothing doubled.
    assert bph.migrate_global(personal["path"], now=NOW) is False
    assert sites.read_file(_file(personal, "github.com"))["visits"][0]["count"] == 2


def test_migration_run_twice_over_the_same_file_never_sums(client):
    _global_history()
    personal, _ = _two_profiles()
    saved = open(bh._path()).read()
    bph.migrate_global(personal["path"], now=NOW)
    # The rename was lost (a crash before it): the same file again.
    with open(bh._path(), "w") as fh:
        fh.write(saved)
    assert bph.migrate_global(personal["path"], now=NOW) is True
    [v] = sites.read_file(_file(personal, "github.com"))["visits"]
    assert v["count"] == 2
    [s] = bph.read_shortcuts(personal["path"])
    assert s["n"] == 1


def test_the_first_per_profile_request_migrates_into_the_default_profile(client):
    _global_history()
    personal, work = _two_profiles()
    body = client.get("/api/browser/history", params={"profile": work["id"]}).json()
    assert body["visits"] == []
    assert not os.path.exists(bh._path())
    personal_rows = client.get("/api/browser/history", params={"profile": personal["id"]}).json()
    assert {v["url"] for v in personal_rows["visits"]} == {
        "https://github.com/", "https://en.wikipedia.org/wiki/Cat"}
    assert [s["text"] for s in personal_rows["shortcuts"]] == ["gi"]


# ---- reset the store --------------------------------------------------------------------


def test_reset_store_removes_only_the_store_through_the_release_path(client, tmp_path, monkeypatch):
    personal, work = _two_profiles()
    _visit(work, "https://work.example/")
    store = bp.store_dir(work["id"])
    os.makedirs(os.path.join(store, "Network"))
    released = []
    monkeypatch.setattr(bp, "_STORE_RELEASE", lambda path: released.append(path) or True)
    r = client.post(f"/api/browser/profiles/{work['id']}/reset-store", headers=H)
    assert r.status_code == 200 and r.json() == {"reset": work["id"], "store": "removed"}
    assert released == [store] and not os.path.exists(store)
    # The profile stays: folder, sites, id.
    assert bp.get(work["id"]) is not None
    assert sites.is_site(_file(work, "work.example"))


def test_reset_store_pending_is_swept_at_the_next_start(client, tmp_path, monkeypatch):
    personal, work = _two_profiles()
    store = bp.store_dir(work["id"])
    os.makedirs(store)
    monkeypatch.setattr(bp, "_STORE_RELEASE", lambda path: False)
    r = client.post(f"/api/browser/profiles/{work['id']}/reset-store", headers=H)
    assert r.json()["store"] == "pending" and os.path.isdir(store)
    assert json.load(open(bp.registry_path()))["profiles"][work["id"]]["reset"]
    bp.before_engine_start(os.path.dirname(store))
    assert not os.path.exists(store)
    assert "reset" not in json.load(open(bp.registry_path()))["profiles"][work["id"]]
    assert bp.get(work["id"]) is not None


def test_reset_store_refusals(client):
    assert client.post("/api/browser/profiles/bp_0123456789ab/reset-store", headers=H).status_code == 409
    _on()
    bp.ensure_default()
    assert client.post("/api/browser/profiles/bp_0123456789ab/reset-store").status_code == 403
    assert client.post("/api/browser/profiles/bp_0123456789ab/reset-store", headers=H).status_code == 404
    assert client.post("/api/browser/profiles/nope/reset-store", headers=H).status_code == 404


# ---- what is offered, what is listed (D1742 / D1743) ---------------------------------


def test_sign_in_pages_are_listed_but_never_offered(client):
    personal, _ = _two_profiles()
    signin = "https://accounts.google.com/v3/signin/identifier?continue=x"
    _visit(personal, "https://mail.google.com/mail/u/0/", "Inbox", now=NOW - 2)
    _visit(personal, signin, "Sign in - Google Accounts", now=NOW - 1)
    client.post("/api/browser/history/shortcut", headers=H, json={
        "profile": personal["id"], "text": "acc", "kind": "url", "href": signin, "name": "Sign in"})
    body = client.get("/api/browser/history", params={"profile": personal["id"]}).json()
    assert [v["url"] for v in body["visits"]] == ["https://mail.google.com/mail/u/0/"]
    assert body["shortcuts"] == []
    assert "accounts.google.com" in body["signin_hosts"]
    page = client.get("/api/browser/history", params={"profile": personal["id"], "limit": 50}).json()
    assert [v["url"] for v in page["visits"]] == [signin, "https://mail.google.com/mail/u/0/"]


def test_one_search_is_one_history_row_and_old_rows_merge(client):
    personal, _ = _two_profiles()
    _visit(personal, "https://www.google.com/search?q=cats&sca_esv=1&ei=a&ved=b", "cats", now=NOW - 5000)
    _visit(personal, "https://www.google.com/search?q=cats&ei=c&gs_lp=d", "cats", now=NOW)
    # A row written before the trim, by hand.
    path = sites.record_path(_file(personal, "google.com"))
    data = json.loads(open(path).read())
    data["visits"].append({"url": "https://www.google.com/search?q=cats&sxsrf=old", "title": "cats",
                           "count": 4, "typed": 0, "last": NOW - 9000})
    with open(path, "w") as fh:
        json.dump(data, fh)
    page = client.get("/api/browser/history", params={"profile": personal["id"], "limit": 50}).json()
    assert [(v["url"], v["count"]) for v in page["visits"]] == [("https://www.google.com/search?q=cats", 6)]
    body = client.get("/api/browser/history", params={"profile": personal["id"]}).json()
    assert [v["url"] for v in body["visits"]] == ["https://www.google.com/search?q=cats"]
    # Forget from the History page takes the one row.
    client.post("/api/browser/history/forget", headers=H,
                json={"profile": personal["id"], "url": "https://www.google.com/search?q=cats"})
    assert bph.index(personal["path"]) == []


def test_forget_and_clear_keep_the_site_title_rule(client):
    personal, _ = _two_profiles()
    _visit(personal, "https://www.reddit.com/", "Reddit", now=NOW - 7200)
    _visit(personal, "https://www.reddit.com/r/x/comments/1/", "One post's headline", now=NOW - 10)
    path = _file(personal, "reddit.com")
    data = sites.read_file(path)
    data["chats"]["s1"] = {"started": NOW, "origin_url": "https://www.reddit.com/",
                           "last_url": "https://www.reddit.com/", "trail": []}
    sites.write_file(path, data)
    # Forgetting a deep page keeps the front page's title.
    client.post("/api/browser/history/forget", headers=H,
                json={"profile": personal["id"], "url": "https://www.reddit.com/r/x/comments/1/"})
    assert (sites.read_file(path)["title"], sites.read_file(path)["title_root"]) == ("Reddit", True)
    _visit(personal, "https://www.reddit.com/r/y/", "Y", now=NOW - 5)
    # Clearing the hour that held the front page leaves the site key.
    client.post("/api/browser/history/clear", headers=H,
                json={"profile": personal["id"], "since": NOW - 7300})
    kept = json.loads(open(sites.record_path(path)).read())
    assert (kept["title"], kept["title_root"]) == ("reddit.com", False) and "s1" in kept["chats"]


def test_an_old_file_is_repaired_for_the_history_page_and_site_count(client):
    personal, _ = _two_profiles()
    path = sites.ensure_file(personal["path"], "reddit.com")
    with open(sites.record_path(path), "w") as fh:
        json.dump({"v": 1, "site": "reddit.com", "title": "One post's headline",
                   "visits": [{"url": "https://www.reddit.com/r/x/", "title": "One post's headline",
                               "count": 1, "last": NOW}]}, fh)
    page = client.get("/api/browser/history", params={"profile": personal["id"], "limit": 50}).json()
    assert [(v["url"], v["title"], v["site"]) for v in page["visits"]] == [
        ("https://www.reddit.com/r/x/", "One post's headline", "reddit.com")]
    assert sites.site_count(personal["path"]) == 1
    assert sites.read_file(path)["title"] == "reddit.com"
