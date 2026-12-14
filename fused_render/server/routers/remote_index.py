"""/api/remote-index/* — search over the account's S3 bucket indexes
(backend: fused_render/remote_index.py, which documents the store).

The UI routes (/status, /rank) are gated on the canvases feature flag
(`canvases_enabled`) and never error for "off" or "not built yet": a search
box treats those as one condition, so they answer 200 with `enabled: false` /
`ready: false`. /search (the agent tool, at the bottom) errors instead.

- GET /status → `{enabled, state: "absent"|"fetching"|"ready"|"error",
  rows, fetched_at, error}`.
- GET /rank?q=&limit=&ranked=&under= → `{ready, hits: [{url, key, is_dir,
  size, mtime}], total, truncated}` — files and folders; a folder's key/url
  end in "/" and its size/mtime are null. `under` (an `s3://` folder
  address) scopes the search to that folder's subtree — the S3 folder
  view, with the local folder search's query grammar and `mode`/`pattern`
  in the answer; absent, the whole bucket (Home, the launcher), where
  `<bucket>/<text>` into a bucket with no copy here answers `ready` with
  no hits and `not_downloaded: [<index roots>]`. The query runs on a worker thread and is interrupted
  (duckdb `interrupt`) when the client disconnects, through the same
  `cancellable` / `CancelToken` machinery `/api/index/rank` uses; an
  abandoned request answers 499 to nobody.
- POST /sync (X-Fused) `{"id"}?` → `{ok}`: a sync pass now; with an id,
  that index is selected first. POST /select (X-Fused) `{"ids": [...]}` →
  `{ok}`: the whole selection of indexes kept on this machine
  (remote_buckets **Selection**). POST /remove (X-Fused) `{"id"}` → `{ok}`:
  that index out of the selection and its local copy deleted.
"""
from __future__ import annotations

import asyncio
import json
import logging

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import JSONResponse, Response

from fused_render import remote_access, remote_index
from fused_render.index.cancel import Cancelled, cancellable
from fused_render.remote_access import RemoteError, canonical_url
from fused_render.server.common import _require_fused
from fused_render.shell.prefs import canvases_enabled

logger = logging.getLogger(__name__)

router = APIRouter()

#: Default page size, mirroring the local home search's RANK_LIMIT.
RANK_LIMIT = 200

_NOT_READY = {"ready": False, "hits": [], "total": 0, "truncated": False}


def _error(message: str, code: str, status: int, fix: str | None = None) -> JSONResponse:
    body = {"error": message, "code": code}
    if fix:
        body["fix"] = fix
    return JSONResponse(body, status_code=status)


def _rank(q: str, limit: int, ranked: bool, token, under: tuple | None = None) -> dict:
    """`remote_index.rank`, after the (throttled) retry/refresh nudge: these
    routes are how a session that only searches keeps its index current."""
    remote_index.retry_if_needed()
    return remote_index.rank(q, limit, ranked, token, under=under)


@router.get("/api/remote-index/status")
def api_remote_index_status():
    if not canvases_enabled():
        return {"enabled": False, "state": "absent", "rows": 0,
                "fetched_at": None, "error": None, "signed_in": False, "indexes": []}
    try:
        remote_index.retry_if_needed()
        return {"enabled": True, **remote_index.status()}
    except Exception:  # noqa: BLE001 - details (local paths) stay in the log
        logger.exception("remote index status failed")
        return _error("could not read the Fused assets index state",
                      "internal", 500)


