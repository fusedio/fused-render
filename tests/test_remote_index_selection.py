"""Which S3 bucket indexes are kept on this machine: prefs
`remote_index_selected` (per gateway scope), the onboarding hold, and what
the routes and the search say about an index with no copy here.

The stores are built for real by `remote_buckets.sync_pass` through the dev
gateway (a local folder standing in for the server), in a throwaway home with
its own prefs.json. No thread is started (`kick`/`nudge`/`start` stubbed) and
nothing reaches S3 or the Fused server.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import threading

import pytest

pa = pytest.importorskip("pyarrow")
pq = pytest.importorskip("pyarrow.parquet")
pytest.importorskip("duckdb")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from fused_render import remote_buckets, remote_index  # noqa: E402
from fused_render.shell import onboarding, prefs, storage  # noqa: E402

FUSED = {"X-Fused": "1"}
SNAP_A = {"version": 1, "rows": 2, "bytes": 4321}
SCOPE = remote_buckets.scope_key(remote_buckets.DevGateway.scope)


def _live(path, keys):
    when = dt.datetime(2026, 12, 1, 9, 0, tzinfo=dt.timezone.utc)
    n = len(keys)
    pq.write_table(pa.table({
        "key": sorted(keys),
        "size": [10 + i for i in range(n)],
        "last_modified": pa.array([when] * n, pa.timestamp("ms", tz="UTC")),
        "ver": [1] * n,
        "deleted": [False] * n,
    }), path)


def _write_prefs(**values):
    with prefs._PREFS_LOCK:
        data = prefs.read_prefs()
        data.update(values)
        storage.write_json(prefs._path(), data)


def _sel(fn):
    """Edit the dev scope's selection directly."""
    return prefs.edit_remote_index_selected(SCOPE, fn)


@pytest.fixture()
def dev(tmp_path, monkeypatch):
    """Two indexes: `a` whose manifest row carries the server's `snapshot`,
    `b` whose row predates it (the dev gateway makes one up)."""
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv(onboarding.FORCE_ENV, raising=False)
    d = tmp_path / "dev"
    rows = [
        {"id": "a", "bucket": "alpha-bucket", "prefix": "", "is_public": True, "version": 1,
         "objects": 2, "snapshot": SNAP_A},
        {"id": "b", "bucket": "beta-bucket", "prefix": "team/", "is_public": False,
         "version": 1, "objects": 1},
    ]
    for r, keys in zip(rows, (["data/one.csv", "data/two.csv"], ["team/one.tif"])):
        (d / r["id"]).mkdir(parents=True)
        _live(d / r["id"] / "live.parquet", keys)
    (d / "manifest.json").write_text(json.dumps({"indexes": rows}))
    monkeypatch.setenv(remote_buckets.ENV_DEV, str(d))
    monkeypatch.setattr(remote_buckets, "_cache", None)
    monkeypatch.setattr(remote_buckets, "_queued", set())
    monkeypatch.setattr(remote_buckets, "_undeleted", set())
    # The routers bind `canvases_enabled` by name: the real pref, not a patch.
    _write_prefs(canvases_enabled=True)
    kicks = []
    monkeypatch.setattr(remote_buckets, "kick", lambda: kicks.append(1))
    monkeypatch.setattr(remote_buckets, "nudge", lambda: None)
    monkeypatch.setattr(remote_buckets, "start", lambda reason="": None)
    return {"dir": d, "kicks": kicks}


def _add_index(d, ident, bucket, keys):
    (d / ident).mkdir()
    _live(d / ident / "live.parquet", keys)
    data = json.loads((d / "manifest.json").read_text())
    data["indexes"].append({"id": ident, "bucket": bucket, "prefix": "", "is_public": True,
                            "version": 1, "objects": len(keys)})
    (d / "manifest.json").write_text(json.dumps(data))


def _client():
    from fused_render.server.routers import remote as remote_router
    from fused_render.server.routers import remote_index as remote_index_router

    app = FastAPI()
    app.include_router(remote_router.router)
    app.include_router(remote_index_router.router)
    return TestClient(app)


