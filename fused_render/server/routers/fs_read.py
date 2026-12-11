import asyncio
import email.utils
import itertools
import json
import mimetypes
import os
import stat
import subprocess
import sys
import time

from fastapi import APIRouter, Body, Header, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    Response,
    StreamingResponse,
)
from starlette.concurrency import iterate_in_threadpool, run_in_threadpool

from fused_render import _platform
from fused_render import netlog
from fused_render.server import dirpicker
from fused_render.server.common import _error, _require_fused, logger
from fused_render.server.gitignore import _git_ignored_cached, _is_repo_root
from fused_render.server import git_status
# The tuning knobs (`_CONDITIONS_TTL_S`, the `WALK_*`/`LIST_*`
# caps) are read through their DEFINING module below — `_server_templates._CONDITIONS_TTL_S`
# and friends — never re-bound here by `from … import`. Each of those modules says
# in a comment that the knob "is a module attribute so tests can override it", and
# a by-value copy in this module makes that promise a lie for every read on this
# side of the split: the override silently does nothing, which is how a
# cap/TTL test passes while exercising the production value. Importing the module
# also means the WRONG seam (`setattr(fs_read, "WALK_MAX_ENTRIES", …)`) raises
# AttributeError instead of quietly doing nothing. D178 is the same bug
# (`_STAT_CACHE_GEN`) caught during this split, so it is a known pattern.
#
# CACHES and SENTINELS stay by-value on purpose: a dict is the same object either
# way, and `_WALK_TRUNCATED` is compared with `is`, so a re-bound copy would break
# identity rather than merely go stale. EXCEPTION: `_CONDITIONS_CACHE` is read
# through its defining module (`_server_templates._CONDITIONS_CACHE`) like the
# TTL knobs — tests reload `fused_render.server.templates`, which rebinds a
# fresh dict there, and a by-value copy here would keep serving the orphaned
# pre-reload cache.
from fused_render.shell import fda as shell_fda
from fused_render.server.fs_stat import _fs_stat
from fused_render.server.proxy import _harden_raw, _is_document_load
from fused_render.server import templates as _server_templates
from fused_render.server.templates import (
    _conditions_payload,
    _conditions_toml_stamp,
    _conditions_toml_unchanged,
    _prefs_mtime,
)
from fused_render.server import walk as _server_walk
from fused_render.server.walk import (
    _WALK_TRUNCATED,
    _list_response,
    _sort_entries,
    _walk_bfs,
)
from fused_render.server.watch import _WATCH_REGISTRY

router = APIRouter()



# GET /api/templates/registry moved to templates_api.py (extended §2.2
# shape) and registered via templates_router above.

@router.get("/api/fs/stat")
def api_fs_stat(path: str):
    return _fs_stat(path)

@router.get("/api/fs/roots")
def api_fs_roots():
    """The filesystem roots to browse from: one entry per drive letter on
    Windows, the single `/` elsewhere. Windows has no folder that lists its
    drives, so the explorer asks here (and `/api/config`'s `fs_roots` carries
    the same paths for the first paint). `kind` is `fixed` / `removable` /
    `network` / `cdrom` / `ramdisk`, or `""` when the OS does not say. No drive
    is opened: a disconnected network drive or an empty card reader is listed,
    and says so when it is browsed."""
    from fused_render import _platform, paths as _paths

    entries = []
    for root in _paths.list_roots():
        kind = ""
        if _platform.IS_WINDOWS:
            try:
                from fused_render import _win32_paths
                kind = _win32_paths.drive_kind(root)
            except Exception:  # noqa: BLE001 - the listing matters more than the label
                kind = ""
        entries.append({"path": root, "name": root.rstrip("/") or "/", "kind": kind})
    return {"roots": entries}


def _drives_listing(path: str, *, windows: bool | None = None, roots=None):
    """On Windows, the listing of `/`: one folder row per drive, or None for
    any other path and on any other OS.

    Windows has no folder that holds its drives, and `/` there would otherwise
    list whichever drive the server happens to run from, under paths (`/Users`)
    that are a second spelling of `C:/Users`. So `/` is the explorer's "This
    PC". A row is named `C:`; the shell joins that to `/C:`, which its URL
    codec decodes to `C:/` and which `path_guard` rewrites on the way in.
    `windows` and `roots` are injectable."""
    from fused_render import _platform, paths as _paths

    if not (_platform.IS_WINDOWS if windows is None else windows):
        return None
    if path not in ("/", "\\"):
        return None
    if roots is None:
        roots = _paths.list_roots(windows=True)
    entries = [{"name": r.rstrip("/"), "is_dir": True, "size": None, "mtime": 0,
                "ignored": False} for r in roots]
    return _list_response("/", entries, False, None)


