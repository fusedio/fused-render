"""Browser profile routes (routers/browser_profiles.py, D1741 / D1742):
status codes and bodies. Every path is under tmp_path."""
import os
import shutil
import sqlite3

import pytest
from fastapi.testclient import TestClient

from fused_render import claude_session_move, tasks_store
from fused_render.server import create_app, fs_mutate
from fused_render.server.routers import browser_profiles as routes
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs

H = {"X-Fused": "1"}


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    (tmp_path / "state").mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    # No engine in this process unless a test says so (bp._ENGINE).
    monkeypatch.setitem(bp._ENGINE, "started", False)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    monkeypatch.setattr(routes, "_engine_supports_profiles", lambda: True)
    monkeypatch.setattr(claude_session_move, "relocate", lambda a, b, **k: {})
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _on():
    prefs.write_pref("browser_enabled", True)


def test_switch_off_lists_nothing_and_refuses_writes(client, tmp_path):
    assert client.get("/api/browser/profiles").status_code == 409
    assert not (tmp_path / "Fused" / "browser").exists()
    for method, url, body in (("post", "/api/browser/profiles", {"name": "W"}),
                              ("post", "/api/browser/visit", {"url": "https://a.com/"}),
                              ("post", "/api/browser/chat/attach", {"session": "s", "url": ""})):
        r = getattr(client, method)(url, json=body, headers=H)
        assert r.status_code == 409 and r.json() == {"error": "The browser is off (Settings → Experimental flags → Browser)."}


def test_writes_need_the_header(client):
    _on()
    assert client.post("/api/browser/profiles", json={"name": "W"}).status_code == 403
    assert client.post("/api/browser/visit", json={"url": "https://a.com/"}).status_code == 403
    assert client.delete("/api/browser/profiles/bp_000000000000").status_code == 403