def _stores():
    return {ix.id for ix in remote_buckets.indexes() if remote_index.open_store(ix) is not None}


def _rows():
    return {r["id"]: r for r in remote_buckets.status()["indexes"]}


def _record(**fields):
    _write_prefs(onboarding={"version": onboarding.VERSION, **fields})


def _workbench_first_run():
    _record(track="workbench", opened_at=1.0)


def _track_syncs(monkeypatch):
    synced = []
    real = remote_buckets._sync_one
    monkeypatch.setattr(remote_buckets, "_sync_one",
                        lambda gw, e, ix, **k: synced.append(ix.id) or real(gw, e, ix, **k))
    return synced


# --- manifest ------------------------------------------------------------------


def test_clean_entry_keeps_snapshot_and_round_trips():
    raw = {"index_id": "a", "bucket_name": "b", "prefix": "p", "version": 3,
           "snapshot": {"version": 3, "rows": 10, "bytes": 999}}
    clean = remote_buckets._clean_entry(raw)
    assert clean["snapshot"] == {"version": 3, "rows": 10, "bytes": 999}
    # The cached manifest.json holds cleaned rows: cleaning one again is a no-op.
    assert remote_buckets._clean_entry(clean) == clean
    # A row from before the field (an old cache, a server without it) loads.
    assert remote_buckets._clean_entry({"id": "a", "bucket": "b"})["snapshot"] is None
    odd = remote_buckets._clean_entry({"id": "a", "bucket": "b",
                                       "snapshot": {"rows": True, "bytes": "9"}})
    assert odd["snapshot"] == {"version": None, "rows": None, "bytes": None}


def test_snapshot_survives_the_cached_manifest(dev):
    remote_buckets.sync_pass()
    remote_buckets._cache = None  # force the read back from disk
    by_id = {e["id"]: e for e in remote_buckets._entries()}
    assert by_id["a"]["snapshot"] == SNAP_A
    live_b = dev["dir"] / "b" / "live.parquet"
    assert by_id["b"]["snapshot"] == {"version": 1, "rows": 1, "bytes": live_b.stat().st_size}


# --- default: everything --------------------------------------------------------


def test_unset_selection_syncs_every_index(dev):
    remote_buckets.sync_pass()
    assert _stores() == {"a", "b"}
    body = _client().get("/api/remote/buckets").json()
    assert body["selection"] == "all" and body["held"] is False and body["state"] == "ready"
    rows = {b["id"]: b for b in body["buckets"]}
    assert rows["a"]["selected"] and rows["b"]["selected"]
    assert (rows["a"]["download_bytes"], rows["a"]["download_rows"]) == (4321, 2)
    assert rows["b"]["download_rows"] == 1


# --- custom selection ------------------------------------------------------------


def test_unselected_index_is_not_updated_and_keeps_its_store(dev, monkeypatch):
    remote_buckets.sync_pass()
    r = _client().post("/api/remote-index/select", json={"ids": ["a", "nope"]}, headers=FUSED)
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert remote_buckets.selection() == ["a"]  # the unknown id is dropped
    assert dev["kicks"]
    synced = _track_syncs(monkeypatch)
    remote_buckets.sync_pass()
    assert synced == ["a"]
    assert _stores() == {"a", "b"}  # left out is not deleted
    rows = _rows()
    assert rows["b"]["selected"] is False and rows["b"]["state"] == "ready"
    assert remote_buckets.status()["selection"] == "custom"


def test_gone_from_manifest_still_deletes(dev):
    remote_buckets.sync_pass()
    _sel(lambda _c: ["a"])
    data = json.loads((dev["dir"] / "manifest.json").read_text())
    data["indexes"] = [r for r in data["indexes"] if r["id"] != "b"]
    (dev["dir"] / "manifest.json").write_text(json.dumps(data))
    store_b = os.path.join(remote_buckets.base_dir(remote_buckets.DevGateway.scope), "b")
    assert os.path.isdir(store_b)
    remote_buckets.sync_pass()
    assert not os.path.exists(store_b)