@router.get("/api/remote-index/rank")
async def api_remote_index_rank(request: Request, q: str = Query(default=""),
                                limit: str = Query(default=""),
                                ranked: str = Query(default="true"),
                                under: str = Query(default="")):
    if not canvases_enabled():
        return dict(_NOT_READY)
    # Parsed here rather than typed on the signature, so a malformed value
    # answers the contract's `{error, code}` body instead of FastAPI's 422.
    try:
        limit_n = int(limit) if limit.strip() else RANK_LIMIT
    except ValueError:
        return _error("'limit' must be an integer", "bad_url", 400)
    want_ranked = ranked.strip().lower() not in ("0", "false", "no", "off")
    scope = None
    if under.strip():
        from fused_render import remote_buckets

        try:
            bucket, key = remote_access.parse_url(under)
            remote_access.require_readable(bucket)
            prefix = key if (not key or key.endswith("/")) else key + "/"
            ix = await asyncio.to_thread(remote_buckets.resolve, bucket, prefix)
            if ix is None:
                # A folder only the Fused server lists (no index here): its
                # names, one level, matched as a plain substring.
                return await asyncio.to_thread(_live_rank, bucket, prefix, q, limit_n)
        except RemoteError as e:
            return _error(e.message, e.code, 400, e.fix)
        scope = (ix, prefix)
    async with cancellable(request) as token:
        try:
            return await asyncio.to_thread(_rank, q, limit_n, want_ranked, token, scope)
        except Cancelled:
            logger.debug("remote index rank %r abandoned by the client", q)
            return Response(status_code=499)
        except Exception:  # noqa: BLE001 - details (local paths) stay in the log
            logger.exception("remote index rank failed for %r", q)
            return _error("Fused assets search failed", "internal", 500)


# ---- /search: the agent tool `s3_search` --------------------------------------
#
# GET /search?q=&limit=            ranked search (`rank`), files and folders
# GET /search?path=&limit=&cursor= one level of a folder (`list_dir`), paged
#
# Exactly one of q / path (a blank value counts as absent); `cursor` only with
# path. Unlike /rank this one is for a tool, so every condition is an error:
# no `X-Fused: 1` 403 `forbidden`, flag off 403 `disabled`, store not ready 503 `index_not_ready` (after
# `retry_if_needed()`), bad input 400 `bad_url`, another bucket 400
# `unsupported_bucket`, a missing folder 404 `not_found`, a FILE given as
# `path` 400 `bad_url`. Answer:
# `{bucket, mode: "search"|"list", hits: [{url, is_dir, size, modified}],
#   truncated, cursor}` — `modified` ISO-8601 UTC or null, folders size null.
# In list mode `truncated` is "more pages follow" (cursor is not null).
# A `path` no index covers (any bucket, or `fd://`) is listed live by the
# Fused server instead (`remote_access.live_page`): the same answer with
# `live: true`, folders without size/files/modified, and no `summary`.
# Search mode adds `not_searched` (the `s3://` roots of indexes with no copy
# on this machine) when there are any, so an empty answer is not read as
# "no such file". `path` inside an index with no copy that no pass will fetch
# (left out of the selection, or held), and `q` = `<bucket>/<text>` into a
# bucket with no copy, are 409 `index_not_downloaded`, not a 503 to retry.

#: Hits per call when `limit` is absent, and the most one call returns.
SEARCH_LIMIT = 20
SEARCH_LIMIT_MAX = 200
# How many largest children and extensions a summary lists.
SUMMARY_TOP = 15


def _not_ready(ix=None) -> JSONResponse:
    """503 `index_not_ready`, or for an index with no copy here that no pass
    will fetch (left out of the selection, or held for the onboarding
    picker), 409 `index_not_downloaded`: "try again" would loop the agent."""
    from fused_render import remote_buckets

    if ix is not None and not remote_buckets.will_fetch(ix.id):
        return _error(f"The index of {canonical_url(ix.bucket, ix.prefix)} is not downloaded "
                      "on this machine (the user chose not to keep it).",
                      "index_not_downloaded", 409)
    remote_index.retry_if_needed()
    message = "The S3 file index is still loading. Try again in a moment."
    try:
        st = remote_index.status()
        if st.get("state") == "error" and st.get("error"):
            message = (f"The S3 file index could not be loaded: {st['error']}. "
                       "It will be retried.")
    except Exception:  # noqa: BLE001 - the explanation is best-effort
        logger.debug("remote index status unavailable", exc_info=True)
    return _error(message, "index_not_ready", 503)


def _hit(url: str, is_dir: bool, size, mtime, n_files=None) -> dict:
    """One hit. A search's folder hit has no size or time (null); a listing's
    folder hit has its whole subtree's: `size` in bytes, `files` and the
    newest file's `modified` (remote_index.list_dir)."""
    hit = {"url": url, "is_dir": is_dir, "size": size,
           "modified": None if mtime is None else remote_access.iso_utc(mtime)}
    if is_dir:
        hit["files"] = n_files
    return hit


