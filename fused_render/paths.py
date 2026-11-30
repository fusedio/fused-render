"""Path identity: the ONE canonical spelling of a filesystem path, and the
desktop-instance env pair.

Everything above the OS (view URLs, the shell, the call log, recents,
bookmarks, sidecars, the index) holds a path in one form:

* forward slashes;
* an UPPER-CASE drive letter (`C:/Users/me`);
* a UNC share as `//server/share/dir`: the spelling `ntpath` and every Win32
  file call accept, and one a "/"-splitting helper handles unchanged;
* no `\\\\?\\` long-path prefix.

`canon` decides by the path's SHAPE, never by the host OS. A POSIX path comes
back untouched (a backslash is a legal POSIX filename character), so the
function is the identity on macOS and Linux and is tested there with Windows
inputs. Case below the drive letter is NOT folded: the canonical form is what
the user sees. A store that compares or dedupes paths uses `path_key`, which
also folds case for a Windows path.

Long paths: the `\\\\?\\` prefix is accepted on input and removed. The server
never adds it. A path longer than MAX_PATH (260) works when Windows long-path
support is on (the `LongPathsEnabled` policy; CPython is long-path aware) and
otherwise fails with the OS's own error, which every route already reports.

Stdlib only; imports nothing from the package at import time.
"""
from __future__ import annotations

import os
import re


def desktop_instance() -> tuple[str, str] | None:
    instance_id = os.environ.get("FUSED_RENDER_DESKTOP_INSTANCE_ID")
    token = os.environ.get("FUSED_RENDER_DESKTOP_INSTANCE_TOKEN")
    if bool(instance_id) != bool(token):
        raise RuntimeError("desktop instance id and token must be set together")
    return (instance_id, token) if instance_id and token else None


def _windows_host(windows: bool | None) -> bool:
    if windows is not None:
        return windows
    from fused_render import _platform
    return _platform.IS_WINDOWS


# -- shape ------------------------------------------------------------------

_DRIVE_ABS = re.compile(r"^[A-Za-z]:[\\/]")
_BARE_DRIVE = re.compile(r"^[A-Za-z]:$")
# `\\?\C:\x` (long path) and `\\?\UNC\server\share\x` (long UNC). Backslashes
# only: Windows does not read `//?/` as this prefix.
_LONG = "\\\\?\\"
_LONG_UNC = re.compile(r"^\\\\\?\\UNC\\", re.IGNORECASE)
# The Win32 device namespace (`\\.\PhysicalDrive0`, `\\.\pipe\x`): never a file.
_DEVICE_NS = ("\\\\.\\", "//./")


def is_drive_path(path: str) -> bool:
    """`C:\\x` or `C:/x`: a drive letter WITH a root. `C:x` (drive-relative)
    and a bare `C:` are not."""
    return bool(_DRIVE_ABS.match(path))


def is_unc_path(path: str) -> bool:
    """A UNC path as Windows spells it (`\\\\server\\share`). The forward-slash
    spelling `//server/share` is NOT classified here: on POSIX that is an
    ordinary absolute path."""
    return (path.startswith("\\\\") and not path.startswith(_DEVICE_NS)
            and not path.startswith(_LONG))


def canon(path: str) -> str:
    """The canonical spelling of an absolute path (module docstring).

    Idempotent, and the identity for every POSIX path. Only separators, the
    drive letter's case and the long-path prefix change: `.`/`..` segments and
    trailing slashes are `normpath`'s business."""
    if not isinstance(path, str) or not path:
        return path
    if path.startswith(_LONG):
        if _LONG_UNC.match(path):
            path = "\\\\" + path[8:]
        elif _DRIVE_ABS.match(path[4:]) or _BARE_DRIVE.match(path[4:]):
            path = path[4:]
        else:
            return path  # `\\?\Volume{guid}\…` has no shorter spelling
    if _DRIVE_ABS.match(path):
        return path[0].upper() + path[1:].replace("\\", "/")
    if is_unc_path(path):
        return "//" + path[2:].replace("\\", "/").lstrip("/")
    return path