def test_nothing_selected_is_ready_and_not_searched(dev):
    _sel(lambda _c: [])
    remote_buckets.sync_pass()
    assert _stores() == set()
    st = remote_buckets.status()
    assert {r["state"] for r in st["indexes"]} == {"absent"}
    assert not any(r["selected"] or r["syncing"] for r in st["indexes"])
    # Nothing is on its way, so nothing reads as loading.
    assert st["state"] == "ready" and st["rows"] == 0
    assert remote_index.rank("one", 10, True) == {"ready": True, "hits": [], "total": 0,
                                                  "truncated": False}
    c = _client()
    r = c.get("/api/remote-index/search", params={"q": "one"}, headers=FUSED)
    assert r.status_code == 200 and r.json()["hits"] == []
    assert set(r.json()["not_searched"]) == {"s3://alpha-bucket/", "s3://beta-bucket/team/"}
    r = c.get("/api/remote-index/search", params={"path": "s3://alpha-bucket/data/"},
              headers=FUSED)
    assert r.status_code == 409 and r.json()["code"] == "index_not_downloaded"
    # The explorer keeps its code (its retry is bounded) with an honest message.
    r = c.get("/api/remote/list", params={"url": "s3://alpha-bucket/data/"})
    assert r.status_code == 503 and "not on this machine" in r.json()["error"]


def test_selected_but_not_yet_downloaded_still_reads_not_ready(dev):
    _sel(lambda _c: [])
    remote_buckets.sync_pass()  # manifest cached, nothing downloaded
    assert remote_index.rank("one", 10, True)["ready"] is True
    _sel(lambda _c: ["a"])
    # `a` is on its way (the next pass downloads it): not ready, not "nothing".
    assert remote_index.rank("one", 10, True)["ready"] is False


# --- buckets with no copy still list, and scope a search -------------------------------


def test_bucket_list_comes_from_the_manifest(dev):
    _sel(lambda _c: ["a"])
    remote_buckets.sync_pass()
    assert _stores() == {"a"}
    urls = {h["url"] for h in remote_index.rank("s3://", 10, True)["hits"]}
    assert urls == {"s3://alpha-bucket/", "s3://beta-bucket/"}
    assert [h["url"] for h in remote_index.rank("beta", 10, True)["hits"]] == ["s3://beta-bucket/"]
    # Scoped into the bucket with no copy: said so, never searched literally
    # across the others (alpha-bucket holds "one.csv" files).
    out = remote_index.rank("beta-bucket/one", 10, True)
    assert out["ready"] is True and out["hits"] == []
    assert out["not_downloaded"] == ["s3://beta-bucket/team/"]
    r = _client().get("/api/remote-index/search", params={"q": "s3://beta-bucket/one"},
                      headers=FUSED)
    assert r.status_code == 409 and r.json()["code"] == "index_not_downloaded"
    # A downloaded bucket still searches.
    hits = remote_index.rank("alpha-bucket/one", 10, True)["hits"]
    assert [h["url"] for h in hits] == ["s3://alpha-bucket/data/one.csv"]


# --- the onboarding hold -----------------------------------------------------------


def test_hold_fetches_no_first_copy_until_a_pick(dev):
    _workbench_first_run()
    assert remote_buckets.pick_offer() is None  # not fetched yet: wait, not n/a
    remote_buckets.sync_pass()
    assert _stores() == set()
    body = _client().get("/api/remote/buckets").json()
    assert body["held"] is True and body["selection"] == "all"
    # No copy, held: not selected (the s3:// page offers Sync), not loading.
    assert {b["id"]: (b["state"], b["selected"]) for b in body["buckets"]} == {
        "a": ("absent", False), "b": ("absent", False)}
    assert {b["id"]: b["download_bytes"] for b in body["buckets"]}["a"] == 4321
    assert body["state"] == "ready"
    r = _client().get("/api/remote-index/search", params={"path": "s3://alpha-bucket/"},
                      headers=FUSED)
    assert r.status_code == 409 and r.json()["code"] == "index_not_downloaded"
    assert remote_buckets.pick_offer() == 2

    r = _client().post("/api/remote-index/select", json={"ids": ["b"]}, headers=FUSED)
    assert r.status_code == 200
    assert remote_buckets.held() is False
    remote_buckets.sync_pass()
    assert _stores() == {"b"}


