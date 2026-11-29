"""loopback_port: real sockets, so the answer is the platform's own. The case
that matters most is Windows, where a second socket CAN bind a port that is
already being listened on — a bind test calls the port free there."""
import socket
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from fused_render import loopback_port


def _listener(family, host):
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.bind((host, 0))
    sock.listen(16)  # nobody accepts here: room for every probe the test makes
    return sock


def test_a_port_someone_listens_on_is_held_and_freed_when_they_stop():
    sock = _listener(socket.AF_INET, "127.0.0.1")
    port = sock.getsockname()[1]
    try:
        assert loopback_port.port_held(port) is True
        assert loopback_port.first_free([port]) is None
    finally:
        sock.close()
    started = time.monotonic()
    assert loopback_port.port_held(port) is False
    # Windows takes ~2 s to refuse a closed loopback port; the probe must not wait that out.
    assert time.monotonic() - started < 1.5


def test_a_listener_on_ipv6_loopback_only_is_held_too():
    try:
        sock = _listener(socket.AF_INET6, "::1")
    except OSError:
        pytest.skip("no IPv6 loopback here")
    try:
        assert loopback_port.port_held(sock.getsockname()[1]) is True
    finally:
        sock.close()


def test_held_is_seen_even_where_a_second_bind_would_succeed():
    """What the sign-in's own listener does: HTTPServer sets SO_REUSEADDR, so on
    Windows this bind succeeds beside the first listener. Whether it does or
    not, the port reads as held BEFORE it — the order the sign-in checks in."""
    first = _listener(socket.AF_INET, "127.0.0.1")
    port = first.getsockname()[1]
    try:
        assert loopback_port.port_held(port) is True
        try:
            HTTPServer(("localhost", port), BaseHTTPRequestHandler).server_close()
        except OSError:
            pass  # POSIX refuses the second bind; Windows does not
    finally:
        first.close()


def test_hosted_sign_in_uses_3000_only_and_others_walk(monkeypatch):
    monkeypatch.setattr(loopback_port, "port_held", lambda port: port == 3000)
    for env in ("prod", "unstable", "staging"):
        port, why = loopback_port.fused_login_port(env)
        assert port is None and why.startswith("Port 3000 is in use by another program")
    assert loopback_port.fused_login_port("custom") == (3001, None)
    assert loopback_port.fused_login_port(None) == (3001, None)
    monkeypatch.setattr(loopback_port, "port_held", lambda port: True)
    port, why = loopback_port.fused_login_port(None)
    assert port is None and why.startswith("Ports 3000–3003 are in use by other programs")
