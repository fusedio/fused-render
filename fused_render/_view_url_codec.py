"""Shared fs-path -> /view URL codec for the app's entry points.

Mirrors the frontend codec (frontend/src/platform/lib/path-url.ts): a path is
brought to its canonical form (`fused_render.paths.canon`: forward slashes,
upper-case drive letter, `//server/share` for UNC) before segmenting, and on
POSIX a backslash is a legal filename character that round-trips untouched.
A UNC path keeps its identity in the URL through its first segment, which
carries the two leading backslashes (`%5C%5Cserver/share/x`): a URL cannot
hold the empty segments of `//server`.

Pure path classification only (no filesystem/OS calls), so this module and
its tests run identically on Windows, macOS, and Linux.
"""
import ntpath
import posixpath
import re
from pathlib import PureWindowsPath
from urllib.parse import quote, unquote, urlsplit

from fused_render import _flavor
from fused_render import paths as _paths


def _is_drive_path(fs_path: str) -> bool:
    # A drive-letter path has drive 'C:' + a non-empty root; a UNC path's
    # drive is '\\\\server\\share' (no trailing ':'); a POSIX path's is ''.
    # 'C:foo' (drive-relative, no root) is excluded.
    if ":" not in fs_path:
        # No colon, no drive ending in one: every POSIX path, answered
        # without building a path object (the Tasks listing asks this three
        # times per row).
        return False
    p = PureWindowsPath(fs_path)
    return p.drive.endswith(":") and bool(p.root)


def normpath_for_shape(path: str) -> str:
    """`normpath` picked by the path's SHAPE, not by the host OS: a drive-
    letter path (`C:\\...`) is normalized with Windows backslash semantics,
    anything else with POSIX ones — so a deep link or a dirpicker request can
    name a POSIX or a Windows path whichever platform this server runs on,
    and `normpath` still collapses `.`/`..`/doubled separators the way that
    path's own OS would."""
    if PureWindowsPath(path).drive:
        return ntpath.normpath(path)
    return posixpath.normpath(path)


def canonical_fs_path(fs_path: str) -> str:
    """The shell's canonical form of an absolute fs path: `paths.canon`.

    Forward slashes, an upper-case drive letter, `//server/share/…` for a UNC
    path, no long-path prefix. This is the form a path has *everywhere above
    the OS*: what a /view URL decodes to, what the runtime sends as
    ``X-Fused-Page``, and what therefore must be stored and compared. Anything
    built with ``os.path`` on Windows (``normpath``, ``abspath``, ``join``)
    comes back backslashed and has to be brought back to this form before it
    meets a canonical value.

    Only a Windows-shaped path changes: on POSIX a backslash is a legal
    filename character and round-trips untouched, which is why this is not an
    unconditional ``.replace``. Idempotent.
    """
    return _paths.canon(fs_path)


_UNC_MARK = "\\\\"  # two backslashes: what a UNC path's first URL segment starts with


def _is_unc(fs_path: str, norm: str) -> bool:
    """Whether `fs_path` (canonical: `norm`) is a UNC path. The backslash
    spelling is one on any host; `//server/share` only on Windows, since on
    POSIX the same string is an ordinary absolute path."""
    if not norm.startswith("//"):
        return False
    return fs_path.startswith(_UNC_MARK) or _paths._windows_canonical(norm, None)


def fs_path_segments(fs_path: str) -> str:
    """An absolute fs path as percent-encoded URL segments (no leading slash).
    The inverse of `rooted_fs_path` over the decoded segments."""
    norm = canonical_fs_path(fs_path)
    parts = [seg for seg in norm.lstrip("/").split("/") if seg]
    if parts and _is_unc(fs_path, norm):
        parts[0] = _UNC_MARK + parts[0]
    return "/".join(quote(seg, safe="!*'()") for seg in parts)


def rooted_fs_path(joined: str) -> str:
    """Decoded /view url segments, joined with "/", -> the absolute path they name.

    Mirrors the frontend's ``rootedFsPath`` (path-url.ts): a Windows drive path
    (``C:/...``) is already absolute and comes back with its drive letter
    upper-cased, a bare drive (``C:``) gets its trailing slash (bare ``C:`` is
    cwd-relative on Windows), a first segment that starts with two backslashes
    is a UNC server (``//server/share/...``), and every POSIX path gets its
    leading ``/`` back.
    """
    if len(joined) == 2 and joined[0].isalpha() and joined[1] == ":":
        return joined.upper() + "/"
    if len(joined) >= 3 and joined[0].isalpha() and joined[1] == ":" and joined[2] == "/":
        return joined[0].upper() + joined[1:]
    if joined.startswith(_UNC_MARK):
        return _paths.canon(joined)
    return "/" + joined