def test_hold_keeps_existing_copies_updating(dev, monkeypatch):
    remote_buckets.sync_pass()  # a and b are here
    _add_index(dev["dir"], "c", "gamma-bucket", ["k/one.txt"])
    _workbench_first_run()
    assert remote_buckets.held() is True
    synced = _track_syncs(monkeypatch)
    remote_buckets.sync_pass()
    assert synced == ["a", "b"]  # c is a first copy: held
    rows = _rows()
    assert rows["a"]["selected"] and rows["b"]["selected"]
    assert (rows["c"]["selected"], rows["c"]["state"]) == (False, "absent")
    # Sync on the held one keeps the copies already here, and ends the hold.
    assert _client().post("/api/remote-index/sync", json={"id": "c"},
                          headers=FUSED).json() == {"ok": True}
    assert remote_buckets.selection() == ["a", "b", "c"]
    assert remote_buckets.held() is False


@pytest.mark.parametrize("record, holds", [
    ({"track": "workbench", "opened_at": 1.0}, True),
    # Workbench switched on before the track write landed: an opened,
    # unanswered wizard holds too.
    ({"opened_at": 1.0}, True),
    ({}, False),                                            # never opened
    ({"track": "local", "opened_at": 1.0}, False),
    ({"track": "workbench", "opened_at": 1.0, "completed_at": 2.0}, False),
    ({"track": "workbench", "opened_at": 1.0, "dismissed_at": 2.0}, False),
    ({"opened_at": 1.0, "completed_at": 2.0}, False),       # finished, no track
])
def test_hold_rule(dev, record, holds):
    _record(**record)
    assert remote_buckets.held() is holds


def test_legacy_single_wizard_record_never_holds(dev):
    _write_prefs(onboarding={"version": 1, "opened_at": 1.0})  # reads as local
    assert remote_buckets.held() is False


def test_hold_ends_when_onboarding_is_done(dev):
    _workbench_first_run()
    assert remote_buckets.held() is True
    onboarding._write({"dismissed_at": 2.0})
    assert remote_buckets.held() is False
    remote_buckets.sync_pass()
    assert _stores() == {"a", "b"}


# --- per scope ------------------------------------------------------------------------


def test_selection_is_per_scope(dev):
    _write_prefs(remote_index_selected={"hosted/someone": ["zzz"]})
    assert remote_buckets.selection() is None  # this scope: all
    remote_buckets.sync_pass()
    _client().post("/api/remote-index/select", json={"ids": ["a"]}, headers=FUSED)
    stored = prefs.read_prefs()["remote_index_selected"]
    assert stored == {"hosted/someone": ["zzz"], SCOPE: ["a"]}
    _client().post("/api/remote-index/sync", json={"id": "b"}, headers=FUSED)
    stored = prefs.read_prefs()["remote_index_selected"]
    assert stored == {"hosted/someone": ["zzz"], SCOPE: ["a", "b"]}


def test_legacy_plain_list_reads_unset(dev):
    _write_prefs(remote_index_selected=["a"])
    assert remote_buckets.selection() is None
    _sel(lambda _c: ["b"])
    assert prefs.read_prefs()["remote_index_selected"] == {SCOPE: ["b"]}


# --- POST /sync {id} ------------------------------------------------------------------


