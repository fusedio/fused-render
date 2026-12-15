"""`/api/browser-tabs/tabs*` (browser_tabs/routes_tabs.py)."""
from __future__ import annotations

import threading

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render.browser_tabs import host, routes_tabs, tabs
from fused_render.shell import prefs
from tests._browser_tabs_fake import PID, FakeHost, FakeProfiles

H = {"X-Fused": "1"}


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:1777")
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True, raising=False)
    fake = FakeHost()
    prof = FakeProfiles(str(tmp_path), {PID})
    monkeypatch.setattr(tabs, "profiles", prof)
    tabs.reset_for_tests()
    host.set_host(fake)
    app = FastAPI()
    app.include_router(routes_tabs.router)
    with TestClient(app) as client:
        yield client, fake, prof
    tabs.reset_for_tests()
    host.set_host(None)


def test_everything_is_404_while_the_flag_is_off(env, monkeypatch):
    client, fake, prof = env
    t = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H).json()
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: False, raising=False)
    for method, path in (("get", "/api/browser-tabs/tabs"), ("post", "/api/browser-tabs/tabs"),
                         ("get", f"/api/browser-tabs/tabs/{t['id']}"),
                         ("get", f"/api/browser-tabs/tabs/{t['id']}?since=0&wait=1"),
                         ("delete", f"/api/browser-tabs/tabs/{t['id']}"),
                         ("post", f"/api/browser-tabs/tabs/{t['id']}/navigate"),
                         ("post", f"/api/browser-tabs/tabs/{t['id']}/take-over")):
        r = client.request(method.upper(), path, headers=H, json={})
        assert r.status_code == 404, (method, path)
    assert tabs.get(t["id"]) is not None  # nothing was closed


def test_mutations_need_the_x_fused_header(env):
    client, fake, prof = env
    assert client.post("/api/browser-tabs/tabs", json={"profile": PID}).status_code == 403
    t = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H).json()
    for path in ("navigate", "back", "forward", "reload", "stop", "take-over", "hand-back"):
        assert client.post(f"/api/browser-tabs/tabs/{t['id']}/{path}", json={"url": "a.test"}).status_code == 403
    assert client.delete(f"/api/browser-tabs/tabs/{t['id']}").status_code == 403
    assert fake.called("navigate") == [] and fake.called("close") == []


def test_409_with_the_hosts_reason_without_an_engine(env):
    client, fake, prof = env
    fake.ok, fake.reason = False, "Browser tabs need the desktop app"
    r = client.get("/api/browser-tabs/tabs")
    assert r.status_code == 200
    assert r.json() == {"tabs": [], "engine": {"usable": False, "reason": "Browser tabs need the desktop app"}}
    r = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H)
    assert r.status_code == 409 and r.json() == {"error": "Browser tabs need the desktop app"}
    host.set_host(None)  # the real default: no host at all
    r = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H)
    assert r.status_code == 409 and "desktop app" in r.json()["error"]


def test_crud_and_driver(env):
    client, fake, prof = env
    r = client.post("/api/browser-tabs/tabs", json={"profile": PID, "url": "example.com"}, headers=H)
    assert r.status_code == 200
    t = r.json()
    assert t["url"] == "https://example.com" and t["profile"] == PID and t["live"] is True
    listing = client.get("/api/browser-tabs/tabs").json()
    assert [x["id"] for x in listing["tabs"]] == [t["id"]] and listing["engine"] == {"usable": True, "reason": ""}
    assert client.get(f"/api/browser-tabs/tabs/{t['id']}").json()["id"] == t["id"]

    r = client.post(f"/api/browser-tabs/tabs/{t['id']}/navigate", json={"url": "news.example"}, headers=H)
    assert r.status_code == 200 and fake.called("navigate") == [(t["id"], "https://news.example")]
    r = client.post(f"/api/browser-tabs/tabs/{t['id']}/navigate", json={"url": "file:///etc/passwd"}, headers=H)
    assert r.status_code == 400 and "http" in r.json()["error"]
    for op in ("back", "forward", "reload", "stop"):
        assert client.post(f"/api/browser-tabs/tabs/{t['id']}/{op}", headers=H).status_code == 200
    assert [n for n, _ in fake.calls if n in ("back", "forward", "reload", "stop")] == ["back", "forward", "reload", "stop"]

    assert client.post(f"/api/browser-tabs/tabs/{t['id']}/take-over", headers=H).json()["driver"] == "user"
    assert client.post(f"/api/browser-tabs/tabs/{t['id']}/hand-back", headers=H).json()["driver"] == "none"

    assert client.delete(f"/api/browser-tabs/tabs/{t['id']}", headers=H).json() == {"ok": True}
    assert fake.called("close") == [(t["id"],)]
    assert client.get(f"/api/browser-tabs/tabs/{t['id']}").status_code == 404
    assert client.delete(f"/api/browser-tabs/tabs/{t['id']}", headers=H).status_code == 404