def view_url_path(fs_path: str) -> str:
    """Explorer URL path (no host/port) for an absolute fs path."""
    if fs_path.lower().endswith((".fused", ".fusedbot", ".fusedexpert")):
        # An OS-delivered .fused open (Finder double-click, a desktop "Open
        # with") lands on the file's own EMBED URL: the fusedapp preview
        # template extracts and renders the app chrome-free — the app
        # experience, not the explorer (SPEC §43, D390). An in-explorer click
        # uses the ordinary /explorer/view prefix (shell chrome kept), which
        # needs no special case anywhere. A .fusedbot bot package (docs/bots.md
        # §17) and a .fusedexpert expert package (docs/experts.md §17) open the
        # same way, each on its own install page.
        return embed_url_path(fs_path)
    return "/explorer/view/" + fs_path_segments(fs_path)


def embed_url_path(fs_path: str) -> str:
    """Chrome-free embed URL path for an absolute fs path — the page alone,
    no sidebar/breadcrumb/header. What an opened .fused app lands on."""
    return "/explorer/embed/" + fs_path_segments(fs_path)


def explorer_view_path(fs_path: str) -> str:
    """Explorer view URL path for ANY fs path, a `.fused` included — the
    shell chrome kept. `view_url_path` sends a `.fused` to its embed (an OS
    open is a run, not an edit); a native app window's Edit button asks for
    the explorer on purpose, whatever the file is."""
    return "/explorer/view/" + fs_path_segments(fs_path)


def entry_view_url_path(entry: str | None) -> str | None:
    """THE APP's address, its entry page in the explorer (D1595), or None when
    no explorer URL can name it: no entry, or a UNC entry (``\\\\server\\share``
    / ``//server/share``), whose leading empty segments the URL drops — the
    caller then opens the app page instead, as the shell's `appOpenUrl` does."""
    if not entry:
        return None
    if entry.startswith(("\\\\", "//")):
        return None
    return view_url_path(entry)


def app_page_path(folder: str) -> str:
    """The shell's app page for an app folder — `/apps/<segments>`, encoded
    exactly as the frontend's `appPageUrl` (shell/current-apps-lib.ts) does,
    so a window opened here and a sidebar row point at one address."""
    return "/apps/" + fs_path_segments(folder)


def view_url(port: int, fs_path: str | None) -> str:
    """Full local URL for an absolute fs path; home page when fs_path is None."""
    if not fs_path:
        return f"http://127.0.0.1:{port}/"
    return f"http://127.0.0.1:{port}" + view_url_path(fs_path)


def embed_url(port: int, fs_path: str) -> str:
    """Full local URL form of `embed_url_path` (host/port prefixed) — what
    `fused-render open` points the browser at."""
    return f"http://127.0.0.1:{port}" + embed_url_path(fs_path)


# A launch argument is a URL (not a filesystem path) when it is a
# `fused-render:` deep link, a `file:` URI, or any `<scheme>://…`.
_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*://")


def is_launch_url(raw: str) -> bool:
    """True when a raw launch argument is an OS-delivered URL rather than a
    filesystem path — the cue to skip existence checks and cwd resolution."""
    low = raw.lower()
    if low.startswith((_flavor.scheme() + ":", "file:")):
        return True
    return bool(_SCHEME_RE.match(raw))


def open_target_path(raw: str) -> str:
    """Shell URL path for a raw launch argument, shared by every platform's
    entry point (macOS app.py, the Linux supervisor).

    - a `fused-render:` deep link (case-insensitive) -> the `/clone` link
      router with the raw link ferried verbatim as ?src= (deeplink.py parses
      it server-side);
    - a LOCAL `file:` URI (empty authority or `localhost`, RFC 8089) ->
      decoded to its filesystem path, then `view_url_path`;
    - a `file:` URI naming a REMOTE host, or any other `scheme://` URL ->
      raises OSError. There is no local filesystem path behind either, and
      decoding/falling through used to open a garbage /view page; raising an
      OSError makes `_safe_open` answer status 1 and the caller show the
      "Fused Render could not open" dialog, exactly like a missing file;
    - anything else (a plain absolute path, a folder) -> `view_url_path`.
    """
    if raw.lower().startswith(_flavor.scheme() + ":"):
        return "/clone?src=" + quote(raw, safe="")
    if raw.lower().startswith("file:"):
        split = urlsplit(raw)
        if split.netloc.lower() not in ("", "localhost"):
            raise OSError(f"cannot open file URL on a remote host: {raw}")
        return view_url_path(unquote(split.path))
    if _SCHEME_RE.match(raw):
        raise OSError(f"cannot open URL (no local file behind this scheme): {raw}")
    return view_url_path(raw)


def open_target_url(port: int, raw: str) -> str:
    """Full local URL form of `open_target_path` (host/port prefixed)."""
    return f"http://127.0.0.1:{port}" + open_target_path(raw)
