"""`/api/browser-tabs/profiles*` (fused_render/browser_tabs/routes_profiles.py):
the flag gate, the X-Fused guard on writes, error shapes, and the engine
state read from the tab host (faked here: the real host is the desktop app's).
"""
import json
import shutil
import sys

import pytest
from fastapi.testclient import TestClient

import fused_render.browser_tabs as bt_pkg
from fused_render.browser_tabs import host as tab_host
from fused_render.browser_tabs import profiles as P
from fused_render.browser_tabs import routes_profiles as R
from fused_render.server import create_app

FUSED = {"X-Fused": "1"}
_REAL_HOST_USABLE = R._host_usable
BASE = "/api/browser-tabs/profiles"


def _set_flag(home, on):
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"browser_tabs_enabled": on}), encoding="utf-8")


def _fake_host(monkeypatch, usable, reason=""):
    """The tab host's answer, without touching the real host module (the tab routes import it)."""
    monkeypatch.setattr(R, "_host_usable", lambda: (usable, reason))


@pytest.fixture
def home(tmp_path, monkeypatch):
    h = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(h))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    P.reset_for_tests()
    yield h
    P.reset_for_tests()


@pytest.fixture
def client(home, tmp_path, monkeypatch):
    _set_flag(home, True)
    _fake_host(monkeypatch, False, "browser tabs need the desktop app on Apple Silicon")
    return TestClient(create_app(start_dir=str(tmp_path)))


def test_everything_is_404_while_the_flag_is_off(home, tmp_path, monkeypatch):
    _fake_host(monkeypatch, True)
    c = TestClient(create_app(start_dir=str(tmp_path)))
    pid = P.create("x")["id"]
    for flag in (None, False, "yes"):
        if flag is None:
            assert not (home / "prefs.json").exists()
        else:
            _set_flag(home, flag)
        assert c.get(BASE).status_code == 404
        assert c.post(BASE, json={"name": "n"}, headers=FUSED).status_code == 404
        assert c.patch(f"{BASE}/{pid}", json={"name": "n"}, headers=FUSED).status_code == 404
        assert c.put(f"{BASE}/{pid}/grants", json={"grants": []}, headers=FUSED).status_code == 404
        assert c.delete(f"{BASE}/{pid}", headers=FUSED).status_code == 404
    assert P.get(pid)["name"] == "x" and len(P.list_profiles()) == 1


def test_list_create_patch_grants_delete(client):
    r = client.get(BASE)
    assert r.status_code == 200
    assert r.json() == {"profiles": [], "engine": {"usable": False,
                                                    "reason": "browser tabs need the desktop app on Apple Silicon"}}
    r = client.post(BASE, json={"name": " Work ", "encrypt": False}, headers=FUSED)
    assert r.status_code == 200
    p = r.json()
    assert p["name"] == "Work" and p["sites"] == [] and p["open"] is False and p["sealed"] is False
    assert p["grants"] == []
    pid = p["id"]
    r = client.patch(f"{BASE}/{pid}", json={"name": "Home"}, headers=FUSED)
    assert r.status_code == 200 and r.json()["name"] == "Home"
    r = client.put(f"{BASE}/{pid}/grants", json={"grants": [{"kind": "expert", "id": "scout"}]}, headers=FUSED)
    assert r.status_code == 200 and r.json()["grants"] == [{"kind": "expert", "id": "scout"}]
    assert P.allowed(pid, {"kind": "expert", "id": "scout"})
    listed = client.get(BASE).json()["profiles"]
    assert [x["id"] for x in listed] == [pid] and "sites" in listed[0]
    assert client.delete(f"{BASE}/{pid}", headers=FUSED).json() == {"ok": True}
    assert client.get(BASE).json()["profiles"] == []


def test_engine_state_comes_from_the_host(client, monkeypatch):
    _fake_host(monkeypatch, True)
    assert client.get(BASE).json()["engine"] == {"usable": True, "reason": ""}


def test_a_missing_or_broken_host_reads_as_no_engine(client, monkeypatch):
    monkeypatch.setattr(R, "_host_usable", _REAL_HOST_USABLE)
    monkeypatch.setitem(sys.modules, "fused_render.browser_tabs.host", None)  # import raises ImportError
    monkeypatch.delattr(bt_pkg, "host", raising=False)
    eng = R.engine_state()
    assert eng["usable"] is False and "desktop app" in eng["reason"]

    def boom():
        raise RuntimeError("engine died")

    monkeypatch.setattr(R, "_host_usable", boom)
    assert R.engine_state() == {"usable": False, "reason": R.NO_ENGINE}
    assert R.NO_ENGINE is tab_host.NO_ENGINE  # one spelling of the sentence, whichever route says it


def test_writes_need_the_x_fused_header(client):
    pid = P.create("x")["id"]
    for bad in ({}, {"X-Fused": "0"}):
        assert client.post(BASE, json={"name": "n"}, headers=bad).status_code == 403
        assert client.patch(f"{BASE}/{pid}", json={"name": "n"}, headers=bad).status_code == 403
        assert client.put(f"{BASE}/{pid}/grants", json={"grants": [{"kind": "task", "id": "*"}]},
                          headers=bad).status_code == 403
        assert client.delete(f"{BASE}/{pid}", headers=bad).status_code == 403
    assert [p["name"] for p in P.list_profiles()] == ["x"] and P.grants(pid) == []


def test_error_shapes(client):
    pid = P.create("x")["id"]
    for path in (f"{BASE}/bp_0123456789ab", f"{BASE}/nope", f"{BASE}/bp_.."):
        r = client.patch(path, json={"name": "n"}, headers=FUSED)
        assert r.status_code == 404 and "error" in r.json()
    # An encoded traversal never matches a route at all.
    assert client.patch(f"{BASE}/..%2F..%2Fetc", json={"name": "n"}, headers=FUSED).status_code == 404
    assert client.delete(f"{BASE}/bp_0123456789ab", headers=FUSED).status_code == 404
    for body in ({"name": ""}, {"name": 3}, {"name": "a", "encrypt": "yes"}, [1], None):
        r = client.post(BASE, json=body, headers=FUSED)
        assert r.status_code == 400 and r.json()["error"], body
    assert client.patch(f"{BASE}/{pid}", json={"encrypt": 1}, headers=FUSED).status_code == 400
    r = client.put(f"{BASE}/{pid}/grants", json={"grants": [{"kind": "bot", "id": "x"}]}, headers=FUSED)
    assert r.status_code == 400 and "kind" in r.json()["error"]
    assert client.put(f"{BASE}/{pid}/grants", json={}, headers=FUSED).status_code == 400
    P.acquire(pid)
    r = client.delete(f"{BASE}/{pid}", headers=FUSED)
    assert r.status_code == 409 and r.json()["error"]
    P.release(pid, files_released=lambda: True)
    assert client.delete(f"{BASE}/{pid}", headers=FUSED).status_code == 200


def test_patch_encrypt_seals_a_closed_profile(client, monkeypatch):
    sealed = []

    def seal(folder, enc):
        sealed.append(folder)
        open(enc, "w").close()
        shutil.rmtree(folder)

    monkeypatch.setattr(P, "seal_folder", seal)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    pid = P.create("x")["id"]
    P.acquire(pid)
    P.release(pid)
    r = client.patch(f"{BASE}/{pid}", json={"encrypt": True}, headers=FUSED)
    assert r.status_code == 200
    assert r.json()["encrypt"] is True and r.json()["sealed"] is True and sealed == [P.cache_path(pid)]