def test_sync_with_id_adds_it_to_a_custom_selection(dev):
    remote_buckets.sync_pass()
    c = _client()
    _sel(lambda _c: ["a"])
    assert c.post("/api/remote-index/sync", json={"id": "b"}, headers=FUSED).json() == {"ok": True}
    assert remote_buckets.selection() == ["a", "b"]
    # Already there: nothing changes.
    c.post("/api/remote-index/sync", json={"id": "a"}, headers=FUSED)
    assert remote_buckets.selection() == ["a", "b"]


def test_sync_with_id_is_selected_and_syncing_on_the_next_read(dev):
    """The s3:// page re-reads the list right after its sync button: the row
    must already be selected and on its way, before any pass has run."""
    _sel(lambda _c: [])
    remote_buckets.sync_pass()
    c = _client()
    assert c.post("/api/remote-index/sync", json={"id": "b"}, headers=FUSED).json() == {"ok": True}
    assert remote_buckets.selection() == ["b"]
    row = {b["id"]: b for b in c.get("/api/remote/buckets").json()["buckets"]}["b"]
    assert row["selected"] is True and row["syncing"] is True and row["state"] == "fetching"
    remote_buckets.sync_pass()
    row = {b["id"]: b for b in c.get("/api/remote/buckets").json()["buckets"]}["b"]
    assert row["state"] == "ready" and row["syncing"] is False


def test_select_marks_only_indexes_with_no_copy(dev):
    _sel(lambda _c: ["a"])
    remote_buckets.sync_pass()
    assert _stores() == {"a"}
    remote_buckets.select(["a", "b"])
    assert remote_buckets._queued == {"b"}
    rows = _rows()
    assert (rows["a"]["state"], rows["a"]["syncing"]) == ("ready", False)
    assert (rows["b"]["state"], rows["b"]["syncing"]) == ("fetching", True)


def test_queued_mark_clears_even_when_the_pass_does_nothing(dev):
    _sel(lambda _c: [])
    remote_buckets.sync_pass()
    remote_buckets.want("a")
    assert remote_buckets._queued == {"a"}
    _write_prefs(canvases_enabled=False)  # the pass returns at once
    remote_buckets.sync_pass()
    assert not remote_buckets._queued


def test_sync_with_id_under_all_writes_nothing_when_not_held(dev):
    remote_buckets.sync_pass()
    assert _client().post("/api/remote-index/sync", json={"id": "a"},
                          headers=FUSED).status_code == 200
    assert remote_buckets.selection() is None


def test_sync_body_shapes(dev):
    remote_buckets.sync_pass()
    c = _client()
    before = len(dev["kicks"])
    assert c.post("/api/remote-index/sync", headers=FUSED).json() == {"ok": True}
    assert c.post("/api/remote-index/sync", json={}, headers=FUSED).json() == {"ok": True}
    assert len(dev["kicks"]) == before + 2
    assert c.post("/api/remote-index/sync", json={"id": "zzz"}, headers=FUSED).status_code == 404
    for bad in ({"id": 3}, [1], "x"):
        r = c.post("/api/remote-index/sync", json=bad, headers=FUSED)
        assert r.status_code == 400 and r.json()["code"] == "bad_url"
    assert c.post("/api/remote-index/sync", content=b"{nope", headers=FUSED).status_code == 400
    assert c.post("/api/remote-index/sync").status_code == 403


def test_select_body_shapes(dev):
    c = _client()
    for bad in ({}, {"ids": "a"}, {"ids": ["a", 1]}, []):
        r = c.post("/api/remote-index/select", json=bad, headers=FUSED)
        assert r.status_code == 400 and r.json()["code"] == "bad_url"
    assert c.post("/api/remote-index/select", json={"ids": []}).status_code == 403
    assert remote_buckets.selection() is None


# --- concurrent writes ------------------------------------------------------------------


