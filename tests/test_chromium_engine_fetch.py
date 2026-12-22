"""The background engine fetch (D1762) against a local HTTP server on a free
port serving a small fake engine archive: download, resume, checksum,
unpack safety, signatures, offline, and when a fetch is needed at all."""
import hashlib
import http.server
import io
import json
import os
import socket
import tarfile
import threading

import pytest

from fused_render import chromium
from fused_render.chromium import engine_fetch, engines

CEF = "150.0.1+gaaa+chromium-150.0.1.1"


def _archive(cef=CEF, arch="arm64", evil=None, pad=0) -> bytes:
    buf = io.BytesIO()
    root = "FusedChromium"
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        def add(name, data: bytes):
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            ti.mode = 0o755
            tar.addfile(ti, io.BytesIO(data))
        add(f"{root}/engine.json", json.dumps({"cef_version": cef, "arch": arch}).encode())
        add(f"{root}/FusedChromium.framework/Versions/A/FusedChromium", b"\0" * 4096)
        link = tarfile.TarInfo(f"{root}/FusedChromium.framework/FusedChromium")
        link.type = tarfile.SYMTYPE
        link.linkname = "Versions/A/FusedChromium"
        tar.addfile(link)
        if evil:
            add(evil, b"x")
        if pad:
            add(f"{root}/pad.bin", os.urandom(pad))
    return buf.getvalue()


class _Server:
    """Serves ``self.body`` at /engine.tar.gz with Range support; counts
    requests; ``cut`` closes the connection after that many bytes once."""

    def __init__(self):
        self.body = b""
        self.cut = None
        self.ranges = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path != "/engine.tar.gz":
                    self.send_response(404)
                    self.end_headers()
                    return
                body, start = outer.body, 0
                rng = self.headers.get("Range")
                outer.ranges.append(rng)
                if rng:
                    start = int(rng.split("=")[1].split("-")[0])
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
                else:
                    self.send_response(200)
                part = body[start:]
                self.send_header("Content-Length", str(len(part)))
                self.end_headers()
                if outer.cut is not None:
                    n, outer.cut = outer.cut, None
                    self.wfile.write(part[:n])
                    self.wfile.flush()
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return
                self.wfile.write(part)

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.httpd.server_address[1]
        self.t = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.t.start()

    def url(self, path="/engine.tar.gz"):
        return f"http://127.0.0.1:{self.port}{path}"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def server():
    s = _Server()
    yield s
    s.close()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", raising=False)
    monkeypatch.setattr(chromium.sys, "frozen", None, raising=False)
    monkeypatch.setattr(chromium, "host_arch", lambda machine=None: "arm64")
    return tmp_path


def _entry(server, body, **kw):
    server.body = body
    e = {"id": "cef150-codecs", "cef_version": CEF, "arch": "arm64", "min_macos": "13.0",
         "url": server.url(), "sha256": hashlib.sha256(body).hexdigest(), "size": len(body)}
    e.update(kw)
    return e



def test_fetch_installs_the_engine_atomically(home, server):
    e = _entry(server, _archive())
    seen = []
    path = engine_fetch.fetch(e, progress=lambda *a: seen.append(a), verify_signature=lambda d: None)
    assert path == os.path.join(engines.install_dir(e), "FusedChromium")
    assert engines.installed(e) == path
    assert os.path.islink(os.path.join(path, "FusedChromium.framework", "FusedChromium"))
    rec = engines.read_record(engines.install_dir(e))
    assert rec["sha256"] == e["sha256"] and rec["engine"] == "FusedChromium"
    store = engines.store_dir()
    assert sorted(os.listdir(store)) == [engines.PARTIAL_DIR, engines.install_name(e)]
    assert os.listdir(os.path.join(store, engines.PARTIAL_DIR)) == []
    assert seen[-1][0] == engine_fetch.VERIFYING and any(s[0] == engine_fetch.DOWNLOADING for s in seen)


def test_a_dropped_download_resumes_with_a_range(home, server):
    body = _archive(pad=300_000)
    e = _entry(server, body)
    server.cut = 100_000
    with pytest.raises(engine_fetch.FetchError) as err:
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert err.value.offline
    part = os.path.join(engines.store_dir(), engines.PARTIAL_DIR, engines.install_name(e) + ".part")
    assert 0 < os.path.getsize(part) <= 100_000
    have = os.path.getsize(part)
    engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert server.ranges == [None, f"bytes={have}-"]
    assert engines.installed(e)


def test_a_checksum_mismatch_installs_nothing(home, server):
    e = _entry(server, _archive(), sha256="0" * 64)
    with pytest.raises(engine_fetch.FetchError, match="damaged"):
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert engines.installed(e) is None
    assert os.listdir(os.path.join(engines.store_dir(), engines.PARTIAL_DIR)) == []


def test_an_archive_escaping_its_folder_is_refused(home, server):
    e = _entry(server, _archive(evil="../escape.txt"))
    with pytest.raises(engine_fetch.FetchError, match="damaged"):
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert not os.path.exists(os.path.join(engines.store_dir(), "..", "escape.txt"))
    assert [n for n in os.listdir(engines.store_dir()) if n != engines.PARTIAL_DIR] == []


