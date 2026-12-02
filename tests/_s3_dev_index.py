"""A signed-in account's bucket indexes, answered by the dev gateway.

`remote_access.require_supported` and `sign_read_url` only act on buckets the
signed-in account has an index in (`remote_buckets.resolve`). CI has nobody
signed in, so a test that needs `s3://...` to be supported builds the index
the way `remote_buckets.sync_pass` would: a local folder standing in for the
Fused server (`FUSED_RENDER_BUCKET_INDEX_DEV`), in a throwaway home.
"""
from __future__ import annotations

import datetime as dt
import json

PUBLIC_ASSET = {"id": "asset", "bucket": "fused-asset", "prefix": "", "is_public": True,
                "region": "us-west-2", "version": 1}


def install(tmp_path, monkeypatch, rows=(PUBLIC_ASSET,), keys=None, sync=True):
    """Point the bucket-index registry at a dev folder holding `rows`
    (`{id, bucket, prefix, is_public, region, version}`); `keys` maps an index
    id to its object keys (default: one object). Returns the dev folder."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    from fused_render import remote_buckets
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)  # sync_pass is gated on it
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    dev = tmp_path / "dev"
    when = dt.datetime(2026, 11, 3, 17, 37, tzinfo=dt.timezone.utc)
    for r in rows:
        names = sorted((keys or {}).get(r["id"]) or [r["prefix"] + "x.parquet"])
        (dev / r["id"]).mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.table({
            "key": names,
            "size": [100 + i for i in range(len(names))],
            "last_modified": pa.array([when] * len(names), pa.timestamp("ms", tz="UTC")),
            "ver": [1] * len(names),
            "deleted": [False] * len(names),
        }), dev / r["id"] / "live.parquet")
    (dev / "manifest.json").write_text(json.dumps({"indexes": list(rows)}))
    monkeypatch.setenv(remote_buckets.ENV_DEV, str(dev))
    monkeypatch.setattr(remote_buckets, "_cache", None)
    monkeypatch.setattr(remote_buckets, "_sign_cache", {})
    if sync:
        remote_buckets.sync_pass()
    return dev