@router.get("/api/fs/conditions")
def api_fs_conditions(path: str):
    # Deferred condition.py evaluation (SPEC CT-12): stat marks gated
    # templates `conditional`; this resolves them while the client already
    # renders the first unconditional template.
    #
    # This does NOT gate first paint, on either side. Server-side it's a
    # sync `def`, so FastAPI runs it in the threadpool.
    # Client-side the frontend fetches it from a background useEffect
    # (Preview.tsx `useConditions`) and renders every unconditional
    # template while the verdict is still `null` — the gated ones just show
    # a spinner until it lands. So no change on the render path is needed.
    #
    # Re-navigating to the same directory would otherwise re-pay the full
    # gate-evaluation cost, so a short check-on-read TTL cache serves a
    # recent verdict. Only success payloads (plain dicts) are cached; error
    # responses (_error -> JSONResponse) are always recomputed.
    # Keyed on prefs.json's mtime, and on a node-shaped path's canvas.toml
    # mtime too (`_CONDITIONS_CACHE`'s comment): a row added there makes the
    # file a node. The shape is worked out on a miss only.
    pm = _prefs_mtime()
    cached = _server_templates._CONDITIONS_CACHE.get(path)
    if (cached is not None
            and time.monotonic() - cached[0] < _server_templates._CONDITIONS_TTL_S
            and cached[1] == pm
            and _conditions_toml_unchanged(cached[2])):
        return cached[3]
    # Stamped BEFORE the gates run: a canvas.toml written while they do
    # makes the stored verdict miss next time rather than outlive the write.
    stamp = _conditions_toml_stamp(path)
    result = _conditions_payload(path)
    if isinstance(result, dict):
        _server_templates._CONDITIONS_CACHE[path] = (time.monotonic(), pm, stamp, result)
    return result

@router.get("/api/fs/list")
def api_fs_list(path: str, cursor: str | None = None):
    # Every response carries `truncated` (the listing is a partial page) and
    # `cursor` (always None: a local scandir can't resume).
    drives = _drives_listing(path)
    if drives is not None:
        return drives
    if not os.path.isdir(path):
        return _error(f"not a directory: {path}", status=400)
    # Opening a folder is the signal that its slice of the index has to be
    # fresh, and this is the only request that says so on every platform. The
    # check is thrown onto a background thread and throttled to one at a time
    # (routers/index.note_folder_opened) — nothing about this listing waits on
    # it. Imported lazily and looked up through the module so the seam stays
    # patchable, and so a listing does not pull the index package in.
    try:
        from fused_render.server.routers import index as _index_router
        _index_router.note_folder_opened(path)
    except Exception:  # noqa: BLE001 - a listing must not fail on housekeeping
        logger.exception("could not note %s for the index freshness check", path)
    entries = []
    # scandir over listdir+per-entry stat/isdir: the readdir already carries
    # each entry's type, so is_dir() is free and stat() is a single call —
    # the old loop did two stats per entry (os.stat + os.path.isdir's own
    # stat). Both follow symlinks, matching the previous
    # os.stat/os.path.isdir behavior.
    #
    # islice caps consumption at LIST_MAX_ENTRIES: a directory with a
    # million entries would otherwise build a million-entry JSON response.
    # Read one past the cap to detect overflow, then trim.
    try:
        with os.scandir(path) as it:
            dents = list(itertools.islice(it, _server_walk.LIST_MAX_ENTRIES + 1))
    except OSError as e:
        # A PermissionError here is the moment the Full Disk Access warning
        # becomes worth showing (shell/fda.py) — on macOS a TCC deny lands as
        # exactly this EPERM, sometimes with no prompt ever shown. refused()
        # is the one place that records it AND shapes the 403 the explorer
        # keys its card on, same as stat (fs_stat.py) and read below.
        if isinstance(e, PermissionError):
            return shell_fda.refused(path, e)
        return _error(f"cannot read directory {path}: {e}", status=400)
    truncated = len(dents) > _server_walk.LIST_MAX_ENTRIES
    if truncated:
        dents = dents[:_server_walk.LIST_MAX_ENTRIES]
    for de in dents:
        try:
            if _server_walk._win_protected(de):
                # Windows hidden+system entries (the deny-ACL Documents\\My
                # Videos compat junction, $Recycle.Bin): Explorer hides these,
                # and scanning into one raises WinError 5.
                continue
            st = de.stat()
            is_dir = de.is_dir()
        except OSError:
            continue  # unreadable entries skipped silently
        entries.append(
            {
                "name": de.name,
                "is_dir": is_dir,
                "size": None if is_dir else st.st_size,
                "mtime": st.st_mtime,
            }
        )
    names = [e["name"] for e in entries]
    ignored = _git_ignored_cached(path, names)
    # Git tinting for the row NAMES, alongside the gitignore dimming for whole
    # rows. Both are one batched `git` call for the listing and both degrade to
    # nothing, so a folder outside a repo — or a machine without git — pays two
    # cheap negatives and renders exactly as it did before either existed.
    statuses = git_status.listing_statuses(path, names)
    # A plain fact, independent of the dirty mark (the frontend shows the badge
    # only on clean rows): commits made locally but not yet on the branch's
    # upstream, counted per entry. Absent unless > 0.
    ahead = git_status.listing_unpushed(path, names)
    for e in entries:
        e["ignored"] = e["name"] in ignored
        n_ahead = ahead.get(e["name"])
        if n_ahead:
            e["git_ahead"] = n_ahead
        status = statuses.get(e["name"])
        # Absent rather than null when there is nothing to say: the field is
        # optional on the wire, and an older shell that has never heard of it
        # keeps working unchanged.
        if status is not None:
            e["git"] = status
    # _sort_entries: dirs first, case-insensitive by name, exact name as a
    # deterministic tiebreak (same order for all three list routes).
    return _list_response(path, _sort_entries(entries), truncated, None)

