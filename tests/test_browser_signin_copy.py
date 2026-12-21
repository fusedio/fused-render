"""Copy sign-ins into a browser profile (shell/browser_signin_copy.py,
routers/browser_signins.py, D1744 / SPEC BT-18): the cookie field mapping,
the temp copy's file set, the source list, the write machine, the route
errors and that a cookie value is never logged nor answered. No Chrome and
no engine run here: the native path is proven by the signin-qa harness."""
import json
import logging
import os
import stat

import pytest
from fastapi.testclient import TestClient

from fused_render import claude_session_move, tasks_store
from fused_render.server import create_app
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_signin_copy as bsc
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs

H = {"X-Fused": "1"}
NOW = 1_800_000_000.0
SECRET = "s3cr3t-cookie-value-do-not-log"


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
    monkeypatch.setattr(claude_session_move, "relocate", lambda a, b, **k: {})
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    # Never the real Chrome folder nor the real bots.
    monkeypatch.setattr(bsc, "_bot_rows", lambda: [])
    monkeypatch.setattr(bsc, "_busy_bots", lambda bid: [])


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _live():
    """Profiles on and live in this run, as after an engine start with them."""
    prefs.write_pref("browser_tabs_enabled", True)
    row = bp.ensure_default()
    bp._ENGINE.update(started=True, live=True)
    return row


# ---- the field mapping ---------------------------------------------------------------


def test_to_param_maps_every_field_devtools_can_set():
    c = {"name": "sid", "value": "v", "domain": ".example.com", "path": "/app", "expires": NOW + 60, "size": 4,
         "httpOnly": True, "secure": True, "session": False, "sameSite": "Strict", "priority": "High",
         "sameParty": False, "sourceScheme": "Secure", "sourcePort": 443,
         "partitionKey": {"topLevelSite": "https://top.example", "hasCrossSiteAncestor": True}}
    assert bsc.to_param(c, NOW) == {
        "name": "sid", "value": "v", "domain": ".example.com", "path": "/app", "secure": True, "httpOnly": True,
        "sameSite": "Strict", "expires": NOW + 60, "priority": "High", "sourceScheme": "Secure", "sourcePort": 443,
        "partitionKey": {"topLevelSite": "https://top.example", "hasCrossSiteAncestor": True}}


def test_to_param_host_only_session_cookie_keeps_its_shape():
    c = {"name": "a", "value": "1", "domain": "127.0.0.1", "path": "/", "expires": -1, "session": True,
         "httpOnly": True, "secure": False, "sourcePort": -1, "sourceScheme": "NonSecure", "priority": "Medium"}
    assert bsc.to_param(c, NOW) == {"name": "a", "value": "1", "domain": "127.0.0.1", "path": "/", "secure": False,
                                    "httpOnly": True, "priority": "Medium", "sourceScheme": "NonSecure"}


@pytest.mark.parametrize("extra, missing", [
    ({"sameSite": "None", "secure": False}, "sameSite"),      # the engine refuses that pair
    ({"sameSite": "Weird"}, "sameSite"),
    ({"priority": "Urgent"}, "priority"),
    ({"sourceScheme": "Ftp"}, "sourceScheme"),
    ({"sourcePort": 70000}, "sourcePort"),
    ({"sourcePort": True}, "sourcePort"),
    ({"expires": 0}, "expires"),
])
def test_to_param_drops_values_the_engine_would_refuse(extra, missing):
    c = {"name": "a", "value": "1", "domain": "x.com", **extra}
    out = bsc.to_param(c, NOW)
    assert out is not None and missing not in out


def test_to_param_string_partition_key_becomes_an_object_and_path_defaults():
    out = bsc.to_param({"name": "a", "value": "1", "domain": "x.com", "path": "", "partitionKey": "https://t.com"}, NOW)
    assert out["partitionKey"] == {"topLevelSite": "https://t.com", "hasCrossSiteAncestor": False}
    assert out["path"] == "/"


@pytest.mark.parametrize("c", [
    {"name": "a", "value": "1", "domain": "x.com", "expires": NOW - 1},           # expired
    {"name": "a", "value": "1", "domain": "x.com", "partitionKeyOpaque": True},
    {"name": "a", "value": "1", "domain": ""},
    {"name": "a", "value": None, "domain": "x.com"},
    {"value": "1", "domain": "x.com"},
    "not a cookie",
])
def test_to_param_skips_what_cannot_be_set(c):
    assert bsc.to_param(c, NOW) is None