def _windows_canonical(p: str, windows: bool | None) -> bool:
    """Whether canonical `p` is a Windows path. A drive path always is. A
    `//server/share` is one only on a Windows host: on POSIX the same string is
    an ordinary (if unusual) absolute path, and must keep its case."""
    if _DRIVE_ABS.match(p):
        return True
    return p.startswith("//") and not p.startswith("///") and _windows_host(windows)


def path_key(path: str, *, windows: bool | None = None) -> str:
    """What a store compares or dedupes a path by: `canon`, no trailing slash
    (a root keeps its own), case folded for a Windows path, whose filesystem
    ignores case. Never shown to a user and never handed to the OS.

    `windows` (default: this host) only decides whether `//server/share` is a
    UNC path; a drive-letter path is folded on any host."""
    p = canon(path)
    if not isinstance(p, str) or not p:
        return p
    fold = bool(_BARE_DRIVE.match(p)) or _windows_canonical(p, windows)
    stripped = p.rstrip("/")
    if not stripped:
        return "/"
    if _BARE_DRIVE.match(stripped):
        stripped += "/"
    return stripped.lower() if fold else stripped


def same_path(a: str, b: str, *, windows: bool | None = None) -> bool:
    """Whether two spellings name one path, as far as spelling can tell (no
    symlink or 8.3 short-name resolution)."""
    return path_key(a, windows=windows) == path_key(b, windows=windows)


def is_abs(path: str) -> bool:
    """Absolute on ANY OS the server runs on: `/x`, `C:\\x`, `C:/x`,
    `\\\\server\\share`. Replaces `path.startswith("/")`, which is False for
    every Windows path. Shape-based, so it is right for a value that crossed
    machines (a card line, a stored record)."""
    return isinstance(path, str) and (
        path.startswith("/") or is_drive_path(path) or path.startswith("\\\\"))


def parent(path: str, *, windows: bool | None = None) -> str:
    """The canonical parent folder. A root is its own parent: `/`, `C:/`, and
    (on Windows) `//server/share`."""
    p = canon(path)
    if _DRIVE_ABS.match(p) or _BARE_DRIVE.match(p):
        body = p[2:].rstrip("/")
        i = body.rfind("/")
        return p[:2] + (body[:i] if i > 0 else "/")
    if _windows_canonical(p, windows):
        parts = [s for s in p[2:].split("/") if s]
        return "//" + "/".join(parts[:max(2, len(parts) - 1)])
    body = p.rstrip("/")
    i = body.rfind("/")
    return body[:i] if i > 0 else "/"


def is_root(path: str, *, windows: bool | None = None) -> bool:
    """`/`, a drive root, or (on Windows) a UNC share root."""
    return path_key(parent(path, windows=windows), windows=windows) == path_key(path, windows=windows)


def within(path: str, root: str, *, windows: bool | None = None) -> bool:
    """Whether `path` is `root` or beneath it, by `path_key` (so `c:\\X\\y` is
    within `C:/x`). Segment-aware; pure string work, no symlink resolution."""
    if not path or not root:
        return False
    p, r = path_key(path, windows=windows), path_key(root, windows=windows)
    return p == r or p.startswith(r if r.endswith("/") else r + "/")


def sql_prefix(root: str) -> str:
    """The string every path STRICTLY below canonical `root` starts with:
    `/a/` for `/a`, `C:/` for the drive root `C:/` (never `C://`), `/` for `/`.
    What an index `LIKE '<prefix>%'` or a `startswith` anchors on."""
    r = canon(root)
    return r if r.endswith("/") else r + "/"


# -- what the API refuses on Windows ----------------------------------------

# DOS device names. Windows resolves `NUL`, `nul.txt`, `C:\dir\CON` and
# `COM1 .log` to the DEVICE whatever folder they are in: reading one can block
# for ever (CON, a COM port) and writing one succeeds while storing nothing.
_DEVICE_NAMES = frozenset(
    ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"]
    + [f"COM{i}" for i in "123456789\u00b9\u00b2\u00b3"]
    + [f"LPT{i}" for i in "123456789\u00b9\u00b2\u00b3"])


