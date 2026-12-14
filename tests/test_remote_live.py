"""Folders no index covers, listed live by the Fused server, and `fd://`
addresses (the team's Fused storage) taken for the `s3://` ones they stand
for. The Fused server is stubbed at `remote_buckets.list_live` / `fd_root`
(and at the shim for `_fused_list`'s own filtering)."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render import remote_access, remote_buckets
from fused_render.remote_access import RemoteError

import _s3_dev_index

FUSED = {"X-Fused": "1"}
_REAL_LIST_LIVE = remote_buckets.list_live
LIVE = [{"key": "team/a/", "name": "a", "is_dir": True, "size": None, "mtime": None},
        {"key": "team/b.csv", "name": "b.csv", "is_dir": False, "size": 5, "mtime": 1.0e9},
        {"key": "team/c.csv", "name": "c.csv", "is_dir": False, "size": 6, "mtime": None}]


@pytest.fixture(autouse=True)
def _signed_in(tmp_path, monkeypatch):
    """Signed in, with one index over `fused-asset` only; `acme-team` has none."""
    pytest.importorskip("duckdb")
    from fused_render.server.routers import remote_index

    _s3_dev_index.install(tmp_path, monkeypatch)
    # This router holds its own reference to the flag reader.
    monkeypatch.setattr(remote_index, "canvases_enabled", lambda: True)
    asked = []

    def list_live(bucket, prefix):
        asked.append((bucket, prefix))
        if bucket != "acme-team":
            raise remote_buckets.GatewayError("not listable")
        return ([e for e in LIVE if e["key"].startswith(prefix)] if prefix == "team/" else []), False

    monkeypatch.setattr(remote_buckets, "list_live", list_live)
    monkeypatch.setattr(remote_buckets, "fd_root", lambda: "s3://acme-team/")
    return asked


def _client():
    from fused_render.server.routers import remote, remote_index

    app = FastAPI()
    app.include_router(remote.router)
    app.include_router(remote_index.router)
    return TestClient(app)


def test_fd_address_is_its_s3_one():
    assert remote_access.resolve_address("fd://team/b.csv") == ("acme-team", "team/b.csv")
    assert remote_access.resolve_address("fd://") == ("acme-team", "")
    assert remote_access.resolve_address("s3://fused-asset/x") == ("fused-asset", "x")


def test_list_route_pages_a_live_folder(monkeypatch):
    from fused_render.server.routers import remote

    monkeypatch.setattr(remote, "LIVE_PAGE", 2)
    c = _client()
    r = c.get("/api/remote/list", params={"url": "fd://team/"}).json()
    assert r["live"] is True and r["url"] == "s3://acme-team/team/"
    assert [e["name"] for e in r["entries"]] == ["a", "b.csv"] and r["cursor"] == "2"
    r = c.get("/api/remote/list", params={"url": "s3://acme-team/team/", "cursor": "2"}).json()
    assert [e["name"] for e in r["entries"]] == ["c.csv"] and r["cursor"] is None
    bad = c.get("/api/remote/list", params={"url": "s3://acme-team/team/", "cursor": "x"})
    assert bad.json()["code"] == "bad_url"


def test_a_folder_the_server_will_not_list_or_that_is_empty():
    c = _client()
    r = c.get("/api/remote/list", params={"url": "s3://other-bucket/x/"})
    assert (r.status_code, r.json()["code"]) == (400, "unsupported_bucket")
    r = c.get("/api/remote/list", params={"url": "s3://acme-team/nothing/"})
    assert (r.status_code, r.json()["code"]) == (404, "not_found")


def test_stat_finds_a_live_folder_with_or_without_its_slash(monkeypatch):
    def head(bucket, key):
        raise RemoteError("not_found", "no such object")

    monkeypatch.setattr(remote_access, "head", head)
    c = _client()
    for url in ("s3://acme-team/team/", "s3://acme-team/team", "fd://team"):
        st = c.get("/api/remote/stat", params={"url": url}).json()
        assert (st["kind"], st["url"]) == ("dir", "s3://acme-team/team/"), url
    r = c.get("/api/remote/stat", params={"url": "s3://acme-team/nothing"})
    assert r.json()["code"] == "not_found"


def test_search_path_lists_live_and_refuses_a_summary():
    c = _client()
    r = c.get("/api/remote-index/search", params={"path": "fd://team/", "limit": 2},
              headers=FUSED).json()
    assert r.get("live") is True and r["mode"] == "list" and r["truncated"] is True, r
    assert [h["url"] for h in r["hits"]] == ["s3://acme-team/team/a/", "s3://acme-team/team/b.csv"]
    assert r["hits"][1]["modified"] == "2001-09-09T01:46:40Z"
    r = c.get("/api/remote-index/search", params={"path": "fd://team/", "summary": "1"},
              headers=FUSED)
    assert (r.status_code, r.json()["code"]) == (400, "bad_url")


def test_indexed_folders_still_come_from_the_index(_signed_in):
    c = _client()
    r = c.get("/api/remote/list", params={"url": "s3://fused-asset/"}).json()
    assert "live" not in r and [e["name"] for e in r["entries"]] == ["x.parquet"]
    assert _signed_in == []


def test_fused_list_keeps_only_the_folders_own_children(monkeypatch):
    monkeypatch.setattr(remote_buckets, "_shim", lambda env, op, args: {"entries": [
        {"url": "s3://acme-team/team/a", "is_dir": True, "size": None, "modified": None},
        {"url": "s3://acme-team/team/b.csv", "is_dir": False, "size": 5, "modified": 1.0},
        {"url": "s3://acme-team/team/a/deep.csv", "is_dir": False, "size": 1, "modified": None},
        {"url": "s3://elsewhere/team/x.csv", "is_dir": False, "size": 1, "modified": None},
        {"url": "s3://acme-team/team/", "is_dir": True, "size": None, "modified": None},
    ], "truncated": False})
    entries, truncated = remote_buckets._fused_list("prod", "acme-team", "team/")
    assert [(e["key"], e["is_dir"]) for e in entries] == [("team/a/", True), ("team/b.csv", False)]
    assert truncated is False



def test_a_capped_listing_says_so(monkeypatch):
    monkeypatch.setattr(remote_buckets, "list_live", lambda b, p: (LIVE, True))
    c = _client()
    assert c.get("/api/remote/list", params={"url": "fd://team/"}).json()["capped"] == remote_buckets.LIST_MAX
    r = c.get("/api/remote-index/search", params={"path": "fd://team/"}, headers=FUSED).json()
    assert r["capped"] == remote_buckets.LIST_MAX


def test_list_live_caches_a_refusal_too(monkeypatch):
    calls = []

    class Gw:
        scope = ("prod", "acct")

        def list(self, bucket, prefix):
            calls.append(prefix)
            raise remote_buckets.GatewayError("refused")

    monkeypatch.setattr(remote_buckets, "list_live", _REAL_LIST_LIVE)
    monkeypatch.setattr(remote_buckets, "gateway", lambda: Gw())
    monkeypatch.setattr(remote_buckets, "_list_cache", {})
    for _ in range(3):
        with pytest.raises(remote_buckets.GatewayError):
            remote_buckets.list_live("acme-team", "x/")
    assert calls == ["x/"]
