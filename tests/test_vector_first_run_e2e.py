import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from urllib.parse import quote

import pytest

pytestmark = pytest.mark.skipif(
    os.environ.get("FUSED_RENDER_FIRST_RUN_E2E") != "1",
    reason="FUSED_RENDER_FIRST_RUN_E2E=1 opts in: it downloads the vector template's packages")
sync_playwright = pytest.importorskip("playwright.sync_api").sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIELDS = {"type": "FeatureCollection", "features": [
    {"type": "Feature", "properties": {"id": i},
     "geometry": {"type": "Polygon", "coordinates": [[[i, 0], [i + 1, 0], [i + 1, 1], [i, 0]]]}}
    for i in range(3)]}
STATUS = ("() => { const s = document.getElementById('status');"
          " return s ? [s.textContent, s.className] : ['', '']; }")


def _until(fn, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if value := fn():
            return value
        time.sleep(0.25)
    raise AssertionError(f"not met within {timeout}s")


def test_vector_first_open_on_a_fresh_home_installs_then_draws(tmp_path):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    templates = tmp_path / "templates"
    shutil.copytree(os.path.join(ROOT, "fused_render", "templates"), templates,
                    ignore=shutil.ignore_patterns(".venv", "__pycache__"))
    data = tmp_path / "fields.geojson"
    data.write_text(json.dumps(FIELDS))
    env = {**os.environ, "PYTHONPATH": ROOT, "FUSED_RENDER_HOME": str(tmp_path / "home"),
           "FUSED_RENDER_CORE_TEMPLATES": str(templates), "FUSED_RENDER_ENGINE": "fused"}
    env.pop("FUSED_RENDER_BRANCH", None)
    log = tmp_path / "server.log"
    with open(log, "wb") as out:
        server = subprocess.Popen(
            [sys.executable, "-m", "fused_render.cli", "serve", "--port", str(port),
             "--no-browser", "--start-dir", str(tmp_path)],
            env=env, stdout=out, stderr=subprocess.STDOUT)
    origin = f"http://127.0.0.1:{port}"

    def up():
        assert server.poll() is None, log.read_text(errors="replace")[-2000:]
        try:
            return urllib.request.urlopen(origin + "/api/config", timeout=2).status == 200
        except OSError:
            return False

    try:
        _until(up, 60)
        seen, installs = [], []
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page()
            page.on("request", lambda r: installs.append(r.url) if "/api/env/install" in r.url else None)
            page.goto(origin + "/view" + quote(str(data)))

            def vector_frame():
                page.keyboard.press("Escape")
                return next((f for f in page.frames if "/render" in f.url and "vector" in f.url), None)

            frame = _until(vector_frame, 30)

            def drawn():
                seen.append(frame.evaluate(STATUS))
                assert seen[-1][1] != "err", seen[-1][0]
                return seen[-1][0].startswith("features:")

            _until(drawn, 900)
        assert seen[-1][0] == "features: 3"
        assert installs, "the page never joined the install"
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=15)