def test_concurrent_selection_and_onboarding_writes_lose_nothing(dev):
    _sel(lambda _c: [])
    ids = [f"ix{i}" for i in range(24)]
    start = threading.Barrier(len(ids) * 2)

    def add(ident):
        start.wait()
        _sel(lambda cur: None if ident in cur else [*cur, ident])

    def stage(i):
        start.wait()
        onboarding._write({f"note{i}": i})

    threads = [threading.Thread(target=add, args=(i,)) for i in ids]
    threads += [threading.Thread(target=stage, args=(i,)) for i in range(len(ids))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(remote_buckets.selection()) == sorted(ids)
    state = prefs.read_prefs()["onboarding"]
    assert all(state[f"note{i}"] == i for i in range(len(ids)))


# --- the `indexes` stage ------------------------------------------------------------------


def _observed():
    seen = {}
    onboarding._observe_workbench(lambda sid, status, **meta: seen.__setitem__(sid, (status, meta)))
    return seen["indexes"]


def test_indexes_stage_on_the_workbench_track():
    assert "indexes" in onboarding.STEPS
    assert onboarding.TRACK_STAGES["workbench"] == ("agent", "fda", "about", "signin", "indexes", "canvas")


def test_indexes_stage_observed(dev):
    _workbench_first_run()
    assert _observed()[0] == "pending"  # manifest not fetched yet
    remote_buckets.sync_pass()
    assert _observed() == ("pending", {"available": 2})
    _sel(lambda _c: [])
    assert _observed() == ("complete", {"selected": 0})


def test_indexes_stage_reads_the_current_scope(dev):
    _workbench_first_run()
    remote_buckets.sync_pass()
    _write_prefs(remote_index_selected={"hosted/someone": []})
    assert _observed()[0] == "pending"


def test_indexes_stage_observed_after_onboarding_ended(dev):
    """An install that finished (or dismissed) onboarding with no pick, many
    before the step existed: "all" is the answer, the meter stays whole."""
    for done in ({"completed_at": 5.0}, {"dismissed_at": 5.0}):
        _record(track="workbench", opened_at=1.0, **done)
        assert _observed() == ("complete", {"selected": "all"})
        stages = onboarding.snapshot()["stages"]
        assert stages["indexes"]["status"] == "complete"


def test_indexes_stage_not_applicable(dev, monkeypatch):
    _workbench_first_run()
    monkeypatch.setattr(remote_buckets, "gateway", lambda: None)  # signed out
    assert _observed()[0] == "n/a"


def test_indexes_stage_empty_manifest_is_not_applicable(dev):
    _workbench_first_run()
    (dev["dir"] / "manifest.json").write_text(json.dumps({"indexes": []}))
    remote_buckets.sync_pass()
    assert _observed()[0] == "n/a"


# --- remove ------------------------------------------------------------------------------


def _job_ids():
    from fused_render import jobs

    return {j["id"] for j in jobs.list_jobs()}


def _remove(ident, headers=FUSED):
    return _client().post("/api/remote-index/remove", json={"id": ident}, headers=headers)


def _bucket_rows():
    body = _client().get("/api/remote/buckets").json()
    return body, {b["id"]: b for b in body["buckets"]}


def test_remove_from_all(dev):
    remote_buckets.sync_pass()
    a_dir = next(ix.dir for ix in remote_buckets.indexes() if ix.id == "a")
    assert _remove("a").json() == {"ok": True}
    assert remote_buckets.selection() == ["b"]  # "all" materialised minus a
    assert not os.path.exists(a_dir)
    body, rows = _bucket_rows()
    a = rows["a"]
    assert (a["selected"], a["state"], a["syncing"], a["download_bytes"]) == (False, "absent",
                                                                             False, 4321)
    assert body["rows"] == rows["b"]["rows"] == 1  # totals no longer count it
    assert "sys:remote-index:a" not in _job_ids()
    hits = remote_index.rank("one", 10, True)["hits"]
    assert hits and not any(h["url"].startswith("s3://alpha-bucket/") for h in hits)


def test_remove_from_custom(dev):
    _sel(lambda _c: ["a", "b"])
    remote_buckets.sync_pass()
    _remove("b")
    assert remote_buckets.selection() == ["a"]
    assert _stores() == {"a"}


def test_remove_while_held_keeps_only_copies_here(dev):
    remote_buckets.sync_pass()
    _add_index(dev["dir"], "c", "gamma-bucket", ["k/one.txt"])
    _workbench_first_run()
    remote_buckets.sync_pass()
    _remove("a")
    assert remote_buckets.selection() == ["b"]  # c had no copy: not picked


def test_remove_then_sync_downloads_a_fresh_snapshot(dev, monkeypatch):
    remote_buckets.sync_pass()
    _remove("a")
    changes = []
    monkeypatch.setattr(remote_buckets.DevGateway, "changes",
                        lambda self, *a, **k: changes.append(a) or ("current", 1))
    assert _client().post("/api/remote-index/sync", json={"id": "a"},
                          headers=FUSED).json() == {"ok": True}
    assert remote_buckets.selection() == ["b", "a"]
    _, rows = _bucket_rows()
    assert (rows["a"]["selected"], rows["a"]["state"]) == (True, "fetching")
    remote_buckets.sync_pass()
    assert "a" in _stores() and _rows()["a"]["state"] == "ready"
    # Only `b` (still here) asked for changes; `a` came from a snapshot.
    assert all(e["id"] == "b" for e, *_ in changes)
    assert _rows()["a"]["rows"] == 2


def test_remove_during_an_in_flight_download(dev, monkeypatch):
    _sel(lambda _c: [])
    remote_buckets.sync_pass()
    remote_buckets.want("a")
    real = remote_buckets.DevGateway.snapshot

    def snapshot(self, entry, dest):
        version = real(self, entry, dest)
        # The user removes it while the download is landing.
        assert remote_buckets.remove(entry["id"])
        return version

    monkeypatch.setattr(remote_buckets.DevGateway, "snapshot", snapshot)
    remote_buckets.sync_pass()
    assert _stores() == set()  # not resurrected
    row = _rows()["a"]
    assert (row["selected"], row["state"], row["syncing"], row["error"]) == (False, "absent",
                                                                           False, None)
    assert "sys:remote-index:a" not in _job_ids()
    base = remote_buckets.base_dir(remote_buckets.DevGateway.scope)
    assert not any(n.startswith(".sync-") for n in os.listdir(base))


def test_remove_leaves_other_scopes_alone(dev):
    _write_prefs(remote_index_selected={"hosted/someone": ["a"]})
    remote_buckets.sync_pass()
    _remove("a")
    assert prefs.read_prefs()["remote_index_selected"] == {"hosted/someone": ["a"], SCOPE: ["b"]}


def test_remove_that_cannot_move_the_folder_reads_absent_and_retries(dev, monkeypatch):
    remote_buckets.sync_pass()
    ix = next(i for i in remote_buckets.indexes() if i.id == "a")
    real_replace, real_rmtree = os.replace, remote_buckets.shutil.rmtree

    def held_open(src, dst):
        if os.path.abspath(src) == os.path.abspath(ix.dir):
            raise PermissionError("in use")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", held_open)
    monkeypatch.setattr(remote_buckets.shutil, "rmtree", lambda *a, **k: None)
    _remove("a")
    assert os.path.isdir(ix.dir)
    assert remote_index.open_store(ix) is None  # never a half store that reads ready
    assert _rows()["a"]["state"] == "absent"
    assert remote_buckets._undeleted == {"a"}
    monkeypatch.setattr(remote_buckets.shutil, "rmtree", real_rmtree)
    remote_buckets.sync_pass()
    assert not os.path.exists(ix.dir) and not remote_buckets._undeleted


def test_remove_body_shapes(dev):
    remote_buckets.sync_pass()
    assert _remove("zzz").status_code == 404
    assert _remove("a", headers={}).status_code == 403
    r = _client().post("/api/remote-index/remove", json={"ids": ["a"]}, headers=FUSED)
    assert r.status_code == 400 and r.json()["code"] == "bad_url"
    assert remote_buckets.selection() is None
