"""`page.normalize_url`: this server's own origin is refused in every spelling, and by resolution."""
from __future__ import annotations

import threading

import pytest

from fused_render.browser_tabs import page
from fused_render.browser_tabs.page import BadUrl, normalize_url

PORT = 1777


@pytest.fixture(autouse=True)
def origin(monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", f"http://127.0.0.1:{PORT}")
    asked = []

    def fake_dns(host, _port):
        asked.append(host)
        if host in ("localtest.me", "rebind.example"):
            return [(2, 1, 6, "", ("127.0.0.1", 0))]
        if host == "v6.example":
            return [(10, 1, 6, "", ("::1", 0, 0, 0))]
        if host == "lan.example":
            return [(2, 1, 6, "", ("192.168.1.20", 0))]
        raise OSError("no such name")

    monkeypatch.setattr(page, "_getaddrinfo", fake_dns)
    return asked


@pytest.mark.parametrize("host", [
    "localhost.", "app.localhost", "app.localhost.", "LOCALHOST", "[::ffff:127.0.0.1]", "[::1]",
    "2130706433", "0x7f.1", "0x7f000001", "0177.0.0.1", "127.1", "127.0.0.2", "0.0.0.0", "0", "[::]",
    "[::ffff:0.0.0.0]",
])
def test_every_spelling_of_this_machine_on_this_port_is_refused(host):
    with pytest.raises(BadUrl, match="own pages"):
        normalize_url(f"http://{host}:{PORT}/api/fs/raw?path=/etc/passwd")


def test_a_name_that_resolves_to_loopback_on_this_port_is_refused(origin):
    for name in ("localtest.me", "rebind.example", "v6.example"):
        with pytest.raises(BadUrl):
            normalize_url(f"http://{name}:{PORT}/")
    assert "localtest.me" in origin


def test_other_ports_the_lan_and_unresolvable_names_stay_open(origin):
    assert normalize_url("http://localhost:3000/") == "http://localhost:3000/"
    assert normalize_url(f"http://localtest.me:{PORT + 1}/") == f"http://localtest.me:{PORT + 1}/"
    assert normalize_url(f"http://192.168.1.20:{PORT}/") == f"http://192.168.1.20:{PORT}/"
    assert normalize_url(f"http://lan.example:{PORT}/") == f"http://lan.example:{PORT}/"
    assert normalize_url(f"http://nowhere.example:{PORT}/") == f"http://nowhere.example:{PORT}/"  # fails alone
    origin.clear()
    normalize_url("https://example.com/")  # another port: no lookup at all
    assert origin == []


def test_resolution_can_be_left_out_and_is_bounded(monkeypatch, origin):
    assert normalize_url(f"http://localtest.me:{PORT}/", resolve=False) == f"http://localtest.me:{PORT}/"
    gate = threading.Event()
    joins = []
    real_join = threading.Thread.join

    def hang(host, _port):
        gate.wait(10)
        return [(2, 1, 6, "", ("127.0.0.1", 0))]

    def spy_join(self, timeout=None):
        if self.name == "browser-tab-resolve":
            joins.append(timeout)
        return real_join(self, timeout)

    monkeypatch.setattr(page, "_getaddrinfo", hang)
    monkeypatch.setattr(page, "RESOLVE_TIMEOUT_S", 0.05)
    monkeypatch.setattr(threading.Thread, "join", spy_join)
    try:
        # A lookup that does not answer in time lets the navigation through (the Host guard is the real door).
        assert normalize_url(f"http://slow.example:{PORT}/") == f"http://slow.example:{PORT}/"
    finally:
        gate.set()
    assert joins == [0.05]