# Poll request.is_disconnected() once every this many walked entries. The
# explorer search fires a fresh /api/fs/walk on each keystroke and abandons
# the previous one; without this the superseded walk would keep enumerating
# until it hit a cap. Checked
# between entries only — a single blocking directory listing can't be
# interrupted mid-call (same best-effort caveat as WALK_FLUSH_INTERVAL_S).
WALK_DISCONNECT_CHECK_EVERY = 64

@router.get("/api/fs/walk")
async def api_fs_walk(request: Request, path: str, hidden: str = "0", stream: str = "0"):
    # Recursive listing of a directory subtree, for the explorer search
    # (flat, ranked client-side). Walks BREADTH-FIRST so shallow entries —
    # the ones a search almost always targets — are all emitted before any
    # deep subtree can exhaust the WALK_MAX_ENTRIES cap (the old
    # depth-first walk let one big sibling starve every later one). Prunes
    # WALK_IGNORE_DIRS entirely (see _walk_bfs — which is why walk entries
    # carry no `ignored` dimming flag: the walk never consults .gitignore at
    # all, so there is no verdict to carry), emits WALK_LEAF_DIR_SUFFIXES
    # packages without descending, never follows symlinks, and skips
    # unreadable entries silently (matches /api/fs/list). `rel` is
    # posix-relative to `path`.
    #
    # The walk is bounded on three axes so a search-as-you-type over a big
    # root can't kick off an unbounded enumeration: entry count
    # and DEPTH (both enforced inside _walk_bfs — see its caps), and the HTTP
    # request lifetime (if the client abandons this keystroke we stop pulling
    # from the walk; see WALK_DISCONNECT_CHECK_EVERY). The blocking walk runs
    # in a threadpool (iterate_in_threadpool) so this async route can poll for
    # disconnect without stalling the event loop.
    #
    # `hidden=1` (explicit intent: the user typed a dot-leading query)
    # includes dot-files and descends into dot-dirs. WALK_IGNORE_DIRS and
    # the leaf rules apply regardless — those trees are noise, not "hidden
    # data", and letting hidden=1 descend into
    # node_modules or a repo's .git would flood the results with
    # machine-managed junk. `.git` is emitted as ONE undescended entry (it is a
    # leaf name, so the index has a row for it and the two corpora agree);
    # everything under it stays out either way.
    #
    # `stream=1` returns NDJSON: zero or more `{"entries": [...]}` batch
    # lines (WALK_BATCH_SIZE each) followed by exactly one terminal
    # `{"done": true, "truncated": bool, "total": n}` line. The client
    # scores batches as they arrive, so first results paint while the walk
    # is still running. Without `stream=1` the response is the original
    # single-JSON shape, unchanged for old clients.
    include_hidden = hidden == "1"
    if not await asyncio.to_thread(os.path.isdir, path):
        return _error(f"not a directory: {path}", status=400)
    max_entries = _server_walk.WALK_MAX_ENTRIES
    max_depth = _server_walk.WALK_MAX_DEPTH_LOCAL
    walker = _walk_bfs(path, include_hidden, max_entries=max_entries, max_depth=max_depth)

    def _pull_first():
        try:
            return next(walker), True
        except StopIteration:
            return None, False

    first, have_first = await run_in_threadpool(_pull_first)

    def _items():
        if have_first:
            yield first
        yield from walker

    if stream != "1":
        entries = []
        truncated = False
        seen = 0
        async for entry in iterate_in_threadpool(_items()):
            seen += 1
            if seen % WALK_DISCONNECT_CHECK_EVERY == 0 and await request.is_disconnected():
                break  # client abandoned this keystroke — stop the walk
            if entry is _WALK_TRUNCATED:
                truncated = True  # a dir was cut / skipped (partial coverage)
                continue
            entries.append(entry)
            if len(entries) >= max_entries:
                truncated = True
                break
        return {"path": path, "entries": entries, "truncated": truncated}

    async def ndjson():
        batch = []
        total = 0
        truncated = False
        seen = 0
        last_flush = time.monotonic()
        async for entry in iterate_in_threadpool(_items()):
            seen += 1
            if seen % WALK_DISCONNECT_CHECK_EVERY == 0 and await request.is_disconnected():
                return  # client abandoned this keystroke — stop the walk
            if entry is _WALK_TRUNCATED:
                truncated = True
                continue
            batch.append(entry)
            total += 1
            now = time.monotonic()
            if (len(batch) >= _server_walk.WALK_BATCH_SIZE
                    or now - last_flush >= _server_walk.WALK_FLUSH_INTERVAL_S):
                yield json.dumps({"entries": batch}) + "\n"
                batch = []
                last_flush = now
            if total >= max_entries:
                truncated = True
                break
        if batch:
            yield json.dumps({"entries": batch}) + "\n"
        yield json.dumps({"done": True, "truncated": truncated, "total": total}) + "\n"

    return StreamingResponse(ndjson(), media_type="application/x-ndjson")

