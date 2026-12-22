"""Copy sign-ins into a browser profile (shell/browser_signin_copy.py,
routers/browser_signins.py, D1744 / SPEC BT-18): the cookie field mapping,
the temp copy's file set, the source list, the write machine, the route
errors and that a cookie value is never logged nor answered. No Chrome and
no engine run here: the native path is proven by the signin-qa harness."""
import json
import logging
import os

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
    prefs.write_pref("browser_enabled", True)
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


# ---- reading a Chrome jar in process ---------------------------------------------------


def _touch(path, data=b"x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


#: A fixed 16-byte key standing in for the one PBKDF2 derives from the Keychain.
FAKE_KEY = bytes(range(16))


def _v10(value: str, host: str, key: bytes = FAKE_KEY, *, with_host_hash: bool = True) -> bytes:
    """A `v10` cookie blob exactly as Chrome writes one on macOS, for the tests
    (the real reader only decrypts; nothing in the app encrypts like this)."""
    import hashlib

    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    plain = value.encode("utf-8")
    if with_host_hash:
        plain = hashlib.sha256(host.encode("utf-8")).digest() + plain
    pad = 16 - (len(plain) % 16)
    plain += bytes([pad]) * pad
    enc = Cipher(algorithms.AES(key), modes.CBC(b" " * 16)).encryptor()
    return b"v10" + enc.update(plain) + enc.finalize()


def _jar(path: str, rows: list[dict]) -> None:
    """A minimal Chrome `Cookies` SQLite jar with the columns the reader reads."""
    import sqlite3
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("""CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
        path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
        is_persistent INTEGER, priority INTEGER, source_scheme INTEGER, source_port INTEGER,
        top_frame_site_key TEXT)""")
    for r in rows:
        con.execute("INSERT INTO cookies (host_key,name,value,encrypted_value,path,expires_utc,is_secure,"
                    "is_httponly,samesite,is_persistent,priority,source_scheme,source_port,top_frame_site_key) "
                    "VALUES (:host_key,:name,:value,:encrypted_value,:path,:expires_utc,:is_secure,:is_httponly,"
                    ":samesite,:is_persistent,:priority,:source_scheme,:source_port,:top_frame_site_key)",
                    {"host_key": "", "name": "", "value": "", "encrypted_value": None, "path": "/",
                     "expires_utc": 0, "is_secure": 0, "is_httponly": 0, "samesite": -1, "is_persistent": 1,
                     "priority": 1, "source_scheme": 2, "source_port": 443, "top_frame_site_key": "", **r})
    con.commit()
    con.close()


def test_decrypt_v10_round_trips_and_strips_the_host_hash():
    assert bsc._decrypt_v10(_v10("hello", ".x.com"), FAKE_KEY, ".x.com") == "hello"
    # A value without the Chrome-127 host-hash prefix still reads.
    assert bsc._decrypt_v10(_v10("plain", ".x.com", with_host_hash=False), FAKE_KEY, ".x.com") == "plain"


def test_decrypt_v10_refuses_app_bound_and_non_utf8():
    assert bsc._decrypt_v10(b"v20\x00\x01\x02", FAKE_KEY, ".x.com") is None
    assert bsc._decrypt_v10(b"", FAKE_KEY, ".x.com") is None
    # Bytes that decrypt but are not UTF-8 are dropped, never returned mangled.
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    plain = b"\xff\xfe\xfd\xfc" + bytes([12]) * 12
    enc = Cipher(algorithms.AES(FAKE_KEY), modes.CBC(b" " * 16)).encryptor()
    assert bsc._decrypt_v10(b"v10" + enc.update(plain) + enc.finalize(), FAKE_KEY, "") is None


def test_row_to_devtools_maps_every_column():
    row = {"host_key": ".x.com", "name": "sid", "encrypted_value": _v10("abc", ".x.com"), "path": "/app",
           "expires_utc": (NOW + bsc._CHROME_EPOCH) * 1_000_000, "is_secure": 1, "is_httponly": 1,
           "samesite": 2, "is_persistent": 1, "priority": 2, "source_scheme": 2, "source_port": 443,
           "top_frame_site_key": "https://t.com"}
    out = bsc._row_to_devtools(row, FAKE_KEY)
    assert out == {"name": "sid", "value": "abc", "domain": ".x.com", "path": "/app", "secure": True,
                   "httpOnly": True, "sameSite": "Strict", "expires": NOW, "priority": "High",
                   "sourceScheme": "Secure", "sourcePort": 443, "partitionKey": "https://t.com"}
    # A session cookie (not persistent) carries no expiry.
    s = bsc._row_to_devtools({"host_key": ".x.com", "name": "s", "value": "1", "is_persistent": 0}, FAKE_KEY)
    assert s["session"] is True and "expires" not in s
    # An undecryptable value yields no cookie at all.
    assert bsc._row_to_devtools({"host_key": ".x.com", "name": "s", "encrypted_value": b"v20\x00"}, FAKE_KEY) is None


def _chrome_profile(root, name, rows):
    _touch(str(root / name / "Preferences"), b"{}")
    _jar(str(root / name / "Network" / "Cookies"), rows)


def test_read_chrome_decrypts_a_jar_and_leaves_no_plaintext(tmp_path, monkeypatch):
    root = tmp_path / "Chrome"
    _chrome_profile(root, "Default", [
        {"host_key": ".x.com", "name": "sid", "encrypted_value": _v10("secret-val", ".x.com")},
        {"host_key": ".y.com", "name": "tok", "encrypted_value": _v10("another", ".y.com"), "is_persistent": 0}])
    tmpdir = tmp_path / "t"
    tmpdir.mkdir()
    monkeypatch.setattr(bsc.sys, "platform", "darwin")
    monkeypatch.setattr(bsc.tempfile, "tempdir", str(tmpdir))
    monkeypatch.setattr(bsc._botmod(), "chrome_dir", lambda: str(root))
    monkeypatch.setattr(bsc, "_chrome_key", lambda: FAKE_KEY)
    out = bsc.read_chrome("Default")
    assert {c["name"]: c["value"] for c in out} == {"sid": "secret-val", "tok": "another"}
    assert os.listdir(tmpdir) == []  # the temp jar copy is gone
    # No decrypted value was written anywhere under the temp dir.
    assert not list(tmpdir.rglob("*"))


def test_read_chrome_rejects_a_bad_name_and_a_jarless_profile(tmp_path, monkeypatch):
    root = tmp_path / "Chrome"
    _touch(str(root / "Default" / "Preferences"), b"{}")  # no jar
    monkeypatch.setattr(bsc.sys, "platform", "darwin")
    monkeypatch.setattr(bsc._botmod(), "chrome_dir", lambda: str(root))
    monkeypatch.setattr(bsc, "_chrome_key", lambda: FAKE_KEY)
    assert bsc.read_chrome("Default") == []
    with pytest.raises(bsc.Refused) as e:
        bsc.read_chrome("../etc")
    assert e.value.status == 404


def test_read_chrome_is_honest_about_app_bound_cookies(tmp_path, monkeypatch):
    root = tmp_path / "Chrome"
    _chrome_profile(root, "Default", [{"host_key": ".x.com", "name": "sid", "encrypted_value": b"v20\x00\x01\x02\x03"}])
    monkeypatch.setattr(bsc.sys, "platform", "darwin")
    monkeypatch.setattr(bsc._botmod(), "chrome_dir", lambda: str(root))
    monkeypatch.setattr(bsc, "_chrome_key", lambda: FAKE_KEY)
    with pytest.raises(bsc.Refused, match="app-bound"):
        bsc.read_chrome("Default")


def test_stale_temp_copies_are_swept(tmp_path, monkeypatch):
    tmp = tmp_path / "t"
    tmp.mkdir()
    monkeypatch.setattr(bsc.tempfile, "tempdir", str(tmp))
    old_dir, fresh, other = tmp / "fr-signins-old", tmp / "fr-signins-new", tmp / "keep-me"
    for d in (old_dir, fresh, other):
        d.mkdir()
    old_file = tmp / "fr-signins-dead.db"  # a killed read's leftover jar copy
    old_file.write_bytes(b"x")
    os.utime(old_dir, (NOW - 3600, NOW - 3600))
    os.utime(old_file, (NOW - 3600, NOW - 3600))
    os.utime(fresh, (NOW - 10, NOW - 10))
    os.utime(other, (NOW - 3600, NOW - 3600))
    assert bsc.sweep_stale_temp(NOW) == 2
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
    r = client.post(url, json={"kind": "chrome", "id": "Default"}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "The browser is off (Settings → Experimental flags → Browser)."}
    target = _live()
    url = f"/api/browser/profiles/{target['id']}/copy-signins"
    assert client.post(url, json={"kind": "chrome", "id": "Default"}).status_code == 403
    r = client.post(url, json={"kind": "nope", "id": "x"}, headers=H)
    assert r.status_code == 400 and r.json() == {"error": "Pick a Chrome profile or a bot browser to copy from."}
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


@pytest.mark.usefixtures("browser_switch_on")
def test_sources_route(client, monkeypatch):
    monkeypatch.setattr(bsc._botmod(), "chrome_profiles", lambda: [{"dir": "Default", "name": "Me", "email": ""}])
    assert client.get("/api/browser/signin-sources").status_code == 403  # guarded: no X-Fused
    r = client.get("/api/browser/signin-sources", headers=H)
    assert r.status_code == 200
    assert r.json() == {"sources": [{"kind": "chrome", "id": "Default", "name": "Me", "email": "",
                                     "label": "Chrome · Me"}]}


def test_decrypt_v10_skips_a_malformed_blob_without_raising():
    # A v10 blob that is not a block-size multiple would make finalize() raise;
    # it must be skipped (None), never abort the whole import.
    assert bsc._decrypt_v10(b"v10" + b"\x01\x02\x03", FAKE_KEY, ".x.com") is None


@pytest.mark.usefixtures("browser_switch_on")
def test_copy_sitedata_route_is_gated(client):
    r = client.post("/api/browser/profiles/bp_000000000000/copy-sitedata",
                    headers=H, json={"kind": "chrome", "id": "Default", "items": ["history"]})
    assert r.status_code == 501
    assert "available" in (r.json().get("error") or "")
