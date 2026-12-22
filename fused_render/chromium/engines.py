"""Which engine this Mac gets, and the engine store outside the app (D1762).

The manifest lists the engines the app can fetch (`engines`): each is OUR
packaged engine (the built `FusedChromium` tree of `native/build.sh`, as an
archive), built against one CEF, for a range of macOS versions. One pure rule
(`choose_engine`) picks the entry for this Mac: the newest one whose range
holds its version. The ranges are data (`min_macos` / `max_macos`, each
build's own floor), never hard-coded here: today the CEF 150 codec build
(floor 12.0) serves macOS 12 and later, the CEF 139 entry covers 12.x for
when a newer build needs 13, and older Macs get none (WebKit windows, no
browser tabs).

A fetched engine lives OUTSIDE the app, so it is fetched once and outlives
app updates: ``<base home>/chromium/engines/<id>-<cef_version>/`` holding the
unpacked archive and `record.json` (what was installed: id, CEF, the
archive's sha256). It is used only when its record names the chosen entry's
exact archive. An engine inside the app bundle (today's DMG) still wins when
it is there and suits this Mac: the store is a second source, behind the
``browser_engine_download_enabled`` preference (off by default). Its
helpers run unsandboxed: Chromium's macOS sandbox lets a helper read only
the host app's own bundle, and every layout outside it was tried (D1762).

Stdlib only and OS-neutral, so the rule is tested everywhere; the download
itself is `engine_fetch`.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time

logger = logging.getLogger(__name__)

#: The store's folder name under the base home's `chromium/`.
STORE_SUBDIR = "engines"
#: Written last into an installed engine's folder (atomic): no record, no engine.
RECORD = "record.json"
#: The engine's folder inside an archive: `native/build.sh`'s output as is.
ENGINE_DIRNAME = "FusedChromium"
#: Folders in the store that are not engines (work in progress, leftovers).
PARTIAL_DIR = ".partial"
TEMP_PREFIX = ".tmp-"
TRASH_PREFIX = ".trash-"
#: An older engine is removed only once another loaded, and only when no
#: process used it for this long (installs of other branches share the store).
PRUNE_AFTER_S = 3 * 24 * 3600

ID_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,40}")
CEF_RE = re.compile(r"[0-9][0-9A-Za-z.+_-]{0,100}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")


# ---- versions -------------------------------------------------------------------

def version_tuple(v) -> tuple[int, ...]:
    """``"13.4.1"`` → ``(13, 4, 1)``; anything without digits → ``()``."""
    return tuple(int(p) for p in re.findall(r"\d+", str(v or ""))[:3])


def _at_least(v: tuple, floor) -> bool:
    lo = version_tuple(floor)
    return not lo or v >= lo


def _at_most(v: tuple, ceiling) -> bool:
    """``ceiling`` holds every version it prefixes: ``"12"`` is all of 12.x,
    ``"12.6"`` all of 12.6.x."""
    hi = version_tuple(ceiling)
    return not hi or v[:len(hi)] <= hi


def mac_version() -> str:
    """This Mac's version (``"14.6.1"``), ``""`` elsewhere or unknown."""
    import platform

    try:
        return platform.mac_ver()[0] or ""
    except Exception:  # noqa: BLE001 — unknown, not fatal
        return ""


def suits_macos(entry: dict, version: str) -> bool:
    """Is ``version`` inside ``entry``'s range? Unknown (``""``) suits any:
    the framework's own load has the last word."""
    v = version_tuple(version)
    if not v:
        return True
    return _at_least(v, entry.get("min_macos")) and _at_most(v, entry.get("max_macos"))


# ---- the manifest's engines ------------------------------------------------------

def valid_entry(e) -> bool:
    """An entry the chooser may pick: an id and a CEF version that can be a
    folder name. Whether it can be FETCHED is `downloadable`."""
    return (isinstance(e, dict) and isinstance(e.get("id"), str) and bool(ID_RE.fullmatch(e["id"]))
            and isinstance(e.get("cef_version"), str) and bool(CEF_RE.fullmatch(e["cef_version"])))


def downloadable(e: dict | None) -> bool:
    """The entry names a published archive: an https URL (plain http only to
    this machine, for tests), its sha256 and its size."""
    if not e or not valid_entry(e):
        return False
    url, sha, size = e.get("url"), e.get("sha256"), e.get("size")
    if not isinstance(url, str) or not isinstance(sha, str) or not SHA256_RE.fullmatch(sha):
        return False
    if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
        return False
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    if parts.scheme == "https" and parts.hostname:
        return True
    return parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1")


def choose_engine(entries, version: str, arch: str) -> dict | None:
    """THE RULE (D1762): the entry for a Mac on ``version`` with ``arch`` —
    among the valid ones built for that arch whose ``min_macos`` /
    ``max_macos`` range holds the version, the one with the highest
    ``min_macos`` (then the newest CEF). None: no engine for this Mac. Pure."""
    fits = [e for e in (entries or []) if valid_entry(e)
            and e.get("arch", "arm64") == arch and suits_macos(e, version)]
    if not fits:
        return None
    return max(fits, key=lambda e: (version_tuple(e.get("min_macos")), version_tuple(e["cef_version"])))


