"""The loopback server's Host guard while browser tabs are on (server/loopback_guard.py): a DNS name rebound
to 127.0.0.1 and typed into a tab must not reach the API; forwarded names keep working whenever tabs are off."""
from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render.browser_tabs import host
from fused_render.server import loopback_guard
from fused_render.server.loopback_guard import LoopbackHostGuard
from fused_render.shell import prefs
from tests._browser_tabs_fake import FakeHost

PORT = 1777


@pytest.fixture
def state(monkeypatch):
    flag = {"on": True}
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: flag["on"])
    loopback_guard.reset_for_tests()
    fake = FakeHost()
    host.set_host(fake)
    yield flag, fake
    host.set_host(None)
    loopback_guard.reset_for_tests()


def _client():
    app = FastAPI()

    @app.get("/api/fs/raw")
    def raw():
        return {"secret": "file contents"}

    app.add_middleware(LoopbackHostGuard)
    return TestClient(app, base_url=f"http://127.0.0.1:{PORT}")


def _get(client, host_header):
    headers = {} if host_header is None else {"host": host_header}
    return client.get("/api/fs/raw", headers=headers)


def test_this_servers_loopback_names_pass(state):
    c = _client()
    for h in (f"127.0.0.1:{PORT}", f"localhost:{PORT}", f"[::1]:{PORT}", f"LOCALHOST:{PORT}"):
        r = _get(c, h)
        assert r.status_code == 200 and r.json() == {"secret": "file contents"}, h


@pytest.mark.parametrize("bad", [f"localtest.me:{PORT}", f"evil.example:{PORT}", f"127.0.0.1:{PORT + 1}",
                                 "127.0.0.1", f"app.localhost:{PORT}", f"localhost.:{PORT}", ""])
def test_any_other_host_is_refused_while_tabs_can_load_pages(state, bad):
    r = _get(_client(), bad)
    assert r.status_code == 403 and r.text == "forbidden"


def test_a_rebinding_host_passes_when_the_flag_or_the_engine_is_off(state):
    flag, fake = state
    c = _client()
    flag["on"] = False
    loopback_guard.reset_for_tests()
    assert _get(c, f"localtest.me:{PORT}").status_code == 200  # a forwarded name (Codespaces) keeps working
    flag["on"], fake.ok = True, False
    loopback_guard.reset_for_tests()
    assert _get(c, f"localtest.me:{PORT}").status_code == 200
    host.set_host(None)  # no desktop app at all
    assert _get(c, f"x.app.github.dev:{PORT}").status_code == 200


def test_a_missing_host_is_refused(state):
    async def run():
        sent = []

        async def inner(scope, receive, send):
            raise AssertionError("must not run")

        async def send(msg):
            sent.append(msg)

        scope = {"type": "http", "method": "GET", "path": "/api/fs/raw", "headers": [],
                 "server": ("127.0.0.1", PORT)}
        await LoopbackHostGuard(inner)(scope, None, send)
        return sent

    sent = asyncio.run(run())
    assert sent[0]["status"] == 403


def test_the_lan_door_and_websockets(state):
    lan = {"type": "http", "method": "GET", "path": "/api/fs/raw", "headers": [(b"host", b"mac.local:1889")],
           "server": ("0.0.0.0", 1889), "fused.via": "lan"}
    assert run(lan) == ([], ["http"])  # judged by the LAN listener's own Host allow-list, not here
    ws = {"type": "websocket", "path": "/api/run/ws", "headers": [(b"host", f"localtest.me:{PORT}".encode())],
          "server": ("127.0.0.1", PORT)}
    assert run(ws) == ([{"type": "websocket.close", "code": 1008}], [])
    ws["headers"] = [(b"host", f"127.0.0.1:{PORT}".encode())]
    assert run(ws) == ([], ["websocket"])


def run(scope):
    async def go():
        sent, ran = [], []

        async def inner(scope, receive, send):
            ran.append(scope["type"])

        async def send(msg):
            sent.append(msg)

        await LoopbackHostGuard(inner)(scope, None, send)
        return sent, ran
    return asyncio.run(go())


def test_the_flag_read_is_cached_and_follows_a_prefs_write(state, monkeypatch):
    flag, fake = state
    reads = []
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: reads.append(1) or flag["on"])
    c = _client()
    for _ in range(5):
        _get(c, f"127.0.0.1:{PORT}")
    assert len(reads) == 1  # one read for five requests (TTL)
    flag["on"] = False
    monkeypatch.setattr(prefs, "_WRITE_GENERATION", prefs.write_generation() + 1)  # what a PUT /api/prefs does
    assert _get(c, f"localtest.me:{PORT}").status_code == 200 and len(reads) == 2


def test_the_app_installs_the_guard_outermost(tmp_path):
    from fused_render.server.app import create_app

    app = create_app(start_dir=str(tmp_path))
    assert app.user_middleware[0].cls is LoopbackHostGuard