@router.api_route("/api/fs/raw", methods=["GET", "HEAD"])
async def api_fs_raw(path: str, request: Request, base: str | None = None,
                     pooled: str | None = None):
    # Every response this route can produce goes through _harden_raw: the
    # read has two exits (HEAD and the local file) and both can put a
    # scriptable content-type on this origin, so the hardening lives at the
    # single choke point rather than being repeated.
    resp = _harden_raw(
        await _api_fs_raw_read(path, request, base, pooled), request)
    # A downloaded S3 object is untrusted bucket content: `sandbox` keeps it
    # inert even if some load path renders it as a document (fetch() of the
    # bytes is unaffected).
    from fused_render import remote_fetch
    full = path if (os.path.isabs(path) or not base) else os.path.join(os.path.dirname(base), path)
    if 200 <= resp.status_code < 300 and remote_fetch.in_cache(full):
        resp.headers["content-security-policy"] = "sandbox"
    return resp

async def _api_fs_raw_read(path: str, request: Request, base: str | None,
                           pooled: str | None):
    # Page-relative resolution (SPEC RH-1): a *relative* `path` is resolved against
    # the directory of `base` — the page's own absolute path, sent by the runtime's
    # fused.rawUrl(), the same contract /api/run uses via `html` (see the resolve at
    # the top of api_run). An absolute `path` is used verbatim (base ignored). This is
    # what lets one `fused.rawUrl("data/x.json")` call resolve locally here AND, when
    # the page is hosted, against the bundle's _asset route by the same key.
    if base and not os.path.isabs(path):
        path = os.path.normpath(os.path.join(os.path.dirname(base), path))
    # Not _stat_or_none here: it folds EVERY OSError into "missing", and on a
    # TCC-denied path the stat itself raises EPERM — the file would 404 as
    # "no such file" when it exists and was refused, and the Full Disk Access
    # warning (shell/fda.py) would never hear about it.
    try:
        st = await asyncio.to_thread(os.stat, path)
    except PermissionError as e:
        return shell_fda.refused(path, e)
    except OSError:
        # Any other OSError keeps the historical _stat_or_none contract:
        # ENOENT, ENOTDIR, ELOOP and friends all report as missing.
        return _error(f"no such file: {path}", status=404)
    if not stat.S_ISREG(st.st_mode):
        return _error(f"no such file: {path}", status=404)
    # Probe-open before handing the path to FileResponse: a TCC-denied file
    # would otherwise raise PermissionError inside Starlette's response send —
    # a generic 500, and the Full Disk Access warning (shell/fda.py) never
    # hears about the one failure it exists to explain. The probe is a single
    # open/close on a file the stat above already confirmed exists.
    try:
        await asyncio.to_thread(lambda: open(path, "rb").close())
    except PermissionError as e:
        return shell_fda.refused(path, e)
    except OSError:
        # A non-permission open failure (EIO, a file racing away) keeps its
        # previous behavior: FileResponse surfaces it as the send-time error.
        pass
    media_type, _ = mimetypes.guess_type(path)
    if request.method == "HEAD":
        # Same stat + permission handling as the GET above (so a TCC-denied
        # file is the shell_fda 403 for HEAD too); answered from st_size.
        return Response(status_code=200, headers={
            "content-length": str(st.st_size),
            "content-type": media_type or "application/octet-stream",
            "accept-ranges": "bytes",
            "last-modified": email.utils.formatdate(st.st_mtime, usegmt=True),
            "vary": _RAW_VARY,  # same keying as the GET below
        })
    # Hand FileResponse the stat we already took: it then sets its ETag /
    # Last-Modified from it (no second stat), and the validators we compare
    # below are byte-for-byte the ones it would send — whatever Starlette's
    # own etag recipe is in this version, we never re-derive it.
    resp = FileResponse(path, media_type=media_type or "application/octet-stream",
                        stat_result=st)
    # Conditional GET. FileResponse sends validators but never answers 304
    # itself, so the browser's revalidation of a cached raw file (images,
    # data files a page re-reads) re-downloaded the whole body every time.
    # Every native window shares WebKit's 6-connection HTTP/1.1 pool per
    # host:port (measured 2026-10-08), so a short 304 frees a slot sooner.
    # If-None-Match wins over If-Modified-Since (RFC 9110 §13.2.2).
    #
    # Vary on the fetch destination so a cache entry stored for one dest (an
    # <img> at an .svg, served as image/svg+xml) is never reused for another
    # (an iframe/navigation, which _harden_raw would have downgraded to
    # text/plain). And never 304 a document load at all: _harden_raw passes
    # 3xx through untouched, so a 304 would let the browser render whatever
    # body it cached — possibly the un-downgraded svg/html — as a first-party
    # document, the exact hole _harden_raw closes. Document loads always get
    # the full, hardened 200.
    resp.headers["vary"] = _RAW_VARY
    if (not _is_document_load(request)
            and _not_modified(request, resp.headers.get("etag"), st.st_mtime)):
        return Response(status_code=304, headers={
            "etag": resp.headers["etag"],
            "last-modified": resp.headers["last-modified"],
            "vary": _RAW_VARY,
            # _harden_raw skips 3xx, so set it here: the 304's headers merge
            # into the cached entry and must not drop nosniff.
            "x-content-type-options": "nosniff",
        })
    return resp


