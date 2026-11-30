"""`/api/experts/file/*`: the `.fusedexpert` install page's HTTP API (docs/experts.md §17).

Registered before `routes.router`, so the literal `file` segment is never read as an expert id. Under
`/api/experts`, so `flag.off_middleware` answers the unknown-path 404 while the switch is off.
"""
from __future__ import annotations

import asyncio
import os
import re
import tempfile

from fastapi import APIRouter, Body, Header, Query, Request
from fastapi.responses import JSONResponse

from fused_render.experts import expertfile
from fused_render.server.common import _error, _require_fused

router = APIRouter()
P = "/api/experts/file"
EXT = expertfile.EXT
#: An upload is a whole package: the text cap plus the container's own overhead, with room to spare.
UPLOAD_MAX_BYTES = 8 << 20


def _abs(path) -> str | None:
    return path if isinstance(path, str) and path and os.path.isabs(path) else None


@router.get(P + "/install")
def expertfile_probe(path: str = Query("")):
    """What installing the package at `path` would make (`expertfile.probe`); nothing is written."""
    if not _abs(path):
        return _error(f"path must be an absolute {EXT} file path")
    try:
        return expertfile.probe(path)
    except expertfile.ExpertFileError as e:
        return _error(str(e))


@router.post(P + "/install")
def expertfile_install(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """`{path, memory?, mode?, target?, force?}`: make a new expert from the package, or (mode `update`, `target`
    the probe's `expert.existing.id`) update that one in place -> `{ok, id, name, updated}`. An update of an
    expert that is working answers 409 `{error, busy: true}`; `force` stops it first."""
    if guard := _require_fused(x_fused):
        return guard
    path = _abs(body.get("path"))
    if not path:
        return _error(f"path must be an absolute {EXT} file path")
    try:
        return expertfile.install(path, memory=bool(body.get("memory")), mode=str(body.get("mode") or "new"),
                                  target=body.get("target"), force=bool(body.get("force")))
    except expertfile.Busy as e:
        return JSONResponse({"error": str(e), "busy": True}, status_code=409)
    except (expertfile.ExpertFileError, ValueError) as e:  # ValueError: store.Invalid
        return _error(str(e))
    except OSError as e:
        return _error(f"could not install this expert: {e}", 500)


def _safe_name(name: str) -> str:
    """`[A-Za-z0-9._ -]` only, one `.fusedexpert` suffix, never empty or a dot-name."""
    base = os.path.basename(str(name or "").replace("\\", "/"))
    if base.lower().endswith(EXT):
        base = base[: -len(EXT)]
    base = re.sub(r"[^A-Za-z0-9._ -]", "", base).strip(" .")[:120] or "expert"
    return base + EXT


def _too_big() -> JSONResponse:
    return _error(f"the file is larger than {UPLOAD_MAX_BYTES >> 20} MB", 413)


@router.post(P + "/upload")
async def expertfile_upload(request: Request, name: str = Query(""), x_fused: str | None = Header(default=None)):
    """A `.fusedexpert` dropped on the Bots page: the request body IS the file (`?name=` its file name), saved
    to the managed downloads dir under a free name -> `{ok, path}`; the page then opens that path's install
    view. Refused unless the bytes are an expert package the probe can read."""
    if guard := _require_fused(x_fused):
        return guard
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > UPLOAD_MAX_BYTES:
                return _too_big()
        except ValueError:
            return _error("bad Content-Length")
    from fused_render import appfetch
    from fused_render.server.routers.appfile import _unique_export_path

    dest_dir = appfetch.downloads_dir()
    fd, tmp = tempfile.mkstemp(dir=dest_dir, prefix=".upload-", suffix=".tmp")
    dest = None
    try:
        got = 0
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                got += len(chunk)
                if got > UPLOAD_MAX_BYTES:
                    return _too_big()
                f.write(chunk)
        if not got:
            return _error(f"the request body must be the {EXT} file")
        try:
            await asyncio.to_thread(expertfile.probe, tmp)
        except expertfile.ExpertFileError as e:
            return _error(str(e))
        want = _safe_name(name)
        for _ in range(50):  # link() fails on a taken name, so a racing upload takes the next free one
            candidate = _unique_export_path(dest_dir, want)
            try:
                os.link(tmp, candidate)
            except FileExistsError:
                continue
            dest = candidate
            break
        if dest is None:
            return _error("could not find a free file name in the downloads folder")
    except OSError as e:
        return _error(f"could not save the file: {e}")
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    return JSONResponse({"ok": True, "path": dest})
