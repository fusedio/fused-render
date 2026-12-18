"""Bucket indexes: which ones this account can read, and keeping each one's
local store at the server's version.

Three parts, top to bottom:

**Gateway.** The only code that talks to the Fused server about indexes:
`manifest()`, `snapshot(entry, dest)`, `changes(entry, since, dest)` and
`sign(entry, bucket, key)`. `FusedGateway` is the real one (fused-py, through
`_fused_bucket_index.py`). `DevGateway` reads a folder a script fills
(`scripts/bucket_index_dev.py`) and answers the same four calls, so the sync
below runs for real before the server routes exist; it is chosen by
`FUSED_RENDER_BUCKET_INDEX_DEV=<folder>`.

**Registry.** The manifest as last fetched, kept in
`<home>/index-remote/<env>/<account>/manifest.json`, and two lookups over it:
`indexes()` and `resolve(bucket, key)` (the index whose prefix covers the
address, longest first). Nothing else in fused-render names a bucket.

**Sync.** One store per index under `<...>/<index id>/`, in the store format
the readers in `remote_index.py` already use (files partitions, dirs.parquet,
partitions.json). First a snapshot, afterwards "changes since my version":
old rows whose key is not in the changes, plus the changes that are not
deleted. The whole store is rewritten by one DuckDB pass (`_write_store`) and
the manifest is swapped last, so readers keep answering from the previous
generation. `state.json` records the version after the swap; a crash between
the two re-applies the same changes on the next pass, which lands on the same
rows. One pass runs at a time, on one daemon thread, every `POLL_S`.

**Selection.** A pass syncs only the indexes the user keeps on this machine:
prefs `remote_index_selected`, one entry per gateway scope (`scope_key`: ids
belong to one environment and account; no entry = all of them, the behaviour
before the choice existed; a list = those ids). An index left out is neither
downloaded nor updated, but a store it already has is kept and keeps
answering reads; only an index gone from the manifest, or removed, loses
its store. While a first run is open with nothing picked for the scope
(`held`), a pass downloads no FIRST copy, so the onboarding picker can show
the list and each index's download size (`snapshot.bytes`/`rows`) before
anything lands on disk; a copy already here keeps updating. A held index with no copy reads as
not selected, so the s3:// page offers its Sync button, which picks it and
ends the hold. `wanted` is the one rule all of this asks. `remove` is the
one way a copy of an index still in the manifest is deleted: it leaves the
selection and its store goes, under the lock a sync publishes under.

The store writer is its own DuckDB pass rather than `store.Sink` +
`store.compact`: those were sized for the local-disk index and run out of
memory on a 30-million-row bucket (measured 2026-11-27).
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from urllib.parse import quote

from fused_render import _platform
from fused_render import extras
from fused_render.remote_index import Index, pseudo_root
from fused_render.shell import storage

logger = logging.getLogger(__name__)

ENV_DEV = "FUSED_RENDER_BUCKET_INDEX_DEV"
ENV_POLL = "FUSED_RENDER_BUCKET_INDEX_POLL_S"
#: How often the manifest is read and moved indexes are synced.
POLL_S = 15 * 60
#: Rows per partition file. A million keeps a 30-million-row bucket at 30
#: files; `query.prune` skips the ones a folder or prefix cannot be in.
PART_ROWS = 1_000_000
SHIM_TIMEOUT = 60.0
DOWNLOAD_TIMEOUT = 120.0
#: A signed link is reused until this long before it expires.
SIGN_MARGIN_S = 300.0
SIGN_TTL_S = 3600.0
FEATURE = "S3 search"
_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


class GatewayError(Exception):
    """A short plain reason, safe to show (no local paths, no links)."""


# --- gateways -----------------------------------------------------------------


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _clean_entry(e) -> dict | None:
    """A manifest row with the fields the rest of this module reads, or None
    for one it cannot use (the id becomes a folder name, so it is checked)."""
    if not isinstance(e, dict):
        return None
    ident = str(e.get("id") or e.get("index_id") or "")
    bucket = str(e.get("bucket") or e.get("bucket_name") or "")
    if not _ID_RE.fullmatch(ident) or not bucket or "/" in bucket:
        return None
    prefix = str(e.get("prefix") or "")
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    version = e.get("version")
    # What a snapshot download weighs (`bytes`, the file) and holds (`rows`,
    # objects), for the picker. Kept NESTED, in the server's own shape, so a
    # cleaned entry written to the cached manifest.json cleans to itself again
    # on the next load; None while the index has no snapshot yet (and for a
    # cached manifest written before this was kept).
    snap = e.get("snapshot")
    snapshot = ({k: snap[k] if _is_int(snap.get(k)) else None for k in ("version", "rows", "bytes")}
                if isinstance(snap, dict) else None)
    return {"id": ident, "bucket": bucket, "prefix": prefix,
            "is_public": bool(e.get("is_public")),
            "version": int(version) if isinstance(version, int) else None,
            "region": str(e.get("region") or "") or None,
            "objects": e.get("objects") if isinstance(e.get("objects"), int) else None,
            "floor": e.get("changes_floor") if isinstance(e.get("changes_floor"), int) else None,
            "snapshot": snapshot,
            # False while the server has not finished its first listing of the
            # bucket (a manifest that does not say counts as listed).
            "crawled": e.get("last_crawled_at") is not None if "last_crawled_at" in e else True}


class DevGateway:
    """The plan's contract answered from a local folder:

        <dir>/manifest.json      {"indexes": [{id, bucket, prefix, is_public,
                                               region, version, oldest_version,
                                               objects, snapshot?}]}
        <dir>/<id>/live.parquet  key, size, last_modified, ver, deleted

    `live.parquet` stands in for the server's table: one row per key, the
    version that last touched it, and a deleted marker. A snapshot is its
    non-deleted rows; "changes since v" is its rows with `ver > v`.
    `snapshot` ({version, rows, bytes}, as the server sends it) is written by
    `scripts/bucket_index_dev.py`; a folder filled before it did gets one
    made up here (`objects`, live.parquet's size), so the picker's sizes show
    offline either way."""

    scope = ("dev", "dev")

    def __init__(self, root: str):
        self.root = os.path.abspath(os.path.expanduser(root))

    def _raw(self) -> list:
        data = storage.read_json(os.path.join(self.root, "manifest.json"))
        rows = data.get("indexes") if isinstance(data, dict) else None
        return rows if isinstance(rows, list) else []

    def manifest(self) -> list[dict]:
        out = []
        for raw in self._raw():
            c = _clean_entry(raw)
            if c is None:
                continue
            if "snapshot" not in raw:
                live = os.path.join(self.root, c["id"], "live.parquet")
                if os.path.isfile(live):
                    c["snapshot"] = {"version": c["version"], "rows": c["objects"],
                                     "bytes": os.path.getsize(live)}
            out.append(c)
        return out

    def _live(self, entry: dict) -> str:
        path = os.path.join(self.root, entry["id"], "live.parquet")
        if not os.path.isfile(path):
            raise GatewayError("the index has no snapshot yet")
        return path

    def snapshot(self, entry: dict, dest: str) -> int | None:
        import duckdb

        live = self._live(entry)
        version = entry["version"]
        if version is None:
            return None
        con = duckdb.connect()
        try:
            con.execute(
                f"COPY (SELECT key, size, last_modified FROM read_parquet('{_sq(live)}') "
                f"WHERE NOT deleted AND ver <= {int(version)} ORDER BY key) "
                f"TO '{_sq(dest)}' (FORMAT parquet, COMPRESSION zstd)")
        finally:
            con.close()
        return version

    def changes(self, entry: dict, since: int, dest: str) -> tuple[str, int | None]:
        import duckdb

        version = entry["version"]
        oldest = next((e.get("oldest_version") for e in self._raw()
                       if isinstance(e, dict) and e.get("id") == entry["id"]), None)
        if version is None:
            return "missing", None
        if since == version:
            return "current", version
        if since > version or (isinstance(oldest, int) and since < oldest):
            return "resnapshot", version  # the plan's 409 and 410
        live = self._live(entry)
        con = duckdb.connect()
        try:
            con.execute(
                f"COPY (SELECT key, size, last_modified, deleted FROM read_parquet('{_sq(live)}') "
                f"WHERE ver > {int(since)} AND ver <= {int(version)} ORDER BY key) "
                f"TO '{_sq(dest)}' (FORMAT parquet, COMPRESSION zstd)")
        finally:
            con.close()
        return "changes", version

    def sign(self, entry: dict | None, bucket: str, key: str) -> tuple[str, float | None]:
        if entry and entry.get("is_public") and entry.get("region"):
            return (f"https://{bucket}.s3.{entry['region']}.amazonaws.com/"
                    f"{quote(key, safe='/~')}"), None
        # A private bucket seeded into the dev folder, or a bucket with no
        # index here at all, is still signed for real.
        return _fused_sign(_auth_env(), bucket, key)

    def list(self, bucket: str, prefix: str) -> tuple[list[dict], bool]:
        return _fused_list(_auth_env(), bucket, prefix)

    def fd_root(self) -> str:
        return _fused_fd_root(_auth_env())


class FusedGateway:
    """The signed-in account's indexes, through fused-py."""

    def __init__(self, env: str, account: str):
        self.env = env
        self.scope = (env, account)

    def manifest(self) -> list[dict]:
        out = _shim(self.env, "manifest", {})
        return [c for c in (_clean_entry(e) for e in out.get("indexes") or []) if c]

    def _download(self, entry: dict, since: int | None, dest: str) -> tuple[int, int | None]:
        import httpx

        out = _shim(self.env, "resolve", {"index_id": entry["id"], "since": since})
        status, url = int(out.get("status") or 0), out.get("url")
        if status == 302 and isinstance(url, str) and url.startswith("https://"):
            try:
                with httpx.stream("GET", url, timeout=DOWNLOAD_TIMEOUT,
                                  follow_redirects=False) as r:
                    if r.status_code != 200:
                        raise GatewayError(f"the index download answered HTTP {r.status_code}")
                    with open(dest, "wb") as f:
                        for chunk in r.iter_bytes(1 << 20):
                            f.write(chunk)
            except httpx.HTTPError:
                raise GatewayError("could not download the index") from None
        return status, out.get("version")

    def snapshot(self, entry: dict, dest: str) -> int | None:
        status, version = self._download(entry, None, dest)
        if status == 404:
            return None
        if status != 302:
            raise GatewayError(f"the snapshot request answered HTTP {status}")
        return version if version is not None else entry["version"]

    def changes(self, entry: dict, since: int, dest: str) -> tuple[str, int | None]:
        status, version = self._download(entry, since, dest)
        if status == 204:
            return "current", version if version is not None else since
        if status == 302:
            return "changes", version if version is not None else entry["version"]
        if status in (409, 410):
            return "resnapshot", version
        if status == 404:
            return "missing", None
        raise GatewayError(f"the changes request answered HTTP {status}")

    def sign(self, entry: dict | None, bucket: str, key: str) -> tuple[str, float | None]:
        return _fused_sign(self.env, bucket, key)

    def list(self, bucket: str, prefix: str) -> tuple[list[dict], bool]:
        return _fused_list(self.env, bucket, prefix)

    def fd_root(self) -> str:
        return _fused_fd_root(self.env)


def _auth_env() -> str:
    from fused_render import canvases

    return canvases._auth_env()


def _shim(env: str, op: str, args: dict) -> dict:
    """Run `_fused_bucket_index.py <op>` as the signed-in user; its JSON."""
    from fused_render import canvases
    from fused_render.fusedcli import fused_cli

    cli = fused_cli()
    if cli is None or cli.external:
        raise GatewayError("the Fused package is not available")
    shim = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_fused_bucket_index.py")
    try:
        proc = subprocess.run([sys.executable, shim, op], input=json.dumps(args),
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=SHIM_TIMEOUT,
                              env=canvases._cli_env(cli, env), close_fds=False)
    except subprocess.TimeoutExpired:
        raise GatewayError("the Fused server did not answer in time") from None
    except OSError:
        raise GatewayError("could not run the Fused helper") from None
    if proc.returncode != 0:
        # stderr may hold a traceback with local paths: logged, never shown.
        logger.warning("bucket index shim %s failed: %s", op, proc.stderr[-2000:])
        raise GatewayError("the Fused server refused the request")
    try:
        out = json.loads(proc.stdout)
    except ValueError:
        raise GatewayError("the Fused server sent an unreadable answer") from None
    return out if isinstance(out, dict) else {}


def _fused_sign(env: str, bucket: str, key: str) -> tuple[str, float | None]:
    out = _shim(env, "sign", {"path": f"s3://{bucket}/{key}"})
    url = out.get("url")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise GatewayError("the Fused server did not sign the object")
    return url, _link_expiry(url)


def _fused_list(env: str, bucket: str, prefix: str) -> tuple[list[dict], bool]:
    """One level of `s3://bucket/prefix`, listed live by the Fused server:
    `([{key, name, is_dir, size, mtime}], truncated)`, folders first. Only
    the folder's own children are kept (a server answer naming anything else
    is dropped), so a key here is always under `prefix`."""
    out = _shim(env, "list", {"path": f"s3://{bucket}/{prefix}", "max": LIST_MAX})
    entries = []
    for e in out.get("entries") or []:
        url = e.get("url") if isinstance(e, dict) else None
        if not isinstance(url, str) or not url.startswith(f"s3://{bucket}/"):
            continue
        key = url[len(f"s3://{bucket}/"):]
        is_dir = bool(e.get("is_dir"))
        if is_dir and not key.endswith("/"):
            key += "/"
        rest = key[len(prefix):] if key.startswith(prefix) else ""
        if not rest or "/" in rest.rstrip("/"):
            continue
        size, mtime = e.get("size"), e.get("modified")
        entries.append({"key": key, "name": rest.rstrip("/"), "is_dir": is_dir,
                        "size": size if _is_int(size) and not is_dir else None,
                        "mtime": float(mtime) if isinstance(mtime, (int, float))
                        and not isinstance(mtime, bool) else None})
    entries.sort(key=lambda e: (not e["is_dir"], e["name"]))
    return entries, bool(out.get("truncated"))


def _fused_fd_root(env: str) -> str:
    root = _shim(env, "fd_root", {}).get("root")
    if not isinstance(root, str) or not root.startswith("s3://"):
        raise GatewayError("the Fused server did not say where fd:// points")
    return root if root.endswith("/") else root + "/"


def _link_expiry(url: str) -> float | None:
    """When a signed link stops working: its own `Expires` (an epoch time) or
    `X-Amz-Date` + `X-Amz-Expires`; `SIGN_TTL_S` from now for any other link
    with a query string. None for a plain public URL, which never expires."""
    from urllib.parse import parse_qs, urlsplit

    query = {k.lower(): v[0] for k, v in parse_qs(urlsplit(url).query).items()}
    if not query:
        return None
    try:
        if "expires" in query:
            return float(query["expires"])
        if "x-amz-expires" in query and "x-amz-date" in query:
            import calendar

            start = calendar.timegm(time.strptime(query["x-amz-date"], "%Y%m%dT%H%M%SZ"))
            return start + float(query["x-amz-expires"])
    except ValueError:
        pass
    return time.time() + SIGN_TTL_S


def gateway():
    """The gateway for whoever is signed in, or None when nobody is."""
    dev = (os.environ.get(ENV_DEV) or "").strip()
    if dev:
        return DevGateway(dev)
    try:
        from fused_render import canvases

        env = _workbench_env()
        if not canvases._logged_in(env):
            return None
        account = canvases._listing_account(env)
        return FusedGateway(env, account[:16]) if account else None
    except Exception:  # noqa: BLE001 - "cannot tell who" reads as signed out
        logger.debug("bucket index: no gateway", exc_info=True)
        return None


def _workbench_env() -> str:
    from fused_render.fusedcli import workbench_env

    return workbench_env()


# --- registry -------------------------------------------------------------------

_guard = threading.Lock()
_cache: tuple[tuple, list[dict]] | None = None  # (scope, entries)
_sign_cache: dict[tuple, tuple[str, float | None]] = {}


def base_dir(scope: tuple) -> str:
    return os.path.join(storage.home_dir(), "index-remote", scope[0], scope[1])


def _entries(gw=None) -> list[dict]:
    """The saved manifest for the current account (memory, then disk)."""
    global _cache
    gw = gw or gateway()
    if gw is None:
        return []
    with _guard:
        if _cache is not None and _cache[0] == gw.scope:
            return _cache[1]
    data = storage.read_json(os.path.join(base_dir(gw.scope), "manifest.json"))
    rows = data.get("indexes") if isinstance(data, dict) else None
    entries = [c for c in (_clean_entry(e) for e in rows or []) if c]
    with _guard:
        _cache = (gw.scope, entries)
    return entries


def _index(scope: tuple, e: dict) -> Index:
    return Index(id=e["id"], bucket=e["bucket"], prefix=e["prefix"],
                 is_public=e["is_public"], dir=os.path.join(base_dir(scope), e["id"]),
                 root=pseudo_root(e["bucket"]))


def indexes() -> list[Index]:
    """Every index the signed-in account can read, public ones first."""
    gw = gateway()
    if gw is None:
        return []
    rows = sorted(_entries(gw), key=lambda e: (not e["is_public"], e["bucket"], e["prefix"]))
    return [_index(gw.scope, e) for e in rows]


def signed_in() -> bool:
    return gateway() is not None


def resolve(bucket: str, key: str = "", among: list[Index] | None = None) -> Index | None:
    """The index that answers for `s3://bucket/key`: the one with the longest
    prefix the key is under, else one whose prefix lies below the key (the
    folders leading down to an indexed prefix exist too). None when the
    account has no index there. `among` is an `indexes()` result already in
    hand, for a caller resolving many addresses at once."""
    under, above = None, None
    for ix in (indexes() if among is None else among):
        if ix.bucket != bucket:
            continue
        if key.startswith(ix.prefix):
            if under is None or len(ix.prefix) > len(under.prefix):
                under = ix
        elif ix.prefix.startswith(key) and above is None:
            above = ix
    return under or above


def sign(bucket: str, key: str) -> tuple[str, float | None]:
    """`(https url, expires_at or None)` that reads `s3://bucket/key` with
    plain GETs. Kept in memory until near its expiry; never written or
    logged. Raises GatewayError.

    Any bucket, indexed or not: an object's address often comes from a UDF,
    and the Fused server (`fused.api.sign_url`) decides what the account may
    read. The covering index's entry, when there is one, only lets a gateway
    skip the round trip for a public bucket it already knows."""
    gw = gateway()
    if gw is None:
        raise GatewayError("nobody is signed in to Fused")
    cache_key = (gw.scope, bucket, key)
    with _guard:
        hit = _sign_cache.get(cache_key)
        if hit and (hit[1] is None or hit[1] - time.time() > SIGN_MARGIN_S):
            return hit
    ix = resolve(bucket, key)
    entry = next((e for e in _entries(gw) if e["id"] == ix.id), None) if ix else None
    signed = gw.sign(entry, bucket, key)
    with _guard:
        if len(_sign_cache) > 2000:
            _sign_cache.clear()
        _sign_cache[cache_key] = signed
    return signed


# --- live listing and fd:// ----------------------------------------------------------
#
# A folder no index covers is listed live by the Fused server (`list_live`),
# for whatever it can list for the account: its own storage, the team's
# buckets, public data it hosts. It is not a general S3 lister — a public
# bucket elsewhere may sign file links but refuse a listing (GatewayError,
# which the routes report as "browse by exact file address instead").

#: Most entries one live listing keeps (the server has no paging).
LIST_MAX = 10_000
#: How long a live listing answers again from memory, so paging through it
#: (cursor = an offset) costs one server call, not one per page.
LIST_TTL_S = 60.0
_list_cache: dict[tuple, tuple[float, list[dict] | None, bool]] = {}
_fd_roots: dict[tuple, str] = {}


def list_live(bucket: str, prefix: str) -> tuple[list[dict], bool]:
    """One level of `s3://bucket/prefix` from the Fused server (see
    `_fused_list`), cached for `LIST_TTL_S` — a refusal too, so a folder the
    server will not list costs one helper run a minute, not one per stat.
    Raises GatewayError."""
    gw = gateway()
    if gw is None:
        raise GatewayError("nobody is signed in to Fused")
    ck = (gw.scope, bucket, prefix)
    with _guard:
        hit = _list_cache.get(ck)
    if hit and time.monotonic() - hit[0] < LIST_TTL_S:
        if hit[1] is None:
            raise GatewayError("the Fused server does not list that folder")
        return hit[1], hit[2]
    try:
        entries, truncated = gw.list(bucket, prefix)
    except GatewayError:
        with _guard:
            _list_cache[ck] = (time.monotonic(), None, False)
        raise
    with _guard:
        if len(_list_cache) > 200:
            _list_cache.clear()
        _list_cache[ck] = (time.monotonic(), entries, truncated)
    return entries, truncated


def fd_root() -> str:
    """`s3://bucket/prefix/` that `fd://` (the team's Fused storage) stands
    for, asked once per signed-in account. Raises GatewayError."""
    gw = gateway()
    if gw is None:
        raise GatewayError("nobody is signed in to Fused")
    with _guard:
        hit = _fd_roots.get(gw.scope)
    if hit:
        return hit
    root = gw.fd_root()
    with _guard:
        _fd_roots[gw.scope] = root
    return root


# --- selection --------------------------------------------------------------------


_READ = object()


def scope_key(scope: tuple) -> str:
    """The prefs key of a gateway scope (`remote_index_selected` is per
    scope: index ids belong to one environment and account)."""
    return f"{scope[0]}/{scope[1]}"


def pick(gw=_READ) -> tuple[list[str] | None, bool]:
    """`(selection, held)` for the signed-in scope (pass a `gateway()`
    already in hand as `gw`): the ids kept here or None for "all", and
    whether first downloads wait for the onboarding picker. Signed out:
    `(None, False)`. Never raises: an unreadable onboarding record does not
    hold."""
    gw = gateway() if gw is _READ else gw
    if gw is None:
        return None, False
    from fused_render.shell import prefs

    sel = prefs.remote_index_selected(scope_key(gw.scope))
    if sel is not None:
        return sel, False
    try:
        from fused_render.shell import onboarding

        return None, onboarding.index_sync_held()
    except Exception:  # noqa: BLE001
        logger.debug("bucket index: hold check failed", exc_info=True)
        return None, False


def selection(gw=_READ) -> list[str] | None:
    """The ids the user keeps on this machine for this scope, or None for
    "all" (module docstring, **Selection**)."""
    return pick(gw)[0]


def held(gw=_READ) -> bool:
    return pick(gw)[1]


def wanted(ident: str, picked: tuple, has_store: bool) -> bool:
    """Whether the sync keeps index `ident` current, given `pick()`: listed
    in the selection, or under "all" any index, except that the hold blocks
    FIRST downloads only (an index with a copy here keeps updating, however
    long the wizard stays unfinished). Everything that says "selected" or
    "on its way" asks this."""
    sel, hold = picked
    if sel is not None:
        return ident in sel
    return has_store or not hold


def will_fetch(ident: str) -> bool:
    """Whether a pass would download a first copy of `ident` (it has none):
    False for an index left out, or held, which is "not on this machine",
    never "still loading"."""
    return wanted(ident, pick(), False)


def _has_store(ix: Index) -> bool:
    from fused_render import remote_index

    return remote_index.open_store(ix) is not None


def pick_offer() -> int | None:
    """How many indexes the onboarding picker has to offer, from what is on
    disk (no network, no nudge: /api/config reads this on every load). 0 when
    there is nothing to pick: Workbench off, no `index` extra, signed out, or
    a fetched manifest that is empty. None when this account's manifest has
    not been fetched yet, which is "wait", not "nothing"."""
    from fused_render.shell import prefs

    if not prefs.canvases_enabled() or not extras.available("index"):
        return 0
    gw = gateway()
    if gw is None:
        return 0
    entries = _entries(gw)
    if entries:
        return len(entries)
    return 0 if os.path.exists(os.path.join(base_dir(gw.scope), "manifest.json")) else None


def select(ids: list[str]) -> list[str]:
    """Store the whole selection for this scope (`POST /api/remote-index/
    select`): `ids` not in the saved manifest are dropped, other scopes'
    entries are left alone. Kicks a pass, which downloads what is newly
    picked. Returns what is stored ([] and nothing written when signed out)."""
    gw = gateway()
    if gw is None:
        return []
    by_id = {e["id"]: e for e in _entries(gw)}
    stored = _edit(gw, lambda _current: [i for i in ids if i in by_id]) or []
    _queue(i for i in stored if not _has_store(_index(gw.scope, by_id[i])))
    kick()
    return stored


def want(ident: str) -> bool:
    """Make sure `ident` is selected in this scope and kick a pass (the
    s3:// page's sync button). Under "all" it already is, so nothing is
    written, except during the hold: there "all" fetches no first copy, so
    the selection becomes the indexes already here plus this one, which also
    ends the hold and keeps those copies updating. False for an id not in
    the saved manifest (nothing written, no pass)."""
    gw = gateway()
    entry = next((e for e in _entries(gw) if e["id"] == ident), None) if gw else None
    if entry is None:
        return False

    def add(current):
        if current is None:
            if not held(gw):
                return None
            here = [e["id"] for e in _entries(gw) if _has_store(_index(gw.scope, e))]
            return [*here, ident]
        return None if ident in current else [*current, ident]

    _edit(gw, add)
    if not _has_store(_index(gw.scope, entry)):
        _queue([ident])
    kick()
    return True


def remove(ident: str) -> bool:
    """Take `ident` off this machine (`POST /api/remote-index/remove`): this
    scope's selection without it (no entry = "all" becomes every manifest id
    but this one; while held, the ids with a copy here but this one), then
    its store deleted, both under `_publish` so a sync finishing meanwhile
    cannot publish it back (`_publishing`), and its jobs row dropped. False
    for an id not in the saved manifest (nothing done)."""
    gw = gateway()
    entry = next((e for e in _entries(gw) if e["id"] == ident), None) if gw else None
    if entry is None:
        return False
    ix = _index(gw.scope, entry)

    def drop(current):
        if current is None:
            rows = _entries(gw)
            if held(gw):
                rows = [e for e in rows if _has_store(_index(gw.scope, e))]
            current = [e["id"] for e in rows]
        return [i for i in current if i != ident]

    with _publish:
        _edit(gw, drop)
        with _guard:
            _queued.discard(ident)
        _delete_store(ix)
    _forget_job(ix)
    return True


def _queue(ids) -> None:
    """Mark `ids` (indexes with no copy yet) as on their way until the next
    pass has handled them, so the very next `status()` (the page re-reads
    right after a pick) shows them syncing instead of an `absent` row that
    looks like nothing happened. Cleared by the pass, whatever it ends in
    (`sync_pass`). A copy already here reads `ready` and is never marked."""
    with _guard:
        _queued.update(ids)


def _edit(gw, fn) -> list[str] | None:
    from fused_render.shell import prefs

    return prefs.edit_remote_index_selected(scope_key(gw.scope), fn)


# --- sync -------------------------------------------------------------------------

_wake = threading.Event()
_thread: threading.Thread | None = None
_syncing: set[str] = set()
_queued: set[str] = set()  # picked, waiting for a pass (`_queue`)
#: Held around publishing a store generation and around `remove`, so a
#: removal and a sync finishing at the same moment cannot interleave. Taken
#: before `prefs._PREFS_LOCK` and `_guard`, never while holding either.
_publish = threading.RLock()
_undeleted: set[str] = set()  # removed, but a file could not go yet
_last_pass = 0.0
_pass_error: str | None = None


def _poll_s() -> float:
    try:
        return max(5.0, float(os.environ.get(ENV_POLL) or POLL_S))
    except ValueError:
        return float(POLL_S)


def start(reason: str = "startup") -> None:
    """Start the sync thread once, and run a pass now. Never raises."""
    global _thread
    try:
        with _guard:
            if _thread is None or not _thread.is_alive():
                _thread = threading.Thread(target=_loop, name="bucket-index-sync", daemon=True)
                _thread.start()
        _wake.set()
    except Exception:  # noqa: BLE001
        logger.exception("bucket index: could not start the sync thread (%s)", reason)


def kick() -> None:
    """Ask for a pass now ("refresh now", a route that found no store)."""
    start("kick")


def nudge() -> None:
    """Cheap, for request paths: make sure the thread is running, and wake it
    when nothing has ever been fetched for this account."""
    if _thread is None or not _thread.is_alive():
        start("request")
    elif not _entries() and time.time() - _last_pass > 30:
        _wake.set()


def _loop() -> None:
    while True:
        _wake.wait(_poll_s())
        _wake.clear()
        try:
            sync_pass()
        except Exception:  # noqa: BLE001 - the loop must outlive any one pass
            logger.exception("bucket index: sync pass crashed")


def sync_pass() -> None:
    """Read the manifest, drop stores that left it, sync every `wanted` index
    whose version moved, one after another (while `held`, only those with a
    copy here). Runs in the
    calling thread. Ids queued before it started (`_queue`) are cleared when
    it ends, however it ends; ones queued meanwhile wait for the pass their
    `kick` asked for."""
    with _guard:
        queued = set(_queued)
    try:
        _sync_pass()
    finally:
        with _guard:
            _queued.difference_update(queued)


def _sync_pass() -> None:
    global _cache, _last_pass, _pass_error
    _last_pass = time.time()
    from fused_render.shell import prefs

    if not prefs.canvases_enabled() or not extras.available("index"):
        return
    gw = gateway()
    if gw is None:
        return
    try:
        entries = gw.manifest()
    except GatewayError as e:
        _pass_error = str(e)
        logger.warning("bucket index: manifest failed: %s", e)
        return
    except Exception:  # noqa: BLE001
        _pass_error = "could not read the list of indexed buckets"
        logger.exception("bucket index: manifest failed")
        return
    _pass_error = None
    base = base_dir(gw.scope)
    os.makedirs(base, exist_ok=True)
    storage.write_json(os.path.join(base, "manifest.json"), {"indexes": entries})
    with _guard:
        _cache = (gw.scope, entries)
    # Every manifest index keeps its folder, picked or not: leaving an index
    # out stops its updates, it does not delete what is already here.
    keep = {e["id"] for e in entries} | {"manifest.json"}
    for name in os.listdir(base):
        if name not in keep:
            shutil.rmtree(os.path.join(base, name), ignore_errors=True)
    picked = pick(gw)
    for e in entries:
        ix = _index(gw.scope, e)
        if not wanted(e["id"], picked, _has_store(ix)):
            if ix.id in _undeleted:
                with _publish:
                    _delete_store(ix)  # a removal a held file stopped last time
            continue
        with _guard:
            _syncing.add(ix.id)
        try:
            _sync_one(gw, e, ix)
        except _Removed:
            _forget_job(ix)  # removed mid-sync: no error, no row left behind
        except Exception as err:  # noqa: BLE001 - recorded; the old store keeps serving
            if not wanted(ix.id, pick(gw), _has_store(ix)):
                # Removed (or left out) while it ran, and the download failed
                # for it (its folder went away): not an error to show.
                _forget_job(ix)
                continue
            msg = str(err) if isinstance(err, GatewayError) else "could not update this index"
            if not isinstance(err, GatewayError):
                logger.exception("bucket index: sync of %s failed", ix.id)
            _state_write(ix, checked_at=time.time(), error=msg)
            _report(ix, "error", message=msg)
        finally:
            with _guard:
                _syncing.discard(ix.id)


class _Removed(Exception):
    """The index stopped being wanted (`remove`) while its sync ran."""


@contextlib.contextmanager
def _publishing(gw, ix: Index):
    """Hold `_publish` around writing a new generation of `ix`'s store, and
    refuse (`_Removed`) when the index is no longer wanted: a download that
    was in flight when `remove` ran must not bring the store back. `remove`
    takes the same lock, so it either waits for this publish to finish and
    then deletes it, or runs first and this one sees it."""
    with _publish:
        if not wanted(ix.id, pick(gw), _has_store(ix)):
            raise _Removed
        yield


def _forget_job(ix: Index) -> None:
    try:
        from fused_render import jobs

        jobs.forget(f"sys:remote-index:{ix.id}")
    except Exception:  # noqa: BLE001 - reporting must never break the work
        logger.debug("bucket index: could not drop the job", exc_info=True)


def _delete_store(ix: Index) -> None:
    """Take `ix`'s store (and state.json, so a later sync starts from a
    snapshot) off this disk. Caller holds `_publish`. One rename first, so
    the store is gone for every reader at once; then the files. Where the
    rename is refused (Windows: a reader still holds a file open), the two
    files `open_store` needs are removed so it reads as absent now, and the
    id is kept in `_undeleted` for the next pass to finish. Never raises."""
    from fused_render import remote_index
    from fused_render.index import query

    cfg = remote_index.cfg_for(ix)
    gone = os.path.join(os.path.dirname(ix.dir), f".removed-{ix.id}-{uuid.uuid4().hex}")
    try:
        _platform.replace(ix.dir, gone)
    except FileNotFoundError:
        gone = None
    except OSError:
        logger.warning("bucket index: could not move %s away; removing in place", ix.id)
        gone = None
        for path in (cfg.partitions_json, cfg.dirs_parquet, os.path.join(ix.dir, "state.json")):
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
            except OSError:
                logger.warning("bucket index: could not remove %s of %s", os.path.basename(path), ix.id)
        shutil.rmtree(ix.dir, ignore_errors=True)
    if gone is not None:
        shutil.rmtree(gone, ignore_errors=True)  # a leftover is swept by the next pass
    query.forget_src_cols_for(cfg.dir)
    with _guard:
        if os.path.exists(ix.dir):
            _undeleted.add(ix.id)
        else:
            _undeleted.discard(ix.id)


def _state_read(ix: Index) -> dict:
    s = storage.read_json(os.path.join(ix.dir, "state.json"))
    return s if isinstance(s, dict) else {}


def _state_write(ix: Index, **fields) -> dict:
    os.makedirs(ix.dir, exist_ok=True)
    s = _state_read(ix)
    s.update(fields)
    storage.write_json(os.path.join(ix.dir, "state.json"), s)
    return s


def _report(ix: Index, state: str, detail: str = "", message: str = "") -> None:
    try:
        from fused_render import jobs

        jobs.upsert({"id": f"sys:remote-index:{ix.id}", "kind": "download", "state": state,
                     "title": f"Updating S3 search: {ix.bucket}", "detail": detail,
                     "message": message, "origin": "S3"}, server=True)
    except Exception:  # noqa: BLE001 - reporting must never break the work
        logger.debug("bucket index: could not report the job", exc_info=True)


def _sync_one(gw, e: dict, ix: Index, after_snapshot: bool = False) -> None:
    from fused_render import remote_index

    st = _state_read(ix)
    have = remote_index.open_store(ix) is not None and isinstance(st.get("version"), int)
    now = time.time()
    if have and st["version"] == e["version"]:
        # A store written before sizes were recorded is measured once here.
        extra = _measure(ix) if "bytes" not in st else {}
        _state_write(ix, checked_at=now, error=None, **extra)
        return
    os.makedirs(ix.dir, exist_ok=True)
    # Beside the store, not in it: `remove` takes the store's folder away in
    # one rename while a download may be writing here. A leftover (a crash)
    # is swept by the next pass with every other name not in the manifest.
    tmp = os.path.join(os.path.dirname(ix.dir), f".sync-{ix.id}-{uuid.uuid4().hex}")
    os.makedirs(tmp)
    try:
        if have:
            path = os.path.join(tmp, "changes.parquet")
            status, version = gw.changes(e, st["version"], path)
            if status == "current":
                _state_write(ix, checked_at=now, error=None)
                return
            if status == "missing":
                return
            if status == "changes":
                with _publishing(gw, ix):
                    _report(ix, "running", detail="applying changes")
                    totals = _write_store(ix, changes=path)
                    rows = totals["rows"]
                    _state_write(ix, version=version, synced_at=time.time(),
                                 checked_at=time.time(), error=None, last="changes", **totals)
                _report(ix, "done", detail=f"{rows:,} files")
                logger.info("bucket index: %s -> v%s (%d rows, changes)", ix.id, version, rows)
                return
            # "resnapshot": ahead of the server or too far behind; start over.
        path = os.path.join(tmp, "snapshot.parquet")
        _report(ix, "running", detail="downloading")
        version = gw.snapshot(e, path)
        if version is None:
            return  # no snapshot yet; the next pass asks again
        with _publishing(gw, ix):
            _report(ix, "running", detail="indexing")
            totals = _write_store(ix, snapshot=path)
            rows = totals["rows"]
            _state_write(ix, version=version, synced_at=time.time(),
                         checked_at=time.time(), error=None, last="snapshot", **totals)
        _report(ix, "done", detail=f"{rows:,} files")
        logger.info("bucket index: %s -> v%s (%d rows, snapshot)", ix.id, version, rows)
        if not after_snapshot and e["version"] is not None and version != e["version"]:
            # The snapshot is older than the index: bring it up to date now.
            _sync_one(gw, e, ix, after_snapshot=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _sq(s: str) -> str:
    return s.replace("'", "''")


def _dir_bytes(path: str) -> int:
    total = 0
    for base, _dirs, names in os.walk(path):
        for name in names:
            try:
                total += os.path.getsize(os.path.join(base, name))
            except OSError:
                pass
    return total


def _measure(ix: Index) -> dict:
    """`{rows, bytes, newest, store_bytes}` of the store as it stands: object
    count, their total size, the newest object's time, and what the store
    takes on this disk. One aggregate over the files table."""
    from fused_render import remote_index
    from fused_render.index import query

    opened = remote_index.open_store(ix)
    if opened is None:
        return {}
    cfg, _root, m = opened
    parts = m.get("partitions") or []
    rows, size, newest = 0, 0, None
    if parts:
        import duckdb

        con = duckdb.connect()
        try:
            rows, size, newest = con.execute(
                f"SELECT count(*), sum(size), max(mtime) FROM {query.files_src(cfg, parts)}").fetchone()
        finally:
            con.close()
    return {"rows": int(rows or 0), "bytes": int(size or 0),
            "newest": float(newest) if newest else None,
            "store_bytes": _dir_bytes(cfg.files_dir) + (os.path.getsize(cfg.dirs_parquet)
                                                        if os.path.exists(cfg.dirs_parquet) else 0)}


def _write_store(ix: Index, *, snapshot: str | None = None, changes: str | None = None) -> dict:
    """Write a whole new generation of `ix`'s store and swap it in. From a
    snapshot file, or from the current store with a changes file applied.
    Returns `_measure`'s totals for the new generation."""
    from fused_render import remote_index
    from fused_render.index import query, store

    cfg = remote_index.cfg_for(ix)
    root = _sq(ix.root)
    os.makedirs(cfg.files_dir, exist_ok=True)
    with store.store_lock(cfg):
        old = store.read_manifest(cfg) or {}
        generation = int(old.get("generation") or 0) + 1
        con = store.background_connect(os.path.join(cfg.runs_dir, "tmp"))
        try:
            if snapshot is not None:
                src = (f"SELECT key, size, epoch(last_modified) AS mtime "
                       f"FROM read_parquet('{_sq(snapshot)}')")
            else:
                cut = len(ix.root) + 2  # SQL substr is 1-based; skip "<root>/"
                parts = old.get("partitions") or []
                prev = (f"SELECT substr(path, {cut}) AS key, size, mtime "
                        f"FROM {query.files_src(cfg, parts)}" if parts
                        else "SELECT NULL::VARCHAR AS key, 0::BIGINT AS size, 0::DOUBLE AS mtime WHERE false")
                ch = f"read_parquet('{_sq(changes)}')"
                src = (f"SELECT p.* FROM ({prev}) p ANTI JOIN {ch} c USING (key) "
                       f"UNION ALL SELECT key, size, epoch(last_modified) AS mtime "
                       f"FROM {ch} WHERE NOT deleted")
            # A key ending in "/" is a folder marker: folders come from keys.
            con.execute(
                "CREATE TEMP TABLE merged AS SELECT key, size::BIGINT AS size, "
                f"coalesce(mtime, 0)::DOUBLE AS mtime FROM ({src}) "
                "WHERE key IS NOT NULL AND key <> '' AND NOT ends_with(key, '/') ORDER BY key")
            total, size, newest = con.execute(
                "SELECT count(*), sum(size), max(mtime) FROM merged").fetchone()
            # `rel` is the folder part of the key ('' at the bucket root).
            row = ("SELECT '{r}/' || key AS path, "
                   "CASE WHEN rel = '' THEN '{r}' ELSE '{r}/' || rel END AS dir, "
                   "name, lower(regexp_extract(name, '^\\.*[^.].*\\.([^.]*)$', 1)) AS ext, "
                   "size, mtime, (len('{r}/' || key) - len(replace('{r}/' || key, '/', '')))::INTEGER AS depth, rid "
                   "FROM (SELECT key, size, mtime, rowid AS rid, "
                   "regexp_extract(key, '[^/]*$') AS name, "
                   "CASE WHEN contains(key, '/') THEN regexp_replace(key, '/[^/]*$', '') ELSE '' END AS rel "
                   "FROM merged)").replace("{r}", root)
            parts = []
            for i in range(-(-total // PART_ROWS)):
                name = f"part-{generation:06d}-000-{i:05d}.parquet"
                fp = _sq(os.path.join(cfg.files_dir, name))
                con.execute(
                    f"COPY (SELECT path, dir, name, ext, size, mtime, depth FROM ({row}) "
                    f"WHERE rid >= {i * PART_ROWS} AND rid < {(i + 1) * PART_ROWS} ORDER BY path) "
                    f"TO '{fp}' (FORMAT PARQUET, ROW_GROUP_SIZE 65536)")
                lo, hi, lo_f, hi_f, n = con.execute(
                    f"SELECT min(path), max(path), min(lower(path)), max(lower(path)), count(*) "
                    f"FROM read_parquet('{fp}')").fetchone()
                parts.append({"file": name, "min": lo, "max": hi,
                              "min_lower": lo_f, "max_lower": hi_f, "rows": n})
            # One row per folder that holds a file anywhere below it, the
            # bucket root included (the readers' coverage test needs it).
            con.execute(
                "COPY (WITH f AS (SELECT string_split(key, '/') AS p, size, mtime FROM merged), "
                "d AS (SELECT array_to_string(p[1:len(p) - 1], '/') AS rel, count(*) AS n, "
                "sum(size) AS s, max(mtime) AS m FROM f GROUP BY 1), "
                "anc AS (SELECT DISTINCT array_to_string(q[1:g], '/') AS rel FROM "
                "(SELECT DISTINCT p[1:len(p) - 1] AS q FROM f), range(0, len(q) + 1) t(g) "
                "UNION SELECT ''), "
                "sub AS (SELECT CASE WHEN contains(rel, '/') THEN regexp_replace(rel, '/[^/]*$', '') "
                "ELSE '' END AS parent, count(*) AS c FROM anc WHERE rel <> '' GROUP BY 1) "
                f"SELECT CASE WHEN a.rel = '' THEN '{root}' ELSE '{root}/' || a.rel END AS dir, "
                f"'g{generation}' AS sig, coalesce(d.n, 0)::INTEGER AS n_files, "
                "coalesce(d.s, 0)::BIGINT AS total_size, (coalesce(d.m, 0) * 1e9)::BIGINT AS mtime_ns, "
                "coalesce(sub.c, 0)::INTEGER AS n_subdirs, "
                f"(CASE WHEN a.rel = '' THEN 0 ELSE 1 + len(a.rel) - len(replace(a.rel, '/', '')) END "
                f"+ {ix.root.count('/')})::INTEGER AS depth "
                "FROM anc a LEFT JOIN d ON d.rel = a.rel LEFT JOIN sub ON sub.parent = a.rel "
                f"ORDER BY dir) TO '{_sq(cfg.dirs_parquet)}.new' (FORMAT PARQUET)")
        finally:
            con.close()
        # The swap: dirs first, the manifest last. Until the manifest lands
        # every reader answers from the previous generation's files.
        _platform.replace(cfg.dirs_parquet + ".new", cfg.dirs_parquet)
        store._write_manifest(cfg, {"updated": time.time(), "last_root": ix.root,
                                    "rows": total, "partitions": parts,
                                    "generation": generation})
        store._reclaim_partitions(cfg, keep=[p["file"] for p in parts]
                                  + [p["file"] for p in old.get("partitions") or []])
        query.forget_src_cols_for(cfg.dir)
    return {"rows": int(total), "bytes": int(size or 0),
            "newest": float(newest) if newest else None,
            "store_bytes": sum(os.path.getsize(os.path.join(cfg.files_dir, p["file"])) for p in parts)
            + os.path.getsize(cfg.dirs_parquet)}


# --- status -------------------------------------------------------------------------


def status() -> dict:
    """`{signed_in, env, state, rows, bytes, store_bytes, checked_at,
    fetched_at, error, selection, held, indexes: [...]}`. The top-level
    fields sum the indexes, for callers that only ask "is S3 search usable":
    `state` is absent | fetching | ready | error: `ready` once any copy is
    here, and also when no index is selected and none was ever downloaded
    (nothing is on its way, so nothing is "loading"; rows 0). An unselected
    index never makes it fetching or error. `selection` is "all"
    (nothing stored for this scope) or "custom"; `held` is True while first
    downloads wait for the onboarding picker (`selection` still reads "all"
    then).

    One row per index: `selected` is whether the sync keeps it current
    (`wanted`: while held, an index with no copy here reads False);
    `download_bytes`/`download_rows` are the server's snapshot (the download
    it would take, the objects in it; None until the index has one);
    `rows`/`bytes`/`newest` are its objects, their total size and the newest
    one's time; `version` is what the local copy holds and `server_version`
    what the server is at (a copy that is behind has the smaller one, and
    `error` says why when a sync failed; an unselected copy is never updated,
    so it can stay behind, and carries no error); `crawled` is False while
    the server has not finished its first listing; `store_bytes` is what the
    copy takes on this disk. An unselected index with no copy reads
    `absent`."""
    from fused_render import remote_index

    gw = gateway()
    picked = pick(gw)
    flags = {"selection": "all" if picked[0] is None else "custom", "held": picked[1]}
    if not extras.available("index"):
        return {"signed_in": signed_in(), "state": "error", "rows": 0, "fetched_at": None,
                "error": extras.message("index", FEATURE), **flags, "indexes": []}
    with _guard:
        syncing = _syncing | _queued
    rows = []
    by_id = {e["id"]: e for e in _entries(gw)}
    for ix in indexes():
        st = _state_read(ix)
        entry = by_id.get(ix.id) or {}
        snap = entry.get("snapshot") or {}
        ready = remote_index.open_store(ix) is not None
        selected = wanted(ix.id, picked, ready)
        # A stale `error` in an unselected index's state.json is about a sync
        # that no longer runs: it neither colours the row nor the total.
        error = (st.get("error") or None) if selected else None
        # A sync of an index removed meanwhile is ending without a store:
        # it reads as gone at once, not as fetching.
        busy = ix.id in syncing and selected
        state = ("ready" if ready else "fetching" if busy
                 else "error" if error else "absent")
        rows.append({"id": ix.id, "bucket": ix.bucket, "prefix": ix.prefix,
                     "url": f"s3://{ix.bucket}/{ix.prefix}", "is_public": ix.is_public,
                     "state": state, "syncing": busy, "selected": selected,
                     "download_bytes": snap.get("bytes"), "download_rows": snap.get("rows"),
                     "rows": int(st.get("rows") or 0) if ready else 0,
                     "version": st.get("version") if ready else None,
                     "server_version": entry.get("version"),
                     "crawled": bool(entry.get("crawled", True)),
                     "bytes": st.get("bytes") if ready else None,
                     "newest": st.get("newest") if ready else None,
                     "store_bytes": st.get("store_bytes") if ready else None,
                     "synced_at": st.get("synced_at") if ready else None,
                     "checked_at": st.get("checked_at"),
                     "error": error})
    ready = [r for r in rows if r["state"] == "ready"]
    state = ("ready" if ready else "fetching" if any(r["syncing"] for r in rows)
             or (not rows and _thread is not None and _pass_error is None and signed_in())
             else "error" if _pass_error or any(r["error"] for r in rows)
             # Nothing here and nothing on its way: every index was left out.
             else "ready" if rows and not any(r["selected"] for r in rows) else "absent")
    return {"signed_in": signed_in(), "state": state, **flags,
            "env": gw.scope[0] if gw is not None else None,
            "checked_at": _last_pass or None,
            "bytes": sum(r["bytes"] or 0 for r in ready),
            "store_bytes": sum(r["store_bytes"] or 0 for r in ready),
            "rows": sum(r["rows"] for r in ready),
            "fetched_at": max((r["synced_at"] or 0 for r in ready), default=None) or None,
            "error": _pass_error or next((r["error"] for r in rows if r["error"]), None),
            "indexes": rows}