_RAW_VARY = "Sec-Fetch-Dest, Sec-Fetch-Mode"


def _not_modified(request: Request, etag: str | None, mtime: float) -> bool:
    inm = request.headers.get("if-none-match")
    if inm is not None:
        if not etag:
            return False
        # Weak comparison (RFC 9110 §13.1.2): a W/ prefix on either side is
        # ignored for a GET's If-None-Match.
        strip = lambda t: t.strip().removeprefix("W/")
        tags = {strip(t) for t in inm.split(",")}
        return "*" in tags or strip(etag) in tags
    ims = request.headers.get("if-modified-since")
    if ims:
        try:
            since = email.utils.parsedate_to_datetime(ims).timestamp()
        except (TypeError, ValueError, IndexError, OverflowError):
            return False
        # HTTP dates have whole-second resolution; Last-Modified truncates.
        return int(mtime) <= since
    return False

@router.websocket("/api/fs/events")
@netlog.tracked_ws("fs-events")
async def api_fs_events(ws: WebSocket):
    # File-change feed (SPEC §13.2), WebSocket not SSE (D74): every rendered
    # pane holds one of these open for the lifetime of the page, and SSE
    # rides ordinary HTTP/1.1 — Chrome caps those at 6 per origin, so a
    # 6-pane panel pinned every socket and all later fetches (/api/run!)
    # queued browser-side forever. WebSockets live in a separate, much
    # larger connection pool. Messages are JSON: {path, mtime} on change,
    # {keepalive: true} every 15 s (WF-3).
    #
    # Stat mechanics live in the module-level _WATCH_REGISTRY, NOT here:
    # every socket watching a given path shares ONE ticker (so a panel of
    # panes previewing the same file makes one stat per interval,
    # not one per pane), stats run off the event loop with a hard timeout
    # so a hung stat can't freeze the server, and a stat already
    # in flight is never stacked on. This handler just plumbs each path's queue to the
    # socket and emits keepalives.
    await ws.accept()
    paths = ws.query_params.getlist("path")

    queue: asyncio.Queue = asyncio.Queue()
    entries = [await _WATCH_REGISTRY.subscribe(p, queue) for p in paths]

    async def pump():
        # Forward change messages; a 15s idle gap emits a keepalive (WF-3).
        while True:
            try:
                msg = await asyncio.wait_for(queue.get(), timeout=15)
            except asyncio.TimeoutError:
                await ws.send_text(json.dumps({"keepalive": True}))
                continue
            await ws.send_text(msg)

    pumper = asyncio.create_task(pump())
    try:
        # Drain the receive side purely to learn about disconnect; the
        # pump loop alone would only notice on its next send.
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
    except WebSocketDisconnect:
        pass
    finally:
        pumper.cancel()
        for entry in entries:
            _WATCH_REGISTRY.unsubscribe(entry, queue)