def test_bad_requests(env):
    client, fake, prof = env
    assert client.post("/api/browser-tabs/tabs", json={"profile": "bp_ffffffffffff"}, headers=H).status_code == 404
    assert client.post("/api/browser-tabs/tabs", json={"profile": "../x"}, headers=H).status_code == 404
    assert client.post("/api/browser-tabs/tabs", json=[1], headers=H).status_code == 400
    r = client.post("/api/browser-tabs/tabs", json={"profile": PID, "url": "javascript:alert(1)"}, headers=H)
    assert r.status_code == 400
    assert client.get("/api/browser-tabs/tabs/not-an-id").status_code == 404
    assert client.get("/api/browser-tabs/tabs/not-an-id?since=1&wait=1").status_code == 404


def test_long_poll_answers_on_change_and_caps_the_wait(env, monkeypatch):
    client, fake, prof = env
    t = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H).json()
    tid, rev = t["id"], t["rev"]
    # Already different: at once.
    assert client.get(f"/api/browser-tabs/tabs/{tid}?since={rev - 1}&wait=25").json()["rev"] == rev
    # The wait is capped at 25 s (asserted on the bound handed to the wait, not by a stopwatch).
    seen = []
    real = routes_tabs._wait_changed

    async def capped(tab, since, w):
        seen.append(w)
        return await real(tab, since, 0)

    monkeypatch.setattr(routes_tabs, "_wait_changed", capped)
    r = client.get(f"/api/browser-tabs/tabs/{tid}?since={rev}&wait=600")
    assert r.status_code == 200 and r.json()["rev"] == rev and seen == [25.0]
    client.get(f"/api/browser-tabs/tabs/{tid}?since={rev}&wait=-3")
    assert seen[-1] == 0.0
    monkeypatch.setattr(routes_tabs, "_wait_changed", real)

    # A change made while the poll waits answers it with the new rev; the wait holds no thread, it is
    # woken through the registry's listener.
    listening = threading.Event()
    real_add = tabs.add_listener

    def spy(fn):
        real_add(fn)
        listening.set()

    monkeypatch.setattr(tabs, "add_listener", spy)
    out = {}
    th = threading.Thread(target=lambda: out.setdefault(
        "r", client.get(f"/api/browser-tabs/tabs/{tid}?since={rev}&wait=20")))
    th.start()
    assert listening.wait(10)
    fake.state(tid, title="New title")
    th.join(15)
    assert out["r"].status_code == 200
    assert out["r"].json()["title"] == "New title" and out["r"].json()["rev"] == rev + 1
    assert tabs._listeners == []  # removed once answered


def test_long_poll_404s_when_the_tab_closes_meanwhile(env, monkeypatch):
    client, fake, prof = env
    t = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H).json()
    listening = threading.Event()
    real_add = tabs.add_listener

    def spy(fn):
        real_add(fn)
        listening.set()

    monkeypatch.setattr(tabs, "add_listener", spy)
    out = {}
    th = threading.Thread(target=lambda: out.setdefault(
        "r", client.get(f"/api/browser-tabs/tabs/{t['id']}?since={t['rev']}&wait=20")))
    th.start()
    assert listening.wait(10)
    fake.state(t["id"], closed=True)
    th.join(15)
    assert out["r"].status_code == 404


def test_long_poll_rejects_garbage_parameters(env):
    client, fake, prof = env
    t = client.post("/api/browser-tabs/tabs", json={"profile": PID}, headers=H).json()
    assert client.get(f"/api/browser-tabs/tabs/{t['id']}?since=x&wait=1").status_code == 400
    assert client.get(f"/api/browser-tabs/tabs/{t['id']}?since=1&wait=nan").status_code == 200
