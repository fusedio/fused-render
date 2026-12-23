"""The Chrome-backed browser tabs' two sockets and one upload (SPEC §58
BT-38, D1812; `browser_chrome` has the shape and the threat model).

``WS /api/browser/chrome/host``: a window's shell document, the
native handler's messages in and `fused:browser-native` details out; while a
tab listens, also the person's microphone in (binary, D1813). Its end
closes the window's tabs. ``WS /api/browser/chrome/view?v=``: one tab's
page, frames out and input in. ``POST /api/browser/chrome/files``: the files
the person picked for a page's file field.

Every one: this machine only (`is_local`), this app's own page only
(`ws_origin_ok`, X-Fused), the Browser switch on, and the window's token —
128 bits the shell document made, sent as the socket's subprotocol (the
upload's `X-Fused-Window`), never in an address: those are logged. The LAN and tailnet listener forwards none
of them (lan.py's allow-lists).
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil

from fastapi import APIRouter, Header, Request, WebSocket

from fused_render import browser_chrome as bc
from fused_render import netlog
from fused_render.server.browser_gate import OFF
from fused_render.server.common import _error, _require_fused, ws_origin_ok
from fused_render.shell import prefs

router = APIRouter()

#: What a page may be behind by before frames are dropped for it: a viewer in
#: a frozen tab never makes the server hold a stream.
MAX_QUEUED = 256
MAX_INPUT = 8 * 1024 * 1024
#: One piece of the person's microphone (16 kHz mono 16-bit): 2 s.
MAX_PCM = 64000
TOKEN_PROTOCOL = "fused."
_VIEW_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_UNSAFE = re.compile(r'[/\\\x00-\x1f:*?"<>|]')


async def _admit(ws: WebSocket) -> str | None:
    """The window token of a socket that may stay, else None (closed)."""
    offered = (ws.headers.get("sec-websocket-protocol") or "").strip()
    token = offered.removeprefix(TOKEN_PROTOCOL) if offered.startswith(TOKEN_PROTOCOL) else ""
    if bc.is_local(ws) and ws_origin_ok(ws) and prefs.browser_enabled() and bc.TOKEN_RE.fullmatch(token):
        return token
    await ws.close(code=1008)
    return None


async def _pump(ws: WebSocket, out: asyncio.Queue) -> None:
    while True:
        msg = await out.get()
        if msg is None:
            await ws.close(code=1001)
            return
        if isinstance(msg, bytes):
            await ws.send_bytes(msg)
        else:
            await ws.send_text(json.dumps(msg, ensure_ascii=False).encode("utf-8", "replace").decode())


def _sender(out: asyncio.Queue):
    loop = asyncio.get_running_loop()

    def put(msg) -> None:
        if out.qsize() < MAX_QUEUED:
            out.put_nowait(msg)
        elif not isinstance(msg, bytes):
            # Words cannot be left out: a page this far behind is hung up on,
            # and is told everything anew when it connects again.
            while not out.empty():
                out.get_nowait()
            out.put_nowait(None)

    def send(msg) -> None:
        try:
            loop.call_soon_threadsafe(put, msg)
        except RuntimeError:  # the server's loop is closed
            pass

    return send


async def _serve(ws: WebSocket, out: asyncio.Queue, heard, sound=None) -> None:
    """Until either side ends: what `heard` takes in, what `out` holds out."""
    pump = asyncio.create_task(_pump(ws, out))
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                return
            text = msg.get("text")
            if text is not None and len(text) <= MAX_INPUT:
                heard(text)
            pcm = msg.get("bytes")
            if sound is not None and pcm and len(pcm) <= MAX_PCM and len(pcm) % 2 == 0:
                sound(pcm)
    except RuntimeError:  # closed by the pump
        pass
    finally:
        pump.cancel()


@router.websocket("/api/browser/chrome/host")
@netlog.tracked_ws("browser-tabs")
async def api_chrome_host(ws: WebSocket):
    token = await _admit(ws)
    if token is None:
        return
    if not await asyncio.to_thread(bc.available):
        await ws.close(code=1008)
        return
    bc.tell_agents(True)  # a page that outlived a server restart asks no /api/config
    await ws.accept(subprotocol=TOKEN_PROTOCOL + token)
    out: asyncio.Queue = asyncio.Queue()
    send = _sender(out)
    port = (ws.scope.get("server") or (None, None))[1] or ws.url.port or 80
    if not bc.HOST.open_window(token, port, send, lambda: send(None)):
        await ws.close(code=1008)
        return
    try:
        await _serve(ws, out, lambda text: bc.HOST.window_message(token, text), lambda pcm: bc.HOST.window_pcm(token, pcm))
    finally:
        bc.HOST.close_window(token)


@router.websocket("/api/browser/chrome/view")
@netlog.tracked_ws("browser-view")
async def api_chrome_view(ws: WebSocket):
    token = await _admit(ws)
    if token is None:
        return
    vid = ws.query_params.get("v") or ""
    if not _VIEW_RE.match(vid) or token not in bc.HOST.windows:
        await ws.close(code=1008)
        return
    await ws.accept(subprotocol=TOKEN_PROTOCOL + token)
    out: asyncio.Queue = asyncio.Queue()
    viewer = bc.Viewer(_sender(out))

    def heard(text: str) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if isinstance(msg, dict):
            bc.HOST.viewer_message(token, vid, viewer, msg)

    bc.HOST.viewer_came(token, vid, viewer)
    try:
        await _serve(ws, out, heard)
    finally:
        bc.HOST.viewer_left(token, vid, viewer)


@router.post("/api/browser/chrome/files")
async def api_chrome_files(request: Request, v: str = "", key: str = "",
                           x_fused: str | None = Header(default=None),
                           x_fused_window: str | None = Header(default=None)):
    """The picked files (multipart, ``file``), kept in a folder of their own
    until the tab closes: a page's file field takes a path, and the person's
    browser never tells one."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not bc.is_local(request):
        return _error("This computer only.", 403)
    if not prefs.browser_enabled():
        return _error(OFF, 409)
    w = x_fused_window or ""
    if not bc.TOKEN_RE.fullmatch(w) or w not in bc.HOST.windows:
        return _error("No such window.", 404)
    folder = await asyncio.to_thread(bc.new_upload_folder)
    given = False
    try:
        form = await request.form()
        paths: list[str] = []
        for i, part in enumerate(form.getlist("file")):
            if isinstance(part, str):
                continue
            name = _UNSAFE.sub("_", part.filename or "").strip(". ")[:200] or "file"
            place = os.path.join(folder, str(i))
            os.mkdir(place)
            path = os.path.join(place, name)
            with open(path, "wb") as fh:
                await asyncio.to_thread(shutil.copyfileobj, part.file, fh)
            paths.append(path)
        given = bool(paths) and await asyncio.to_thread(bc.HOST.files_chosen, w, v, key, folder, paths)
    finally:
        if not given:
            shutil.rmtree(folder, ignore_errors=True)
    return {"ok": True} if given else _error("The page is no longer asking for a file.", 409)