def is_reserved_name(name: str) -> bool:
    """Whether one path SEGMENT is a DOS device name (`NUL`, `con.txt`,
    `COM1 `). The part before the first dot decides; trailing spaces are
    ignored, as Windows ignores them."""
    return name.split(".", 1)[0].rstrip(" ").upper() in _DEVICE_NAMES


def windows_path_problem(path: str) -> str | None:
    """Why Windows cannot treat `path` as an ordinary file or folder, or None.

    Pure (no OS call), so it runs and is tested anywhere; the server applies it
    on Windows only (`refusal`). Refuses:

    * the device namespace (`\\\\.\\…`) and volume-GUID paths;
    * a DOS device name as any segment (`C:/x/NUL`, `con.txt`);
    * an alternate data stream (`file.txt:secret`, `x::$DATA`): a `:` anywhere
      after the drive letter. Windows forbids `:` in a file name, so this
      refuses nothing that could be a real file;
    * a segment ending in a space or a dot, which Win32 silently strips, so two
      spellings would name one file.
    """
    if not isinstance(path, str) or not path:
        return None
    if "\x00" in path:
        return "a path cannot contain a NUL character"
    if path.startswith(_DEVICE_NS):
        return "a device path (\\\\.\\) is not a file"
    p = canon(path)
    if p.startswith(_LONG):
        return "a volume GUID path is not supported"
    p = p.replace("\\", "/")  # a relative or drive-relative spelling
    body = p[2:] if re.match(r"^[A-Za-z]:", p) else p
    if ":" in body:
        return "a ':' in a path names an alternate data stream, which is not supported"
    unc = p.startswith("//")
    for i, seg in enumerate(s for s in body.split("/") if s):
        if seg in (".", "..") or (unc and i < 2):
            continue  # a server or share name is not a file name
        if is_reserved_name(seg):
            return f"'{seg}' is a reserved device name on Windows"
        if seg != seg.rstrip(" ."):
            return f"'{seg}' ends in a space or a dot, which Windows does not keep"
    return None


def refusal(path: str, *, windows: bool | None = None) -> str | None:
    """`windows_path_problem` when this server runs on Windows, else None: on
    POSIX `NUL` and `a:b` are ordinary names."""
    return windows_path_problem(path) if _windows_host(windows) else None


def canon_native(path: str) -> str:
    """`canon(os.path.abspath(path))`: the canonical spelling of a path the
    server itself produced (home, a store dir). Every path handed to the shell
    has this form."""
    return canon(os.path.abspath(path))


# -- drives -----------------------------------------------------------------

def drive_roots_from_mask(mask: int) -> list[str]:
    """A `GetLogicalDrives()` bitmask as canonical drive roots (`["C:/", "D:/"]`)."""
    return [f"{chr(ord('A') + i)}:/" for i in range(26) if mask & (1 << i)]


def list_roots(*, windows: bool | None = None, logical_drives=None,
               home: str | None = None) -> list[str]:
    """The filesystem roots a user can browse from: every mounted drive letter
    on Windows, `/` elsewhere. `logical_drives` (a zero-argument callable
    returning the `GetLogicalDrives` bitmask) is injectable; the real call is
    `fused_render._win32_paths.logical_drives`. A probe that fails falls back
    to the home folder's drive, so the explorer always has one root."""
    if not _windows_host(windows):
        return ["/"]
    if logical_drives is None:
        from fused_render import _win32_paths
        logical_drives = _win32_paths.logical_drives
    try:
        roots = drive_roots_from_mask(int(logical_drives()))
    except Exception:  # noqa: BLE001 - a listing must not fail on a probe
        roots = []
    if roots:
        return roots
    home = canon(home if home is not None else os.path.expanduser("~"))
    return [home[:2] + "/"] if _DRIVE_ABS.match(home) else ["C:/"]