def _summary(ix, bucket: str, prefix: str) -> dict | JSONResponse:
    remote_index.retry_if_needed()
    out = remote_index.summary(ix, prefix, SUMMARY_TOP)
    if out is None:
        return _not_ready(ix)
    if prefix and not out["files"] and remote_index.has_dir(ix, prefix) is False:
        return _error(f"{canonical_url(bucket, prefix)} does not exist", "not_found", 404)
    iso = remote_access.iso_utc
    return {"bucket": bucket, "mode": "summary", "url": canonical_url(bucket, prefix),
            "files": out["files"], "bytes": out["bytes"],
            "newest": None if out["newest"] is None else iso(out["newest"]),
            "largest": [{"url": canonical_url(bucket, c["key"]), "is_dir": c["is_dir"],
                         "bytes": c["bytes"], "files": c["files"],
                         "newest": None if c["newest"] is None else iso(c["newest"])}
                        for c in out["children"]],
            "extensions": out["extensions"],
            "index_fetched": None if not out["index_fetched_at"] else iso(out["index_fetched_at"])}


def _search_list(ix, bucket: str, prefix: str, cursor: str | None, limit: int,
                 file_key: str | None) -> dict | JSONResponse:
    remote_index.retry_if_needed()
    try:
        page = remote_index.list_dir(ix, prefix, cursor, limit)
    except ValueError:
        return _error("the listing cursor is not valid", "bad_url", 400)
    if page is None:
        return _not_ready(ix)
    entries = page.get("entries") or []
    nxt = page.get("cursor") or None
    if not entries and not nxt and prefix and remote_index.has_dir(ix, prefix) is False:
        if file_key and remote_index.has_file(ix, file_key):
            return _error("that is a file, not a folder: read it with s3_read, "
                          "or list its parent folder", "bad_url", 400)
        return _error(f"{canonical_url(bucket, prefix)} does not exist", "not_found", 404)
    return {"bucket": bucket, "mode": "list",
            "hits": [_hit(canonical_url(bucket, e["key"]), bool(e["is_dir"]),
                          e.get("size"), e.get("mtime"), e.get("n_files")) for e in entries],
            "truncated": nxt is not None, "cursor": nxt}


def _live_rank(bucket: str, prefix: str, q: str, limit: int) -> dict:
    """`/rank` for a folder no index covers: the live listing's own entries
    whose name holds `q` (case folded) — one level, not the subtree, since
    nothing here can walk a bucket. Same answer shape as an indexed rank."""
    entries, _ = _list_live(bucket, prefix)
    needle = q.strip().lower()
    found = [e for e in entries if needle in e["name"].lower()]
    return {"ready": True, "total": len(found), "truncated": len(found) > limit,
            "mode": "substring", "pattern": q.strip(),
            "hits": [{"url": canonical_url(bucket, e["key"]), "key": e["key"],
                      "is_dir": e["is_dir"], "size": e["size"], "mtime": e["mtime"]}
                     for e in found[:limit]]}


def _list_live(bucket: str, prefix: str) -> tuple[list[dict], bool]:
    """`remote_buckets.list_live`, a refusal as `unsupported_bucket` (like
    `remote_access.live_page`)."""
    from fused_render import remote_buckets

    try:
        return remote_buckets.list_live(bucket, prefix)
    except remote_buckets.GatewayError:
        raise RemoteError("unsupported_bucket",
                          f"Fused could not list {canonical_url(bucket, prefix)}.") from None


def _live_list(bucket: str, prefix: str, cursor: str | None, limit: int) -> dict | JSONResponse:
    try:
        page, nxt, capped = remote_access.live_page(bucket, prefix, cursor, limit)
    except RemoteError as e:
        status = 404 if e.code == "not_found" else 400
        return _error(e.message, e.code, status, e.fix)
    from fused_render import remote_buckets

    # `capped`: the folder holds more than one live listing keeps; the pages
    # end at that many entries, so the listing is not the whole folder.
    return {"bucket": bucket, "mode": "list", "live": True,
            **({"capped": remote_buckets.LIST_MAX} if capped else {}),
            "hits": [_hit(canonical_url(bucket, e["key"]), e["is_dir"], e["size"], e["mtime"])
                     for e in page],
            "truncated": nxt is not None, "cursor": nxt}