def _jar(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("create table cookies (host_key text, name text)")
    con.executemany("insert into cookies values (?, ?)", rows)
    con.commit()
    con.close()


def test_list_makes_personal_and_reads_signed_in_sites(client, tmp_path):
    _on()
    body = client.get("/api/browser/profiles").json()
    assert body["supported"] is True
    (row,) = body["profiles"]
    assert body["default"] == row["id"] and body["preferred"] == row["id"]
    assert row["name"] == "Personal" and row["letter"] == "P" and row["colour"] == "blue"
    assert row["path"] == str(tmp_path / "Fused" / "browser" / "Personal")
    assert row["site_count"] == 0 and row["sites"] == [] and row["missing"] is False
    _jar(os.path.join(bp.store_dir(row["id"]), "Network", "Cookies"),
         [(".google.com", "SID"), (".github.com", "_gh_sess"), (".x.com", "auth_token")])
    (row,) = client.get("/api/browser/profiles").json()["profiles"]
    assert row["sites"] == ["Google", "X"]


def test_create_edit_delete(client, tmp_path, monkeypatch):
    _on()
    client.get("/api/browser/profiles")
    r = client.post("/api/browser/profiles", json={"name": "  Work ", "colour": "teal"}, headers=H)
    assert r.status_code == 200, r.text
    work = r.json()
    assert work["name"] == "Work" and work["colour"] == "teal" and work["site_count"] == 0
    r = client.post("/api/browser/profiles", json={"name": "work"}, headers=H)
    assert r.status_code == 400 and r.json() == {"error": "Name already used."}
    r = client.post("/api/browser/profiles", json={"name": "a/b"}, headers=H)
    assert r.status_code == 400 and r.json()["error"] == "A name cannot contain / or :."

    r = client.patch(f"/api/browser/profiles/{work['id']}", json={"name": "Job", "colour": "red"},
                     headers=H)
    assert r.status_code == 200, r.text
    assert r.json()["name"] == "Job" and r.json()["colour"] == "red"
    assert r.json()["path"] == str(tmp_path / "Fused" / "browser" / "Job")
    assert client.patch(f"/api/browser/profiles/{work['id']}", json={"colour": "x"},
                        headers=H).status_code == 400
    assert client.patch("/api/browser/profiles/bp_000000000000", json={"name": "Z"},
                        headers=H).status_code == 404
    assert client.patch("/api/browser/profiles/../etc", json={"name": "Z"},
                        headers=H).status_code == 404

    monkeypatch.setattr(fs_mutate, "_trash_supported", lambda: True)
    trash = tmp_path / "Trash"
    trash.mkdir()
    monkeypatch.setattr(fs_mutate, "_move_to_trash",
                        lambda p: shutil.move(p, str(trash / os.path.basename(p))))
    r = client.delete(f"/api/browser/profiles/{work['id']}", headers=H)
    assert r.status_code == 200, r.text
    assert r.json()["deleted"] == work["id"] and r.json()["store"] == "pending"
    assert (trash / "Job").is_dir()
    (personal,) = client.get("/api/browser/profiles").json()["profiles"]
    r = client.delete(f"/api/browser/profiles/{personal['id']}", headers=H)
    assert r.status_code == 400 and r.json() == {"error": "The last profile cannot be deleted."}
    assert client.delete("/api/browser/profiles/bp_000000000000", headers=H).status_code == 404


def test_missing_profile_folder_is_listed_as_missing(client, tmp_path):
    _on()
    client.get("/api/browser/profiles")
    work = client.post("/api/browser/profiles", json={"name": "Work"}, headers=H).json()
    shutil.rmtree(work["path"])
    bp._RECONCILED["at"] = None
    rows = client.get("/api/browser/profiles").json()["profiles"]
    gone = [r for r in rows if r["missing"]]
    assert [(r["id"], r["name"], r["site_count"]) for r in gone] == [(work["id"], "Work", 0)]


def test_site_lookup(client, tmp_path):
    _on()
    pid = client.get("/api/browser/profiles").json()["default"]
    r = client.get("/api/browser/site", params={"profile": pid, "url": "https://www.github.com/x"})
    folder = tmp_path / "Fused" / "browser" / "Personal"
    assert r.json() == {"key": "github.com", "path": str(folder / "github.com"),
                        "exists": False, "home": str(folder)}, "no site folder before its first visit"
    client.post("/api/browser/visit", headers=H, json={"profile": pid, "url": "https://github.com/"})
    r = client.get("/api/browser/site", params={"profile": pid, "url": "https://www.github.com/x"})
    assert r.json()["exists"] is True and r.json()["home"] == str(folder / "github.com")
    r = client.get("/api/browser/site", params={"url": "https://google.com/"})
    assert r.json()["exists"] is True, "no profile: the default one"
    assert r.json()["home"] == str(folder), "a search page is the profile's"
    r = client.get("/api/browser/site", params={"profile": "bp_000000000000", "url": "about:blank"})
    assert r.json() == {"key": None, "path": None, "exists": False, "home": str(folder)}
    assert client.get("/api/browser/site", params={"profile": "../x", "url": "x"}).status_code == 400


def test_visit_and_site_file(client, tmp_path, monkeypatch):
    _on()
    pid = client.get("/api/browser/profiles").json()["default"]
    r = client.post("/api/browser/visit", headers=H, json={
        "profile": pid, "url": "https://en.wikipedia.org/wiki/Cat", "title": "Cat\u202e", "typed": True})
    assert r.status_code == 200
    path = str(tmp_path / "Fused" / "browser" / "Personal" / "en.wikipedia.org")
    assert r.json() == {"site": {"key": "en.wikipedia.org", "path": path}, "home": path}
    r = client.get("/api/browser/site-file", params={"path": path})
    body = r.json()
    # The file's title names the site (a deep page never does); the page's
    # own title is the visit's, cleaned.
    assert body["site"] == "en.wikipedia.org" and body["title"] == "en.wikipedia.org"
    assert body["visits"][0]["title"] == "Cat"
    assert body["profile"] == {"id": pid, "name": "Personal", "colour": "blue"}
    assert (body["chat_count"], body["files"]) == (0, False)
    open(os.path.join(path, "notes.md"), "w").close()
    monkeypatch.setattr(sites, "chat_count", lambda p: 2)
    body = client.get("/api/browser/site-file", params={"path": path}).json()
    assert (body["chat_count"], body["files"]) == (2, True)
    assert client.post("/api/browser/visit", headers=H,
                       json={"profile": pid, "url": "about:blank"}).json() == {"site": None}
    assert client.post("/api/browser/visit", headers=H, json={"profile": pid}).status_code == 400
    assert client.post("/api/browser/visit", headers=H,
                       json={"url": "https://a.com/", "chat": "../x"}).status_code == 400
    # site-file reads site folders and old site files only
    assert client.get("/api/browser/site-file", params={"path": "/etc/passwd"}).status_code == 404
    loose = tmp_path / "copy.fusedsite"
    loose.write_text("{broken")
    body = client.get("/api/browser/site-file", params={"path": str(loose)}).json()
    assert body["site"] == "copy" and body["visits"] == [] and body["profile"] is None


def test_chat_attach_visit_and_record(client, tmp_path):
    _on()
    pid = client.get("/api/browser/profiles").json()["default"]
    folder = tmp_path / "Fused" / "browser" / "Personal"
    r = client.post("/api/browser/chat/attach", headers=H,
                    json={"session": "sess-1", "profile": pid, "url": "https://www.google.com/"})
    assert r.status_code == 200
    assert r.json() == {"origin": {"path": str(folder), "site": None}}
    r = client.post("/api/browser/visit", headers=H, json={
        "profile": pid, "url": "https://fused.io/", "title": "Fused", "chat": "sess-1"})
    assert r.json()["chat"] is True and r.json()["home"] == str(folder / "fused.io")
    r = client.post("/api/browser/chat/attach", headers=H, json={
        "session": "sess-2", "profile": pid, "url": "https://fused.io/", "folder": str(folder / "fused.io")})
    assert r.json() == {"origin": {"path": str(folder / "fused.io"), "site": "fused.io"}}
    rec = client.get("/api/browser/chat", params={"session": "sess-1"}).json()
    assert rec["profile"] == pid and rec["last_url"] == "https://fused.io/"
    assert rec["sites"] == ["google.com", "fused.io"]
    assert client.get("/api/browser/chat", params={"session": "nope"}).status_code == 404
    assert client.post("/api/browser/chat/attach", headers=H,
                       json={"session": "", "url": ""}).status_code == 400
    assert client.post("/api/browser/chat/attach", headers=H,
                       json={"session": "s", "profile": "bad", "url": ""}).status_code == 400
    # A visit never moves the default (D1830).
    assert bp.PREFERRED_PREF not in prefs.read_prefs()


def test_switched_on_mid_run_waits_for_the_restart(client, tmp_path):
    """The engine started with the switch off: GET says `restart`, lists
    nothing and makes nothing; writes answer 409 with the sentence."""
    bp._ENGINE.update(started=True, live=False)
    prefs.write_pref("browser_enabled", True)
    r = client.get("/api/browser/profiles").json()
    assert r["supported"] is False and r["restart"] is True and r["profiles"] == []
    assert not (tmp_path / "Fused" / "browser").exists()
    r = client.post("/api/browser/profiles", json={"name": "Work"}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "Restart the app to use profiles."}
    bp._ENGINE.update(live=True)
    r = client.get("/api/browser/profiles").json()
    assert r["supported"] is True and r["restart"] is False and r["profiles"][0]["name"] == "Personal"


def test_make_default(client):
    prefs.write_pref("browser_enabled", True)
    first = client.get("/api/browser/profiles").json()
    work = client.post("/api/browser/profiles", json={"name": "Work"}, headers=H).json()
    assert first["preferred"] == first["default"]
    assert client.post(f"/api/browser/profiles/{work['id']}/default").status_code == 403
    r = client.post(f"/api/browser/profiles/{work['id']}/default", headers=H)
    assert r.status_code == 200 and r.json() == {"preferred": work["id"]}
    now = client.get("/api/browser/profiles").json()
    # Tabs naming no profile stay where they were: `default` does not move.
    assert now["preferred"] == work["id"] and now["default"] == first["default"]
    assert client.post("/api/browser/profiles/bp_000000000000/default", headers=H).status_code == 404
    # Waiting for the restart: no profile is listed, the default is still named
    # (the first web tab, made before the restart, opens in it).
    bp._ENGINE.update(started=True, live=False)
    now = client.get("/api/browser/profiles").json()
    assert now["restart"] is True and now["profiles"] == [] and now["preferred"] == work["id"]
