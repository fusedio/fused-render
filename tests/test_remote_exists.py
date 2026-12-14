"""`POST /api/remote/exists` and `remote_index.exists_many` — which `s3://`
addresses the local bucket indexes hold, for the chat's S3 links.

The stores are built for real by `remote_buckets.sync_pass` through the dev
gateway (a local folder standing in for the server), in a throwaway home.
Nothing here may reach S3 or the Fused server: the answer comes from the
stores on disk alone.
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
WHOLE = ["data/a.parquet", "data/deep/b.csv", "it's here (1).csv", "x.zip", "x.zip/inner.txt"]
UNDER = ["team/one/c.tif"]


def _live(path, keys):
    when = dt.datetime(2026, 11, 3, 17, 37, tzinfo=dt.timezone.utc)
    n = len(keys)
    pq.write_table(pa.table({
        "key": sorted(keys),
        "size": [100 + i for i in range(n)],
        "last_modified": pa.array([when] * n, pa.timestamp("ms", tz="UTC")),
        "ver": [1] * n,
        "deleted": [False] * n,
    }), path)


@pytest.fixture()
def stores(tmp_path, monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    dev = tmp_path / "dev"
    rows = [
        {"id": "whole", "bucket": "demo-bucket", "prefix": "", "is_public": True, "version": 1},
        {"id": "under", "bucket": "other-bucket", "prefix": "team/", "is_public": False,
         "version": 1},
    ]
    for r, keys in zip(rows, (WHOLE, UNDER)):
        (dev / r["id"]).mkdir(parents=True)
        _live(dev / r["id"] / "live.parquet", keys)
    (dev / "manifest.json").write_text(json.dumps({"indexes": rows}))
    monkeypatch.setenv(remote_buckets.ENV_DEV, str(dev))
    monkeypatch.setattr(remote_buckets, "_cache", None)
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    remote_buckets.sync_pass()
    assert all(remote_index.open_store(ix) for ix in remote_buckets.indexes())

    # From here on, a request path must not sync, sign, or touch the network.
    def boom(*a, **k):
        raise AssertionError("the exists check must answer from the local stores alone")

    monkeypatch.setattr(remote_buckets, "nudge", boom)
    monkeypatch.setattr(remote_buckets, "sign", boom)
    monkeypatch.setattr(remote_buckets.DevGateway, "manifest", boom)
    from fused_render import remote_access

    monkeypatch.setattr(remote_access, "head", boom)


def _client():
    from fused_render.server.routers import remote as remote_router

    app = FastAPI()
    app.include_router(remote_router.router)
    return TestClient(app)


def _ask(urls, headers=FUSED):
    return _client().post("/api/remote/exists", json={"urls": urls}, headers=headers)


def test_exists_many_answers_a_batch_in_one_pass(stores):
    ix = remote_buckets.resolve("demo-bucket", "")
    files, dirs = remote_index.exists_many(
        ix, {"data/a.parquet", "data/missing.csv", "x.zip", "data/"},
        {"", "data/", "data/deep/", "nope/", "x.zip/"})
    # A key ending in "/" is never a file.
    assert files == {"data/a.parquet", "x.zip"}
    assert dirs == {"", "data/", "data/deep/", "x.zip/"}


def test_route_files_folders_and_bucket_roots(stores):
    urls = [
        "s3://demo-bucket/data/a.parquet",
        "s3://demo-bucket/data/deep/",
        "s3://demo-bucket/data/deep",
        "s3://demo-bucket/",
        "s3://demo-bucket",
        "s3://demo-bucket/it's here (1).csv",
        # Both an object and a prefix: the file wins, as the explorer's stat has it.
        "s3://demo-bucket/x.zip",
        "s3://demo-bucket/x.zip/",
        # Indexed only under a prefix: that prefix, its files, and the
        # folders leading down to it.
        "s3://other-bucket/team/one/c.tif",
        "s3://other-bucket/team/one",
        "s3://other-bucket/",
    ]
    r = _ask(urls)
    assert r.status_code == 200
    res = r.json()["results"]
    assert set(res) == set(urls)
    dirs = {u for u, v in res.items() if v == {"exists": True, "is_dir": True}}
    files = {u for u, v in res.items() if v == {"exists": True, "is_dir": False}}
    assert files == {"s3://demo-bucket/data/a.parquet", "s3://demo-bucket/it's here (1).csv",
                     "s3://demo-bucket/x.zip", "s3://other-bucket/team/one/c.tif"}
    assert dirs == set(urls) - files


def test_route_anything_else_does_not_exist(stores):
    urls = [
        "s3://demo-bucket/data/a.parquet.",       # trailing punctuation is not the key
        "s3://demo-bucket/data/a",                # a prefix of a name is not a folder
        "s3://demo-bucket/data/a.parquet/",       # a file is not a folder
        "s3://demo-bucket/nope/",
        "s3://unindexed-bucket/data/",            # a folder no index covers
        "s3://demo-bucket/data/../data/a.parquet",
        "s3://Not_A_Bucket/a.parquet",
        "https://example.com/data/a.parquet",
        "s3://",
        "",
    ]
    res = _ask(urls).json()["results"]
    assert res == {u: {"exists": False, "is_dir": False} for u in urls}


def test_route_a_file_no_index_covers_is_assumed(stores):
    """A file anywhere opens while signed in, so one no index covers (another
    bucket, or outside an indexed prefix) links unconfirmed: `assumed`."""
    urls = ["s3://other-bucket/elsewhere/x.csv", "s3://unindexed-bucket/data/a.parquet"]
    res = _ask(urls).json()["results"]
    assert res == {u: {"exists": True, "is_dir": False, "assumed": True} for u in urls}


def test_route_off_or_signed_out_is_does_not_exist(stores, monkeypatch):
    from fused_render.shell import prefs

    url = "s3://demo-bucket/data/a.parquet"
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    r = _ask([url])
    assert r.status_code == 200 and r.json() == {"results": {url: {"exists": False, "is_dir": False}}}
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    monkeypatch.setattr(remote_buckets, "gateway", lambda: None)
    assert _ask([url]).json()["results"][url]["exists"] is False


def test_route_shape_guard_and_cap(stores):
    from fused_render.server.routers import remote as remote_router

    assert _ask(["s3://demo-bucket/"], headers={}).status_code == 403
    c = _client()
    for body in ({"urls": "s3://demo-bucket/"}, {"urls": ["s3://demo-bucket/", 3]}, {}, []):
        r = c.post("/api/remote/exists", json=body, headers=FUSED)
        assert r.status_code == 400 and r.json()["code"] == "bad_url"
    over = [f"s3://demo-bucket/k{i}" for i in range(remote_router.EXISTS_MAX + 1)]
    assert _ask(over).status_code == 400
    # Duplicates count once toward the cap.
    assert _ask(over[:1] * (remote_router.EXISTS_MAX + 5)).status_code == 200


def test_route_one_index_per_batch(stores, monkeypatch):
    calls = []
    real = remote_index.exists_many
    monkeypatch.setattr(remote_index, "exists_many",
                        lambda ix, f, d: calls.append(ix.id) or real(ix, f, d))
    _ask([f"s3://demo-bucket/data/k{i}.csv" for i in range(50)] + ["s3://other-bucket/team/"])
    assert sorted(calls) == ["under", "whole"]