@router.get("/api/remote-index/search")
async def api_remote_index_search(request: Request, q: str = Query(default=""),
                                  path: str = Query(default=""),
                                  limit: str = Query(default=""),
                                  cursor: str = Query(default=""),
                                  summary: str = Query(default=""),
                                  x_fused: str | None = Header(default=None)):
    # Only fused-render's own tool server calls this (it sends X-Fused).
    if _require_fused(x_fused) is not None:
        return _error("missing or invalid X-Fused header", "forbidden", 403)
    if not canvases_enabled():
        return _error("the Fused integration is off — turn on Fused Workbench in Preferences",
                      "disabled", 403)
    has_q, has_path = bool(q.strip()), bool(path.strip())
    if has_q == has_path:
        return _error("give exactly one of 'q' (search) or 'path' (list a folder)",
                      "bad_url", 400)
    if cursor and not has_path:
        return _error("'cursor' continues a folder listing; it needs 'path'", "bad_url", 400)
    want_summary = summary.strip().lower() in ("1", "true", "yes")
    if want_summary and (not has_path or cursor):
        return _error("'summary' sums one folder: give it with 'path' and no 'cursor'",
                      "bad_url", 400)
    try:
        limit_n = int(limit) if limit.strip() else SEARCH_LIMIT
    except ValueError:
        return _error("'limit' must be an integer", "bad_url", 400)
    if limit_n < 1:
        return _error("'limit' must be at least 1", "bad_url", 400)
    limit_n = min(limit_n, SEARCH_LIMIT_MAX)

    if has_path:
        from fused_render import remote_buckets

        try:
            bucket, key = await asyncio.to_thread(remote_access.resolve_address, path)
            remote_access.require_readable(bucket)
            ix = await asyncio.to_thread(remote_buckets.resolve, bucket, key)
        except RemoteError as e:
            return _error(e.message, e.code, 400, e.fix)
        if len(cursor) > 4096:
            return _error("the listing cursor is not valid", "bad_url", 400)
        prefix = key if (not key or key.endswith("/")) else key + "/"
        if ix is None:
            if want_summary:
                return _error(f"{canonical_url(bucket, prefix)} has no index, so it cannot be "
                              "summed; list it with `path` instead (sizes of files only)",
                              "bad_url", 400)
            return await asyncio.to_thread(_live_list, bucket, prefix, cursor or None, limit_n)
        if want_summary:
            try:
                return await asyncio.to_thread(_summary, ix, bucket, prefix)
            except Exception:  # noqa: BLE001 - details (local paths) stay in the log
                logger.exception("remote index summary failed for %r", prefix)
                return _error("summing the S3 folder failed", "internal", 500)
        try:
            return await asyncio.to_thread(_search_list, ix, bucket, prefix, cursor or None,
                                           limit_n, prefix[:-1] if prefix != key else None)
        except Exception:  # noqa: BLE001 - details (local paths) stay in the log
            logger.exception("remote index listing failed for %r", prefix)
            return _error("listing the S3 folder failed", "internal", 500)

    async with cancellable(request) as token:
        try:
            out = await asyncio.to_thread(_rank, q, limit_n, True, token)
        except Cancelled:
            logger.debug("remote index search %r abandoned by the client", q)
            return Response(status_code=499)
        except Exception:  # noqa: BLE001 - details (local paths) stay in the log
            logger.exception("remote index search failed for %r", q)
            return _error("searching the S3 file index failed", "internal", 500)
    if not out.get("ready"):
        return await asyncio.to_thread(_not_ready)
    if out.get("not_downloaded") and not out["hits"]:
        # `<bucket>/<text>` into a bucket with no copy here: say so rather
        # than answer "nothing found" (or search the text everywhere else).
        return _error(f"The index of {', '.join(out['not_downloaded'])} is not downloaded on "
                      "this machine.", "index_not_downloaded", 409)
    answer = {"bucket": None, "mode": "search",
              "hits": [_hit(h["url"], bool(h["is_dir"]), h.get("size"), h.get("mtime"))
                       for h in out["hits"]],
              "truncated": bool(out.get("truncated")), "cursor": None}
    missing = await asyncio.to_thread(_not_searched)
    if missing:
        answer["not_searched"] = missing
    return answer


