"""Refuse, at the API boundary, the paths Windows would not treat as files.

On Windows a path can name something that is not a file while looking like
one: a DOS device (`C:/x/NUL`, `con.txt`), an alternate data stream
(`notes.txt:hidden`), the device namespace (`\\\\.\\PhysicalDrive0`). Reading
`CON` blocks a worker thread for ever, a write to `NUL` "succeeds" and stores
nothing, and a stream is a file the explorer can never list. Each route
checking for itself is how one gets missed, so the check sits in front of all
of them: every `/api/` request whose query string carries a path-valued
parameter is answered 400 with a sentence before any route runs.
`fused_render.paths.windows_path_problem` holds the rules.

Installed on Windows only (`install`), so on macOS and Linux nothing is added
to the request path and `NUL` or `a:b` stay the ordinary file names they are.
JSON bodies are not parsed here: the mutation routes (server/fs_mutate.py) ask
`paths.refusal` for the paths they are about to write.

The same pass brings a drive path spelled with a leading slash (`/C:/Users`,
`/C:`) to `C:/Users`, `C:/`. That spelling is what a `file:///C:/…` URL holds
and what a row of the drives listing (`/` on Windows, routers/fs_read.py)
joins to; on Windows it can only mean the drive.
"""
from __future__ import annotations

import json
import re
from urllib.parse import parse_qsl, urlencode

from fused_render import _platform, paths

#: Query parameters that carry a filesystem path somewhere in the API.
PATH_PARAMS = frozenset({
    "path", "dir", "root", "folder", "cwd", "src", "dst", "dest", "base",
    "file", "py", "html", "app", "app_dir", "target",
})


# A URL, not a path: `s3://bucket/key`, `https://host/x.fused`, a
# `fused-render://open?git=https://…` deep link. Several path-valued
# parameters also take one (`path`, `src`), and its `:` is not an alternate
# data stream. Two letters at least before `://`, so `C://x` stays a drive.
_URL = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]+://")


def query_refusal(query_string: bytes | str) -> str | None:
    """The reason to refuse a request with this raw query string, or None.
    Pure: `windows_path_problem` is applied whatever the host is."""
    if isinstance(query_string, bytes):
        query_string = query_string.decode("utf-8", "replace")
    if not query_string:
        return None
    for name, value in parse_qsl(query_string, keep_blank_values=False):
        if name in PATH_PARAMS and value and not _URL.match(value):
            problem = paths.windows_path_problem(value)
            if problem:
                return f"cannot use '{name}': {problem}"
    return None


_SLASH_DRIVE = re.compile(r"^[/\\]([A-Za-z]:)(?:[/\\](.*))?$", re.DOTALL)
# A cheap test on the raw (still percent-encoded) query: `=/C:` in any encoding.
_MAYBE_SLASH_DRIVE = re.compile(rb"=(?:/|\\|%2[Ff]|%5[Cc])[A-Za-z](?::|%3[Aa])")


def unslash_drive(value: str) -> str:
    """`/C:` -> `C:/`, `/c:/Users` -> `c:/Users`; anything else unchanged."""
    m = _SLASH_DRIVE.match(value)
    return f"{m.group(1)}/{m.group(2) or ''}" if m else value


def rewrite_query(query_string: bytes) -> bytes:
    """The query string with every path parameter's `/C:/…` spelling brought to
    `C:/…`. Returns the SAME object when nothing changes, so the common case
    re-encodes nothing."""
    if not _MAYBE_SLASH_DRIVE.search(query_string):
        return query_string
    pairs = parse_qsl(query_string.decode("utf-8", "replace"), keep_blank_values=True)
    out, changed = [], False
    for name, value in pairs:
        fixed = unslash_drive(value) if name in PATH_PARAMS else value
        changed = changed or fixed != value
        out.append((name, fixed))
    return urlencode(out).encode("utf-8") if changed else query_string


class WindowsPathGuard:
    """Pure-ASGI middleware around `query_refusal` for `/api/` requests."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket") and scope.get("path", "").startswith("/api/"):
            raw = scope.get("query_string") or b""
            fixed = rewrite_query(raw)
            if fixed is not raw:
                scope = dict(scope, query_string=fixed)
            problem = query_refusal(fixed)
            if problem:
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                    return
                body = json.dumps({"error": problem}).encode("utf-8")
                await send({"type": "http.response.start", "status": 400,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"content-length", str(len(body)).encode("ascii"))]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


def install(app, *, windows: bool | None = None) -> bool:
    """Add the guard to `app` when this server runs on Windows. Returns whether
    it was added. `windows` is injectable so a test on any host can install it."""
    if _platform.IS_WINDOWS if windows is None else windows:
        app.add_middleware(WindowsPathGuard)
        return True
    return False