def _git_repo_payload(path: str):
    """Whether `path` is the work-tree root of a git repository.

    Backs the Compress submenu's two git formats, which only make sense at a
    repo root (see gitignore._is_repo_root). It is a `git` subprocess, so it
    is deliberately NOT part of the stat payload: it runs on submenu hover,
    once, instead of on every right-click of every row."""
    if not path or not os.path.isabs(path):
        return _error("'path' must be an absolute filesystem path")
    return {"path": path, "is_repo_root": _is_repo_root(path)}


@router.get("/api/fs/git-repo")
def api_fs_git_repo(path: str):
    return _git_repo_payload(path)

@router.post("/api/fs/reveal")
def api_fs_reveal(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    # Open the path in the OS file manager (Finder / Explorer / xdg).
    # Browsers block file:// navigation from http pages, so the breadcrumb's
    # reveal button goes through the server, which is local-only.
    # A file is revealed selected inside its folder; a directory is opened
    # (or, with `select`, revealed like a file).
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    path = body.get("path")
    if not path or not os.path.isabs(path):
        return _error("'path' must be an absolute filesystem path")
    if not os.path.exists(path):
        return _error(f"no such path: {path}", status=404)

    # `select`: a directory too is shown selected in its parent folder (the
    # explorer's flat "Reveal in Finder" on an app or canvas), not opened.
    is_dir = os.path.isdir(path) and not body.get("select")
    if sys.platform == "win32":
        # A directory opens in Explorer via the shell verb; a file is revealed
        # selected inside its folder (`explorer /select,` wants backslashes).
        # Explorer exits 1 even on success, so the exit code is never read.
        if is_dir:
            os.startfile(path)  # type: ignore[attr-defined]
            return JSONResponse({"ok": True})
        cmd = ["explorer", f"/select,{os.path.normpath(path)}"]
    elif sys.platform == "darwin":
        cmd = ["open", path] if is_dir else ["open", "-R", path]
    else:
        # Trailing slash stripped first: dirname("/a/b/") is "/a/b" itself.
        cmd = ["xdg-open", path if is_dir else os.path.dirname(os.path.normpath(path))]
    # posix-spawn-exempt: `cmd` is assembled above as "open"/"xdg-open"/
    # "explorer" — the OS's file-manager launcher, never git. The static sweep in
    # tests/test_git_posix_spawn.py cannot see through the variable to know
    # that, and this file's own `e["git"] = status` a few lines up (a JSON
    # field name, not an argv) is enough to put it in the sweep's scope.
    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return JSONResponse({"ok": True})


@router.post("/api/fs/pick-folder")
def api_fs_pick_folder(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """Raise the OS folder chooser and answer with what the user picked.

    A sync `def` on purpose, like `api_fs_reveal` above: FastAPI runs it in the
    threadpool, where blocking for as long as a modal dialog is open is allowed.

    `{"path": "<abs>"}` on a choice, `{"path": null}` on a cancel — the two must
    be distinguishable, because the page falls back to its in-page dialog on a
    FAILURE and would otherwise re-ask someone who just said no. Failures are
    404-shaped errors instead: 409 one is already open, 501 this machine has
    none (`/api/config`'s `native_dir_picker` says so up front, so a page should
    not be asking), 500 it broke.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    start = body.get("start") or None
    if start is not None and not os.path.isabs(start):
        return _error("'start' must be an absolute filesystem path")
    # The prompt the OS dialog shows. Clamped, not because it is dangerous (it is
    # escaped for AppleScript and is just a string to AppKit) but because a title
    # is a label and a dialog sized by a runaway one is unusable.
    title = str(body.get("title") or "Choose a folder")[:120]
    try:
        chosen = dirpicker.pick_directory(start=start, title=title)
    except dirpicker.PickerBusy as exc:
        return _error(str(exc), status=409)
    except dirpicker.PickerUnavailable as exc:
        return _error(str(exc), status=501)
    except (dirpicker.PickerFailed, TimeoutError) as exc:
        logger.warning("folder chooser failed: %s", exc)
        return _error(str(exc) or "the folder chooser failed", status=500)
    return JSONResponse({"path": chosen})


def _file_types(raw) -> list[str] | None:
    """The dialog's extension filter, off the wire and made safe to hand a shell.

    Bare extensions, dots stripped and alphanumerics only: every one of these
    ends up inside an AppleScript list, a zenity/kdialog glob and a Win32
    `Filter` string, and the escaping that keeps those honest is not a licence to
    forward whatever arrived. Clamped in both directions for the reason `title`
    above is clamped — a runaway list is a dialog nobody can use, not a threat.

    None for anything absent or unusable, which is the "show everything" the
    route has always had: a filter is a courtesy, and a malformed one must not
    turn into a dialog that can pick nothing at all.
    """
    if not isinstance(raw, list):
        return None
    kept = []
    # 40, not the 24 this started at: the embed Playground's unified-model
    # filter is 27 extensions (pictures + sound + video), and a clamp below
    # the longest honest list greys out real formats in the dialog.
    for item in raw[:40]:
        ext = str(item).lstrip(".").lower()
        # DROPPED past 8 characters, not truncated: a real extension is short,
        # and slicing a long one invents a filter the caller never asked for and
        # that quietly matches the wrong files.
        if len(ext) <= 8 and ext.isalnum() and ext not in kept:
            kept.append(ext)
    return kept or None


@router.post("/api/fs/pick-file")
def api_fs_pick_file(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """Raise the OS FILE chooser and answer with what the user picked.

    The same shape as `/api/fs/pick-folder` above — sync `def` so the threadpool
    absorbs a modal, `{"path": <abs>}` on a choice, `{"path": null}` on a
    cancel, 409/501/500 for busy / no dialog here / it broke — and the same
    reason for existing, one step further on: a browser strips a picked file's
    path, and an endpoint that takes a PATH (`/api/ai/image`'s `image`) cannot
    be reached from `<input type=file>` without uploading a COPY of bytes this
    machine already has. `native_dir_picker` on `/api/config` answers for this
    route too: one backend set raises both dialogs.

    `types` is an optional list of bare extensions ("png", "jpg") to narrow the
    dialog to — see `dirpicker.pick_file` for how each backend expresses it, and
    for why it does not replace the caller's own check on what came back.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    start = body.get("start") or None
    if start is not None and not os.path.isabs(start):
        return _error("'start' must be an absolute filesystem path")
    title = str(body.get("title") or "Choose a file")[:120]
    types = _file_types(body.get("types"))
    try:
        chosen = dirpicker.pick_file(start=start, title=title, types=types)
    except dirpicker.PickerBusy as exc:
        return _error(str(exc), status=409)
    except dirpicker.PickerUnavailable as exc:
        return _error(str(exc), status=501)
    except (dirpicker.PickerFailed, TimeoutError) as exc:
        logger.warning("file chooser failed: %s", exc)
        return _error(str(exc) or "the file chooser failed", status=500)
    return JSONResponse({"path": chosen})


#: What `/api/fs/thumb` will read. Pillow opens the first group on every
#: platform; HEIC/HEIF is `sips` on macOS (the OS decoder, no dependency) and a
#: 415 elsewhere, since the server venv deliberately carries no pillow-heif
#: (`embed_common._register_heif` is the embed RUNNER's, a separate venv).
_THUMB_PIL = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"}
_THUMB_SIPS = {".heic", ".heif"}
_THUMB_SIZES = (64, 160, 320, 640)


def _thumb_dir() -> str:
    from fused_render.shell.storage import home_dir as shell_home_dir

    return os.path.join(shell_home_dir(), "cache", "thumbs")


def _make_thumb(src: str, dst: str, size: int) -> None:
    """Write a JPEG of `src` at most `size` px on its long side to `dst`.

    `sips` for HEIC on macOS — it is the system's own decoder, already on every
    Mac, and the one thing that reads an iPhone photo without a wheel this
    venv does not ship. Pillow for everything else, EXIF-rotated so a phone
    photo shot sideways thumbs upright. Written to a temp name and renamed,
    so a reader never sees a half-written file.
    """
    import tempfile

    ext = os.path.splitext(src)[1].lower()
    # A fresh temp name per call (not `<dst>.tmp`): two requests for the same
    # key at once would otherwise write one file between them and the
    # second rename would find nothing to move.
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dst), suffix=".tmp")
    os.close(fd)
    try:
        if ext in _THUMB_SIPS:
            if not _sips_here():
                raise LookupError("HEIC thumbnails need macOS (sips)")
            proc = subprocess.run(
                ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "80",
                 "-Z", str(size), src, "--out", tmp],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE, timeout=30)
            if proc.returncode != 0:
                raise ValueError(proc.stderr.decode("utf-8", "replace").strip()
                                 or f"sips exited with status {proc.returncode}")
        else:
            try:
                from PIL import Image, ImageOps
            except ImportError:
                raise LookupError(
                    "thumbnails need Pillow (pip install 'fused-render[cli]')"
                ) from None

            with Image.open(src) as image:
                image = ImageOps.exif_transpose(image)
                image.thumbnail((size, size))
                if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
                    # JPEG has no alpha; transparent areas go onto white, as
                    # a viewer would show them, not onto black.
                    rgba = image.convert("RGBA")
                    flat = Image.new("RGB", rgba.size, (255, 255, 255))
                    flat.paste(rgba, mask=rgba.getchannel("A"))
                    image = flat
                image.convert("RGB").save(tmp, "JPEG", quality=80)
        _platform.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _sips_here() -> bool:
    """Whether this host's own HEIC decoder is available — macOS and nothing
    else. A function, not an inline platform check, so a test can take the
    other branch without patching `sys.platform` for the whole process."""
    return sys.platform == "darwin"