def manifest_entries() -> list:
    from fused_render import chromium

    rows = chromium._read_manifest().get("engines")
    return rows if isinstance(rows, list) else []


def chosen(version: str | None = None, arch: str | None = None) -> dict | None:
    """The manifest's entry for this Mac (or the given version / arch)."""
    from fused_render import chromium

    return choose_engine(manifest_entries(), mac_version() if version is None else version,
                         arch or chromium.host_arch())


# ---- the store ------------------------------------------------------------------

def store_dir() -> str:
    """``<base home>/chromium/engines``: beside the engine's profile, shared by
    every branch install, outside any app bundle (it outlives updates)."""
    from fused_render.shell.storage import base_home_dir

    return os.path.join(base_home_dir(), "chromium", STORE_SUBDIR)


def install_name(entry: dict) -> str:
    return f"{entry['id']}-{entry['cef_version']}"


def install_dir(entry: dict) -> str:
    return os.path.join(store_dir(), install_name(entry))


def find_engine(root: str) -> str | None:
    """The engine folder inside an unpacked archive at ``root``."""
    d = os.path.join(root, ENGINE_DIRNAME)
    return d if os.path.isdir(d) else None


def read_record(d: str) -> dict | None:
    try:
        with open(os.path.join(d, RECORD), encoding="utf-8") as f:
            rec = json.load(f)
    except (OSError, ValueError):
        return None
    return rec if isinstance(rec, dict) else None


def write_record(d: str, rec: dict) -> None:
    path = os.path.join(d, RECORD)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def record_matches(rec: dict | None, entry: dict) -> bool:
    """The installed engine is exactly ``entry``'s archive."""
    return (isinstance(rec, dict) and rec.get("id") == entry["id"]
            and rec.get("cef_version") == entry["cef_version"]
            and rec.get("sha256") == entry.get("sha256"))


def installed(entry: dict | None) -> str | None:
    """The engine folder of ``entry`` in the store when it is there and its
    record names this exact archive; else None. Cheap: one small read."""
    if not entry or not downloadable(entry):
        return None
    d = install_dir(entry)
    rec = read_record(d)
    if not record_matches(rec, entry):
        return None
    rel = rec.get("engine")
    if not isinstance(rel, str) or os.path.isabs(rel) or ".." in rel.split("/"):
        return None
    engine = os.path.join(d, rel)
    return engine if os.path.isdir(engine) else None


def enabled() -> bool:
    """The store is used only with ``browser_engine_download_enabled`` on
    (off by default: this lands dark, D1762)."""
    try:
        from fused_render.shell.prefs import browser_engine_download_enabled
    except ImportError:
        return False
    try:
        return browser_engine_download_enabled()
    except Exception:  # noqa: BLE001 — unreadable prefs mean off
        return False


def store_engine() -> tuple[str, dict] | None:
    """``(engine folder, entry)`` when the store holds this Mac's engine and
    the preference is on; else None."""
    if not enabled():
        return None
    entry = chosen()
    d = installed(entry)
    return (d, entry) if d else None


def in_store(path: str | None) -> bool:
    if not path:
        return False
    root = os.path.realpath(store_dir())
    return os.path.realpath(path).startswith(root + os.sep)


def note_loaded(engine_path: str, now: float | None = None) -> list[str]:
    """The engine at ``engine_path`` started in this process: stamp its
    record (`loaded` once, `used` every time) and remove what it replaces —
    other engines nobody used for `PRUNE_AFTER_S`, and leftover temp / trash
    folders. Returns what was removed. A no-op for an engine outside the store."""
    if not in_store(engine_path):
        return []
    now = time.time() if now is None else now
    root = store_dir()
    mine = os.path.realpath(engine_path)
    keep = None
    for name in os.listdir(root):
        d = os.path.join(root, name)
        if os.path.isdir(d) and mine.startswith(os.path.realpath(d) + os.sep):
            keep = name
            rec = read_record(d) or {}
            rec.setdefault("loaded", now)
            rec["used"] = now
            write_record(d, rec)
    if keep is None:
        return []
    removed = []
    for name in os.listdir(root):
        d = os.path.join(root, name)
        if name == keep or name == PARTIAL_DIR or not os.path.isdir(d):
            continue
        if name.startswith((TEMP_PREFIX, TRASH_PREFIX)):
            # A temp folder may be another process's download in flight.
            if now - _mtime(d) < 3600:
                continue
        else:
            rec = read_record(d) or {}
            last = rec.get("used") or rec.get("installed") or _mtime(d)
            if now - float(last) < PRUNE_AFTER_S:
                continue
        shutil.rmtree(d, ignore_errors=True)
        removed.append(name)
    if removed:
        logger.info("engine store: removed %s after %s loaded", ", ".join(removed), keep)
    return removed


def _mtime(path: str) -> float:
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0.0
