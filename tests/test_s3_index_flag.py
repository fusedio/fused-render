"""The S3 bucket index behind its experimental flag (`prefs.s3_index_enabled`:
Fused Workbench AND "Fused Workbench S3 index").

Real prefs.json in a throwaway home (never the developer's), the real routers
on a bare FastAPI app, and the dev gateway (a local folder standing in for the
server). Off: no sync thread, no manifest call, every route refuses or answers
"nothing", no launcher rows, no S3 lines for a canvas session. On: the same
code path syncs and serves, as it did before the flag existed.
"""
from __future__ import annotations

import datetime as dt
import json

import pytest

pa = pytest.importorskip("pyarrow")
pq = pytest.importorskip("pyarrow.parquet")
pytest.importorskip("duckdb")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from fused_render import remote_buckets, remote_index  # noqa: E402

FUSED = {"X-Fused": "1"}
OBJ = "s3://demo-bucket/data/a.parquet"


def _write_prefs(home, **values):
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps(values), encoding="utf-8")


@pytest.fixture()
def home(tmp_path, monkeypatch):
    """A throwaway home and a dev gateway holding one indexed bucket."""
    home = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(home))
    dev = tmp_path / "dev"
    (dev / "whole").mkdir(parents=True)
    when = dt.datetime(2026, 11, 3, 17, 37, tzinfo=dt.timezone.utc)
    pq.write_table(pa.table({
        "key": ["data/a.parquet"], "size": [100],
        "last_modified": pa.array([when], pa.timestamp("ms", tz="UTC")),
        "ver": [1], "deleted": [False],
    }), dev / "whole" / "live.parquet")
    (dev / "manifest.json").write_text(json.dumps({"indexes": [
        {"id": "whole", "bucket": "demo-bucket", "prefix": "", "is_public": True, "version": 1}]}))
    monkeypatch.setenv(remote_buckets.ENV_DEV, str(dev))
    monkeypatch.setattr(remote_buckets, "_cache", None)
    monkeypatch.setattr(remote_buckets, "_thread", None)
    return home


def _client():
    from fused_render.server.routers import remote as remote_router
    from fused_render.server.routers import remote_index as remote_index_router

    app = FastAPI()
    app.include_router(remote_router.router)
    app.include_router(remote_index_router.router)
    return TestClient(app)


def _boom(*a, **k):
    raise AssertionError("the S3 index is off: nothing may sync, sign, search or start")


@pytest.mark.parametrize("workbench", [True, False])
def test_off_does_no_work_and_every_route_refuses(home, monkeypatch, workbench):
    from fused_render import canvases, launcher
    from fused_render.shell import prefs

    # Workbench on with the flag missing (the default), or the flag on with
    # Workbench off: either way the feature is off.
    _write_prefs(home, canvases_enabled=workbench, s3_index_enabled=not workbench)
    assert prefs.s3_index_enabled() is False
    monkeypatch.setattr(remote_buckets.DevGateway, "manifest", _boom)
    monkeypatch.setattr(remote_buckets, "gateway", _boom)
    monkeypatch.setattr(remote_index, "rank", _boom)

    # The sync: no pass, no thread, by every door.
    remote_buckets.sync_pass()
    remote_buckets.start("test")
    remote_buckets.kick()
    remote_buckets.nudge()
    remote_index.retry_if_needed()
    assert remote_buckets._thread is None

    c = _client()
    for r in (c.get("/api/remote/buckets"),
              c.get("/api/remote/stat", params={"url": OBJ}),
              c.get("/api/remote/list", params={"url": "s3://demo-bucket/data/"}),
              c.post("/api/remote/sign", json={"url": OBJ}, headers=FUSED),
              c.post("/api/remote/fetch", json={"url": OBJ}, headers=FUSED),
              c.get("/api/remote/read", params={"url": OBJ}, headers=FUSED),
              c.get("/api/remote-index/search", params={"q": "a"}, headers=FUSED),
              c.post("/api/remote-index/sync", headers=FUSED)):
        assert r.status_code == 403, r.request.url
        assert r.json()["code"] == "disabled"
        # The message names the switch that is off.
        assert ("Fused Workbench in Preferences" if not workbench else "S3 index") in r.json()["error"]
    assert c.get("/api/remote-index/status").json()["enabled"] is False
    assert c.get("/api/remote-index/rank", params={"q": "a"}).json()["ready"] is False
    exists = c.post("/api/remote/exists", json={"urls": [OBJ]}, headers=FUSED)
    assert exists.status_code == 200
    assert exists.json() == {"results": {OBJ: {"exists": False, "is_dir": False}}}

    # The launcher offers no S3 row, and a canvas session is told of no S3 tools.
    assert launcher.remote_results("a") == []
    md = canvases._clone_claude_md("alpha")
    assert "s3_search" not in md and "workbench:s3-files" not in md


def test_on_syncs_and_serves_as_before(home, monkeypatch):
    from fused_render import canvases
    from fused_render.shell import prefs

    _write_prefs(home, canvases_enabled=True, s3_index_enabled=True)
    assert prefs.s3_index_enabled() is True
    # The request paths nudge the sync thread; it is not started here (the
    # pass below runs in this thread instead).
    starts = []
    monkeypatch.setattr(remote_buckets, "start", lambda reason="startup": starts.append(reason))
    remote_buckets.sync_pass()
    assert all(remote_index.open_store(ix) for ix in remote_buckets.indexes())

    c = _client()
    buckets = c.get("/api/remote/buckets").json()
    assert [b["bucket"] for b in buckets["buckets"]] == ["demo-bucket"]
    assert buckets["buckets"][0]["state"] == "ready"
    assert starts  # the route still nudges the sync
    listing = c.get("/api/remote/list", params={"url": "s3://demo-bucket/data/"}).json()
    assert [e["url"] for e in listing["entries"]] == [OBJ]
    exists = c.post("/api/remote/exists", json={"urls": [OBJ]}, headers=FUSED).json()
    assert exists["results"][OBJ] == {"exists": True, "is_dir": False}
    found = c.get("/api/remote-index/search", params={"q": "a.parquet"}, headers=FUSED).json()
    assert OBJ in [h["url"] for h in found["hits"]]
    assert canvases._clone_claude_md("alpha") == canvases._CLONE_CLAUDE_MD.format(name="alpha")