@router.get("/api/fs/thumb")
async def api_fs_thumb(path: str, request: Request, size: int = 160):
    """A small JPEG of the picture at `path` — the preview a browser cannot
    make for itself.

    `/api/fs/raw` hands over the file as-is, and for a `.HEIC` (every iPhone
    photo) that is bytes no browser renders, so an `<img>` of it shows alt
    text. This answers a JPEG instead, at one of a few fixed sizes (a
    free-form size would be a cache that grows by one file per pixel value),
    cached under the app's cache dir and keyed on the source's path, mtime
    and byte size, so an edited photo gets a new thumbnail and an unchanged
    one is a stat and a send.

    Same path rules as `/api/fs/raw`: absolute, a regular file, TCC denial as
    the Full Disk Access 403. No `X-Fused` guard, for the same reason that
    route has none — an `<img src>` cannot send one.
    """
    if not os.path.isabs(path):
        return _error("'path' must be an absolute filesystem path")
    ext = os.path.splitext(path)[1].lower()
    if ext not in _THUMB_PIL and ext not in _THUMB_SIPS:
        return _error(f"{path} is not a picture this route can thumbnail", status=415)
    size = min(_THUMB_SIZES, key=lambda s: abs(s - size))
    try:
        st = await asyncio.to_thread(os.stat, path)
    except PermissionError as e:
        return shell_fda.refused(path, e)
    except OSError:
        return _error(f"no such file: {path}", status=404)
    if not stat.S_ISREG(st.st_mode):
        return _error(f"no such file: {path}", status=404)
    # Probe-open the SOURCE on every request, cache hit included — `/api/fs/raw`'s
    # rule. A cached JPEG must not keep answering for a photo whose read
    # access was revoked (TCC, a chmod) after the thumbnail was made; the
    # stat above still succeeds then, and only an open says no.
    try:
        await asyncio.to_thread(lambda: open(path, "rb").close())
    except PermissionError as e:
        return shell_fda.refused(path, e)
    except OSError:
        return _error(f"no such file: {path}", status=404)
    import hashlib

    key = hashlib.sha1(
        f"{path}\0{st.st_mtime_ns}\0{st.st_size}\0{size}".encode()).hexdigest()
    def _locate() -> tuple[str, str, bool]:
        # `home_dir()` and the existence probe are filesystem calls.
        folder = _thumb_dir()
        dst = os.path.join(folder, key + ".jpg")
        return folder, dst, os.path.exists(dst)

    folder, dst, cached = await asyncio.to_thread(_locate)
    if not cached:
        try:
            await asyncio.to_thread(os.makedirs, folder, exist_ok=True)
            await asyncio.to_thread(_make_thumb, path, dst, size)
        except PermissionError as e:
            return shell_fda.refused(path, e)
        except LookupError as e:
            return _error(str(e), status=415)
        except Exception as e:  # noqa: BLE001 - Pillow raises its own family (DecompressionBombError, SyntaxError…)
            logger.info("thumbnail of %s failed: %s", path, e)
            return _error(f"{path} is not a readable picture ({e})", status=415)
    # No cache headers of its own: the app's middleware answers `no-cache` on
    # every route, and the saving here is server-side — a second request is
    # a stat and a send, never a second decode.
    return FileResponse(dst, media_type="image/jpeg")


@router.post("/api/fs/pick-files")
def api_fs_pick_files(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """`/api/fs/pick-file` with multi-select on: `{"paths": [<abs>, …]}` on a
    choice (never an empty list), `{"paths": null}` on a cancel, and the same
    409/501/500 for busy / no dialog / it broke. A separate route rather than
    a flag on the other, so an older page's `{"path"}` reading never meets a
    list. Same `title`, `start` and `types` handling — see
    `dirpicker.pick_files` for which backends can actually pick several.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    start = body.get("start") or None
    if start is not None and not os.path.isabs(start):
        return _error("'start' must be an absolute filesystem path")
    title = str(body.get("title") or "Choose files")[:120]
    types = _file_types(body.get("types"))
    try:
        chosen = dirpicker.pick_files(start=start, title=title, types=types)
    except dirpicker.PickerBusy as exc:
        return _error(str(exc), status=409)
    except dirpicker.PickerUnavailable as exc:
        return _error(str(exc), status=501)
    except (dirpicker.PickerFailed, TimeoutError) as exc:
        logger.warning("file chooser failed: %s", exc)
        return _error(str(exc) or "the file chooser failed", status=500)
    return JSONResponse({"paths": chosen})