def test_key_of_and_site_labels():
    a = {"name": "n", "domain": "d", "path": "/", "partitionKey": {"topLevelSite": "s"}}
    assert bsc.key_of(a) == ("n", "d", "/", "s")
    assert bsc.key_of({"name": "n", "domain": "d"}) == ("n", "d", "/", "")
    assert bsc.site_labels([{"domain": ".github.com", "name": "user_session"}, {"domain": ".google.com", "name": "NID"},
                            {"domain": "www.linkedin.com", "name": "li_at"}]) == ["LinkedIn", "GitHub"]


# ---- the temp copy --------------------------------------------------------------------


def _touch(path, data=b"x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def test_temp_copy_takes_only_the_jar_preferences_and_os_crypt(tmp_path):
    root = tmp_path / "Chrome"
    prof = root / "Profile 1"
    for rel in ("Network/Cookies", "Network/Cookies-journal", "Cookies", "Preferences", "History", "Login Data",
                "Extension Cookies", "Cache/data_0", "Local Storage/leveldb/000003.log", "Network/TransportSecurity",
                "Bookmarks", "Web Data"):
        _touch(str(prof / rel))
    (prof / "Network" / "Cookies-dir").mkdir()
    (root / "Local State").write_text(json.dumps({
        "os_crypt": {"audit_enabled": True}, "profile": {"last_used": "Profile 1", "info_cache": {"Profile 1": {}}},
        "user_experience_metrics": {"client_id": "abc"}}))
    dst = tmp_path / "tmp" / "profile"
    written = bsc.temp_copy(str(prof), str(root), str(dst))
    assert sorted(written) == sorted(["Default/Network/Cookies", "Default/Network/Cookies-journal", "Default/Cookies",
                                      "Default/Preferences", "Local State"])
    on_disk = sorted(os.path.relpath(os.path.join(d, f), dst) for d, _, fs in os.walk(dst) for f in fs)
    assert on_disk == sorted(written)
    assert json.loads((dst / "Local State").read_text()) == {"os_crypt": {"audit_enabled": True},
                                                            "profile": {"last_used": "Default"}}
    assert stat.S_IMODE(os.stat(dst).st_mode) == 0o700


def test_temp_copy_without_a_jar_copies_nothing(tmp_path):
    prof = tmp_path / "Chrome" / "Default"
    _touch(str(prof / "Preferences"))
    _touch(str(prof / "History"))
    dst = tmp_path / "out"
    assert bsc.temp_copy(str(prof), str(tmp_path / "Chrome"), str(dst)) == []
    assert not any(files for _, _, files in os.walk(dst))


def test_read_chrome_removes_its_temp_folder_even_when_chrome_fails(tmp_path, monkeypatch):
    root = tmp_path / "Chrome"
    _touch(str(root / "Default" / "Preferences"), b"{}")
    _touch(str(root / "Default" / "Network" / "Cookies"))
    tmpdir = tmp_path / "t"
    tmpdir.mkdir()
    monkeypatch.setattr(bsc.tempfile, "tempdir", str(tmpdir))
    monkeypatch.setattr(bsc._botmod(), "chrome_dir", lambda: str(root))
    monkeypatch.setattr(bsc, "_chrome_is_google", lambda: True)
    from fused_render.bots import browser

    def boom(self, view=None):
        raise RuntimeError("Chrome exited at launch (code 1)")
    monkeypatch.setattr(browser.BrowserProcess, "start", boom)
    with pytest.raises(RuntimeError):
        bsc.read_chrome("Default")
    assert os.listdir(tmpdir) == []
    with pytest.raises(bsc.Refused) as e:
        bsc.read_chrome("../etc")
    assert e.value.status == 404


def test_stale_temp_copies_are_swept(tmp_path, monkeypatch):
    tmp = tmp_path / "t"
    tmp.mkdir()
    monkeypatch.setattr(bsc.tempfile, "tempdir", str(tmp))
    old, fresh, other = tmp / "fr-signins-old", tmp / "fr-signins-new", tmp / "keep-me"
    for d in (old, fresh, other):
        d.mkdir()
    os.utime(old, (NOW - 3600, NOW - 3600))
    os.utime(fresh, (NOW - 10, NOW - 10))
    os.utime(other, (NOW - 3600, NOW - 3600))
    assert bsc.sweep_stale_temp(NOW) == 1
    assert sorted(os.listdir(tmp)) == ["fr-signins-new", "keep-me"]


# ---- sources ---------------------------------------------------------------------------


def test_sources_list_chrome_profiles_then_bot_browsers(monkeypatch):
    monkeypatch.setattr(bsc._botmod(), "chrome_profiles", lambda: [
        {"dir": "Default", "name": "Me", "email": "me@example.com"}, {"dir": "Profile 2", "name": "", "email": ""}])
    monkeypatch.setattr(bsc, "_bot_rows", lambda: [{"id": "b1", "name": "Scout", "sites": ["Google"], "bots": []}])
    assert bsc.sources() == [
        {"kind": "chrome", "id": "Default", "name": "Me", "email": "me@example.com", "label": "Chrome · Me · me@example.com"},
        {"kind": "chrome", "id": "Profile 2", "name": "Profile 2", "email": "", "label": "Chrome · Profile 2"},
        {"kind": "bot", "id": "b1", "name": "Scout", "sites": ["Google"], "label": "Bot browser · Scout"}]


def test_sources_survive_no_chrome_and_bots_owned_elsewhere(monkeypatch):
    def nope():
        raise OSError("gone")
    monkeypatch.setattr(bsc._botmod(), "chrome_profiles", nope)
    monkeypatch.setattr(bsc, "_bot_rows", nope)
    assert bsc.sources() == []


# ---- the write machine -------------------------------------------------------------------


class FakeView:
    """Answers DevTools calls at once. `refuse_chunks`: Network.setCookies
    fails (one bad cookie fails the call); `bad`: names Network.setCookie
    refuses; `no_browser`: that many first calls answer "no browser"."""

    def __init__(self, refuse_chunks=False, bad=(), no_browser=0):
        self.jar = {}
        self.calls = []
        self.refuse_chunks = refuse_chunks
        self.bad = set(bad)
        self.no_browser = no_browser
        self.closed = False

    def callDevToolsMethod_paramsJSON_completionHandler_(self, method, params_json, done):
        params = json.loads(params_json)
        self.calls.append(method)
        if self.no_browser:
            self.no_browser -= 1
            done(None, "no browser")
            return
        if method == "Network.setCookies":
            if self.refuse_chunks:
                done(None, "Invalid cookie fields")
                return
            for c in params["cookies"]:
                self.jar[bsc.key_of(c)] = c
            done("{}", None)
        elif method == "Network.setCookie":
            if params["name"] in self.bad:
                done(None, "Sanitizing cookie failed")
                return
            self.jar[bsc.key_of(params)] = params
            done("{}", None)
        elif method == "Network.getAllCookies":
            done(json.dumps({"cookies": list(self.jar.values())}), None)

    def closeBrowser(self):
        self.closed = True


@pytest.fixture()
def fake_engine(monkeypatch):
    holder = {}

    def open_view(store):
        holder["store"] = store
        return None, holder["view"]
    monkeypatch.setattr(bsc, "_open_view", open_view)
    monkeypatch.setattr(bsc, "_call_after", lambda fn: fn())
    # The deadline timer never fires here; a poll runs at once.
    monkeypatch.setattr(bsc, "_call_later", lambda delay, fn: fn() if delay <= bsc.POLL_S else None)
    return holder


def _params(n, prefix="c"):
    return [{"name": f"{prefix}{i}", "value": SECRET, "domain": "x.com", "path": "/", "secure": False,
             "httpOnly": False} for i in range(n)]


def test_write_chunks_and_counts_what_is_there(fake_engine):
    view = fake_engine["view"] = FakeView(no_browser=2)
    present = bsc.write("/store", _params(250))
    assert len(present) == 250 and fake_engine["store"] == "/store" and view.closed
    assert view.calls.count("Network.setCookies") == 2 + 3 and view.calls[-1] == "Network.getAllCookies"


def test_a_refused_chunk_goes_one_by_one_and_the_rest_lands(fake_engine):
    view = fake_engine["view"] = FakeView(refuse_chunks=True, bad={"c3"})
    present = bsc.write("/store", _params(5))
    assert sorted(k[0] for k in present) == ["c0", "c1", "c2", "c4"]
    assert view.calls.count("Network.setCookie") == 5


def test_write_that_never_finishes_is_refused_in_time(fake_engine, monkeypatch):
    monkeypatch.setattr(bsc, "_call_after", lambda fn: None)  # the main thread never runs it
    with pytest.raises(bsc.Refused) as e:
        bsc.write("/store", _params(1), timeout=0.05)
    assert "too long" in str(e.value)


# ---- the whole copy and its routes ---------------------------------------------------------


def test_copy_never_logs_or_answers_a_value(client, fake_engine, monkeypatch, caplog):
    target = _live()
    monkeypatch.setattr(bsc, "engine_problem", lambda: None)
    cookies = [{"name": "user_session", "value": SECRET, "domain": ".github.com", "path": "/", "expires": -1,
                "session": True, "httpOnly": True, "secure": True},
               {"name": "bad", "value": SECRET, "domain": "x.com", "path": "/"},
               {"name": "old", "value": SECRET, "domain": "x.com", "path": "/", "expires": 1.0}]
    monkeypatch.setattr(bsc, "read_chrome", lambda d: cookies)
    view = fake_engine["view"] = FakeView(refuse_chunks=True, bad={"bad"})
    caplog.set_level(logging.DEBUG)
    r = client.post(f"/api/browser/profiles/{target['id']}/copy-signins", json={"kind": "chrome", "id": "Default"},
                    headers=H)
    assert r.status_code == 200, r.text
    assert r.json() == {"copied": 1, "sites": ["GitHub"]}
    assert SECRET not in r.text and SECRET not in caplog.text
    assert fake_engine["store"] == bp.store_dir(target["id"]) and view.closed


def test_route_refusals(client, monkeypatch):
    pid = "bp_000000000000"
    url = f"/api/browser/profiles/{pid}/copy-signins"
    assert client.post(url, json={"kind": "chrome", "id": "Default"}).status_code == 403
    r = client.post(url, json={"kind": "nope", "id": "x"}, headers=H)
    assert r.status_code == 400 and r.json() == {"error": "Pick a Chrome profile or a bot browser to copy from."}
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "Browser tabs are off."}
    target = _live()
    url = f"/api/browser/profiles/{target['id']}/copy-signins"
    # This test process is no desktop app: the real gate answers.
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 409 and "desktop app" in r.json()["error"]
    monkeypatch.setattr(bsc, "engine_problem", lambda: None)
    bp._ENGINE.update(live=False)
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "Restart the app to use profiles."}
    bp._ENGINE.update(live=True)
    r = client.post(f"/api/browser/profiles/{pid}/copy-signins", json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 404 and r.json() == {"error": "No such profile."}
    r = client.post(url, json={"kind": "bot", "id": "b1"}, headers=H)
    assert r.status_code == 404 and r.json() == {"error": "That bot browser was not found."}
    monkeypatch.setattr(bsc, "_bot_rows", lambda: [{"id": "b1", "name": "Scout", "sites": []}])
    monkeypatch.setattr(bsc, "_busy_bots", lambda bid: ["Scout"])
    r = client.post(url, json={"kind": "bot", "id": "b1"}, headers=H)
    assert r.status_code == 409
    assert r.json() == {"error": "Scout is using that browser right now. Try again when the task is done."}
    monkeypatch.setattr(bsc._botmod(), "chrome_dir", lambda: "/nonexistent-chrome-dir")
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 404 and r.json() == {"error": "That Chrome profile was not found."}
    monkeypatch.setattr(bsc, "read_chrome", lambda d: [{"name": "x", "value": "v", "domain": "x.com", "expires": 1.0}])
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "There are no sign-ins to copy there."}


def test_a_failed_read_answers_a_plain_sentence_without_its_details(client, monkeypatch, caplog):
    target = _live()
    monkeypatch.setattr(bsc, "engine_problem", lambda: None)

    def boom(d):
        raise RuntimeError("Storage.getCookies: Internal error")
    monkeypatch.setattr(bsc, "read_chrome", boom)
    r = client.post(f"/api/browser/profiles/{target['id']}/copy-signins", json={"kind": "chrome", "id": "Default"},
                    headers=H)
    assert r.status_code == 409 and r.json() == {"error": "The sign-ins could not be read from there."}


def test_sources_route(client, monkeypatch):
    monkeypatch.setattr(bsc._botmod(), "chrome_profiles", lambda: [{"dir": "Default", "name": "Me", "email": ""}])
    r = client.get("/api/browser/signin-sources")
    assert r.status_code == 200
    assert r.json() == {"sources": [{"kind": "chrome", "id": "Default", "name": "Me", "email": "",
                                     "label": "Chrome · Me"}]}