def test_an_engine_of_another_cef_is_refused(home, server):
    e = _entry(server, _archive(cef="139.0.1"))
    with pytest.raises(engine_fetch.FetchError, match="wrong engine"):
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert engines.installed(e) is None


def test_a_bad_signature_installs_nothing(home, server):
    e = _entry(server, _archive())

    def refuse(d):
        raise engine_fetch.FetchError("The engine is not signed by this app's developer.")

    with pytest.raises(engine_fetch.FetchError, match="developer"):
        engine_fetch.fetch(e, verify_signature=refuse)
    assert engines.installed(e) is None
    assert [n for n in os.listdir(engines.store_dir()) if n != engines.PARTIAL_DIR] == []


def test_signatures_are_checked_only_against_a_team(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(engine_fetch.subprocess, "run", lambda *a, **k: calls.append(a) or None)
    engine_fetch.check_signatures(str(tmp_path), team="")
    assert calls == []


def test_offline_is_told_apart(home, server):
    e = _entry(server, _archive())
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        dead = s.getsockname()[1]
    e["url"] = f"http://127.0.0.1:{dead}/engine.tar.gz"
    with pytest.raises(engine_fetch.FetchError) as err:
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert err.value.offline


def test_http_errors_are_not_offline(home, server):
    e = _entry(server, _archive(), url=server.url("/nope"))
    with pytest.raises(engine_fetch.FetchError, match="error 404") as err:
        engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert not err.value.offline


def test_needed_only_with_the_preference_and_no_engine(home, server, monkeypatch):
    e = _entry(server, _archive())
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": "139.0.1", "cef_sha1": {"arm64": "x"}, "engines": [e]})
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setattr(chromium, "platform_supported", lambda system=None: True)
    monkeypatch.setattr(engines, "enabled", lambda: False)
    assert engine_fetch.needed() is None
    monkeypatch.setattr(engines, "enabled", lambda: True)
    assert engine_fetch.needed() == e
    monkeypatch.setattr(engines, "mac_version", lambda: "11.7")
    assert engine_fetch.needed() is None
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", str(home / "dev-engine"))
    assert engine_fetch.needed() is None
    monkeypatch.delenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR")
    engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert engine_fetch.needed() is None
    assert chromium.current()["source"] == "store"


def test_background_run_reports_progress_then_ready(home, server, monkeypatch):
    e = _entry(server, _archive())
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": "139.0.1", "cef_sha1": {"arm64": "x"}, "engines": [e]})
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setattr(chromium, "platform_supported", lambda system=None: True)
    monkeypatch.setattr(engines, "enabled", lambda: True)
    monkeypatch.setattr(engine_fetch, "check_signatures", lambda d, team=None: None)
    assert engine_fetch.start_if_needed()
    engine_fetch._thread.join(10)
    assert engine_fetch.state() == {"state": engine_fetch.READY, "id": "cef150-codecs"}
    assert not engine_fetch.start_if_needed()


def test_background_failure_says_why(home, server, monkeypatch):
    e = _entry(server, _archive(), sha256="0" * 64)
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": "139.0.1", "cef_sha1": {"arm64": "x"}, "engines": [e]})
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setattr(chromium, "platform_supported", lambda system=None: True)
    monkeypatch.setattr(engines, "enabled", lambda: True)
    assert engine_fetch.start_if_needed()
    engine_fetch._thread.join(10)
    st = engine_fetch.state()
    assert st["state"] == engine_fetch.FAILED and "damaged" in st["error"] and st["offline"] is False
    # Try again: the same failure, told again (the server still serves it)
    e["sha256"] = hashlib.sha256(server.body).hexdigest()
    monkeypatch.setattr(engine_fetch, "check_signatures", lambda d, team=None: None)
    assert engine_fetch.retry()
    engine_fetch._thread.join(10)
    assert engine_fetch.state()["state"] == engine_fetch.READY


def test_a_ready_store_engine_waits_for_a_restart_until_started(home, server, monkeypatch):
    """Downloaded in this run: its windows are WebKit, so Settings / a browser
    tab offer the D1749 restart; a process that started the engine does not."""
    import sys
    import types

    from fused_render.shell import prefs

    e = _entry(server, _archive())
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": "139.0.1", "cef_sha1": {"arm64": "x"}, "engines": [e]})
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setattr(engines, "enabled", lambda: True)
    fake = types.ModuleType("fused_render.chromium.mac")
    fake.started = lambda: False
    monkeypatch.setitem(sys.modules, "fused_render.chromium.mac", fake)
    assert not engine_fetch.waiting_for_restart()
    engine_fetch.fetch(e, verify_signature=lambda d: None)
    assert engine_fetch.waiting_for_restart()
    assert prefs._engine_download_state()["restart"] is True
    fake.started = lambda: True
    assert not engine_fetch.waiting_for_restart()
    monkeypatch.setattr(engines, "enabled", lambda: False)
    assert prefs._engine_download_state() is None
