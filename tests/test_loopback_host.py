"""The loopback server refuses any other name: a page that rebinds its own name to
127.0.0.1 is same-origin and can set `X-Fused` (D1827, issue #3102)."""
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from fused_render.server import create_app
from fused_render.server.common import LoopbackHostOnly, loopback_host

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def client(tmp_path):
    with TestClient(LoopbackHostOnly(create_app(start_dir=str(tmp_path)))) as c:
        yield c


@pytest.mark.parametrize("host,ours", [
    ("127.0.0.1:1777", True), ("localhost", True), ("LOCALHOST:1777", True), ("[::1]:1777", True),
    ("app.localhost:1777", True), ("localhost.:1777", True),
    ("evil.example:1777", False), ("127.0.0.1.evil.example", False), ("localhost.evil.example", False),
    ("evil.example#localhost", False), ("evil@evil.example", False), ("192.168.1.4:1777", False),
    ("0.0.0.0:1777", False), ("[::1", False), ("", False),
])
def test_which_names_are_ours(host, ours):
    assert loopback_host(host) is ours


def test_a_rebound_page_cannot_open_a_terminal_or_read(client):
    evil = {"Host": "rebind.attacker.test:1777", "X-Fused": "1"}
    for method, path in (("POST", "/api/terminal"), ("GET", "/api/config"), ("GET", "/"), ("OPTIONS", "/api/run")):
        assert client.request(method, path, headers=evil).status_code == 421, path
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/fs/events?path=/", headers=evil) as ws:
            ws.receive_json()


@pytest.mark.parametrize("host", ["127.0.0.1:1777", "localhost:1777", "[::1]:1777"])
def test_the_app_itself_is_served(client, host):
    assert client.get("/api/config", headers={"Host": host}).status_code == 200


def test_the_gateway_keeps_its_own_guard(client):
    """A container reaches `/v1` as host.docker.internal; its bearer key is the guard."""
    assert client.get("/v1/models", headers={"Host": "host.docker.internal:1777"}).status_code == 401


def test_every_loopback_listener_is_wrapped():
    for name in ("app.py", "cli.py"):
        served = re.findall(r"uvicorn\.Config\(\s*([\w.]+)", (ROOT / "fused_render" / name).read_text(encoding="utf-8"))
        assert served and set(served) == {"LoopbackHostOnly"}, (name, served)