def _not_searched() -> list[str]:
    """The roots of the indexes `rank` could not read (no copy here)."""
    from fused_render import remote_buckets

    return [canonical_url(ix.bucket, ix.prefix) for ix in remote_buckets.indexes()
            if remote_index.open_store(ix) is None]


async def _body(request: Request):
    """The JSON body, or None when there is none; parsed by hand so a bad one
    is the contract's 400 `bad_url`, not FastAPI's 422 (and a bodiless POST,
    which is what /sync always was, stays valid). Raises ValueError."""
    raw = await request.body()
    if not raw.strip():
        return None
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise ValueError("the request body is not JSON") from None


def _refused(x_fused: str | None) -> JSONResponse | None:
    if _require_fused(x_fused) is not None:
        return _error("missing or invalid X-Fused header", "forbidden", 403)
    if not canvases_enabled():
        return _error("the Fused integration is off — turn on Fused Workbench in Preferences",
                      "disabled", 403)
    return None


@router.post("/api/remote-index/sync")
async def api_remote_index_sync(request: Request, x_fused: str | None = Header(default=None)):
    """Read the manifest and sync every selected index that moved, now
    ("refresh now"). Body `{"id"}` (optional) first makes sure that index is
    selected (`remote_buckets.want`): the s3:// page's per-bucket sync."""
    refused = _refused(x_fused)
    if refused is not None:
        return refused
    from fused_render import remote_buckets

    try:
        body = await _body(request)
    except ValueError:
        body = False
    if body is None or (isinstance(body, dict) and body.get("id") is None):
        await asyncio.to_thread(remote_buckets.kick)
        return {"ok": True}
    ident = body.get("id") if isinstance(body, dict) else None
    if not isinstance(ident, str) or not ident:
        return _error('the request body must be empty or {"id": "<index id>"}', "bad_url", 400)
    if not await asyncio.to_thread(remote_buckets.want, ident):
        return _error(f"no index {ident!r} for this account", "not_found", 404)
    return {"ok": True}


@router.post("/api/remote-index/remove")
async def api_remote_index_remove(request: Request, x_fused: str | None = Header(default=None)):
    """Take one index off this machine (`{"id"}`): out of the selection, its
    store deleted, a download of it in flight dropped (`remote_buckets.
    remove`). `sync {"id"}` later downloads it again."""
    refused = _refused(x_fused)
    if refused is not None:
        return refused
    try:
        body = await _body(request)
    except ValueError:
        body = None
    ident = body.get("id") if isinstance(body, dict) else None
    if not isinstance(ident, str) or not ident:
        return _error('the request body must be {"id": "<index id>"}', "bad_url", 400)
    from fused_render import remote_buckets

    if not await asyncio.to_thread(remote_buckets.remove, ident):
        return _error(f"no index {ident!r} for this account", "not_found", 404)
    return {"ok": True}


@router.post("/api/remote-index/select")
async def api_remote_index_select(request: Request, x_fused: str | None = Header(default=None)):
    """Store which indexes this machine keeps (`{"ids": [...]}`, the whole
    selection; ids not in the manifest are dropped) and kick a pass. The
    onboarding picker's Save, and what ends its hold."""
    refused = _refused(x_fused)
    if refused is not None:
        return refused
    try:
        body = await _body(request)
    except ValueError:
        body = None
    ids = body.get("ids") if isinstance(body, dict) else None
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
        return _error('the request body must be {"ids": ["<index id>", …]}', "bad_url", 400)
    from fused_render import remote_buckets

    await asyncio.to_thread(remote_buckets.select, ids)
    return {"ok": True}
