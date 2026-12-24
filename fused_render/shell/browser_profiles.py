"""Browser profiles: Chrome-style "as whom" for browser tabs (D1741, SPEC BT-15).

A profile is a REAL FOLDER, `<fused_dir>/browser/<Profile Name>/` — the folder
name is the profile's name — carrying a marker, `.fused/profile.json`
(`{"v": 1, "id": "bp_…", "colour": …, "created": …}`). A folder there without
a readable marker stays a plain folder. Each web site the profile has loaded
is a folder in it (`browser_sites`, D1816 / BT-16).

The profile's cookies and site data are NEVER in the workspace: they live in
the engine's own store, `<base_home>/chromium/profile/tab-<id>/`, which the
Chromium side opens per tab (`engine_store`). The id, not the name, is what a
tab and a chat carry, so a rename keeps every tab and chat working.

A private registry (`<base_home>/browser_profiles/registry.json`) remembers
where each id was last seen. That is how a folder renamed or moved in Finder
is FOUND AGAIN (its chats are carried along before the Tasks listing's
missing-folder archiver can see them gone), how a Finder copy is told apart
from its source (the copy gets a fresh id), and which engine stores may be
deleted (only those of profiles deleted here — never one the registry does
not list, which another workspace root may own).

Everything is inert while the Browser tabs switch (`browser_tabs_enabled`) is
off: no `browser/` folder is made and `engine_store` answers None (the global
store, as before).
"""
from __future__ import annotations

import logging
import os
import re
import secrets
import shutil
import threading
import time

from fused_render.shell import browser_sites, prefs, storage
from fused_render.shell.seed import fused_dir

logger = logging.getLogger(__name__)

BROWSER_DIR_NAME = "browser"
COLOURS = ("green", "blue", "orange", "purple", "red", "teal", "pink", "grey")
DEFAULT_NAME = "Personal"
DEFAULT_COLOUR = "blue"
MAX_NAME = 40
#: The profile picked in Manage profiles (D1830); none picked, the first.
PREFERRED_PREF = "browser_default_profile"
#: A profile folder gone from disk keeps its sign-ins this long (scope D10).
GONE_KEEP_S = 30 * 24 * 3600
RECONCILE_EVERY_S = 2.0
STORE_PREFIX = "tab-"

_ID_RE = re.compile(r"^bp_[0-9a-f]{12}$")

GITIGNORE = "*\n"
CLAUDE_MD = """# Browser profiles

Each folder here is a browser profile kept by the Fused Render app (its name is
the profile's name), and `.fused/profile.json` marks the folder as a profile.

Each folder in a profile that holds `.fused/site.json` is one web site visited
in that profile: chats started on the site work in it, and you may read and
write files there. The records in `.fused` folders (the sites visited and the
pages last open there) are the app's: do not edit them, and do not read them
unless the user asks you to.

Do not rename or delete the profile and site folders: the app manages them.
"""
#: The text of before D1816, replaced where it is still word for word this.
_OLD_CLAUDE_MD = """# Browser profiles

Each folder here is a browser profile kept by the Fused Render app (its name is
the profile's name), and `.fused/profile.json` marks the folder as a profile.

The `*.fusedsite` files are the app's browsing records: the web sites visited
in that profile and the pages last open there. Do not edit them, and do not
read them unless the user asks you to.

Do not edit, rename or delete these files or folders: the app manages them.
"""

_LOCK = threading.RLock()
#: Bumped on every marker write here: the live list is memoised on it and on
#: `browser/`'s own mtime (a rename, a new or removed folder).
_GEN = 0
_LIST_MEMO: dict = {"key": None, "rows": []}
_RECONCILED: dict = {"at": None, "root": None}
#: Set by the Chromium side (`set_store_release`): asked before a deleted
#: profile's store is removed while the app runs.
_STORE_RELEASE = None
#: This process's engine (`before_engine_start`): did it start, and were
#: profiles live then (the switch on and a default profile)? Profiles only
#: come alive in a run whose engine started with them: the one-time cookie
#: copy runs before the engine starts, so a switch turned on mid-run waits
#: for the next start (D1741). No engine in this process (a plain server):
#: `started` stays False and nothing is held back.
_ENGINE = {"started": False, "live": False}


# ---- places ---------------------------------------------------------------------


def enabled() -> bool:
    return prefs.browser_tabs_enabled()


def browser_dir() -> str:
    return os.path.join(fused_dir(), BROWSER_DIR_NAME)


def is_under_browser(path, resolve: bool = True) -> bool:
    """Whether `path` is `<fused_dir>/browser` or anything in it — the
    privacy guards' one question (LAN door, Share, app discovery, app git).
    Compared case-folded, so `BROWSER/…` on a case-insensitive disk is caught
    too, and with symlinks resolved unless `resolve` is off (a listing that
    only needs the spelling, per row)."""
    if not isinstance(path, str) or not path:
        return False
    try:
        real = os.path.abspath(os.path.expanduser(path))
        root = browser_dir()
        if resolve:
            real, root = os.path.realpath(real), os.path.realpath(root)
    except (OSError, ValueError):
        return False
    p, r = real.casefold(), root.casefold().rstrip(os.sep)
    return p == r or p.startswith(r + os.sep)


def is_private(path, resolve: bool = True) -> bool:
    """The privacy guards' question (the LAN door, Share): is `path` browsing
    data the app keeps? With the Browser tabs switch on: anything under
    `<fused_dir>/browser/`. With it off: only what lies inside a real profile
    folder there (one holding its `.fused/profile.json` marker, left from a
    time the switch was on) — a `browser/` folder of the user's own is theirs,
    as before profiles existed. Never raises."""
    if not is_under_browser(path, resolve=resolve):
        return False
    if enabled():
        return True
    try:
        real = os.path.abspath(os.path.expanduser(path))
        root = browser_dir()
        if resolve:
            real, root = os.path.realpath(real), os.path.realpath(root)
    except (OSError, ValueError):
        return True
    root = root.rstrip(os.sep)
    # `is_under_browser` matched case-folded: cut the root off by length.
    first = real[len(root) + 1:].split(os.sep)[0]
    if not first:
        return False
    return read_marker(os.path.join(root, first)) is not None


def registry_path() -> str:
    return os.path.join(storage.base_home_dir(), "browser_profiles", "registry.json")


def valid_id(value) -> bool:
    return isinstance(value, str) and bool(_ID_RE.match(value))


def new_id() -> str:
    return "bp_" + secrets.token_hex(6)


def marker_path(folder: str) -> str:
    return os.path.join(folder, ".fused", "profile.json")


def read_marker(folder: str) -> dict | None:
    """The folder's marker, or None when it has none we can read (a plain
    folder). Never raises."""
    data = storage.read_json(marker_path(folder))
    if not isinstance(data, dict) or not valid_id(data.get("id")):
        return None
    colour = data.get("colour") if data.get("colour") in COLOURS else DEFAULT_COLOUR
    created = data.get("created")
    if not isinstance(created, (int, float)) or isinstance(created, bool):
        created = 0
    return {"v": 1, "id": data["id"], "colour": colour, "created": int(created)}


def profile_at(path) -> tuple[str, dict] | None:
    """THE PROFILE A PATH IS IN: `(its folder, its marker)` for a profile
    folder, a site folder in it, or anything inside either; None for any other
    path. By spelling, no reconcile."""
    if not isinstance(path, str) or not path:
        return None
    root = os.path.abspath(browser_dir()).rstrip(os.sep) + os.sep
    path = os.path.abspath(path)
    if not path.startswith(root):
        return None
    folder = root + path[len(root):].split(os.sep, 1)[0]
    marker = read_marker(folder)
    return (folder, marker) if marker is not None else None


def is_profile_folder(path) -> bool:
    at = profile_at(path)
    return at is not None and os.path.abspath(path) == at[0]


#: The query that makes a link to a site's folder open the SITE; without it the
#: folder opens as any folder (D1816; frontend browser-entries `SITE_OPEN_SEARCH`).
SITE_DOOR = "?_site=1"


def is_site_folder(path) -> bool:
    """Is `path` a web site's folder, directly in a profile (D1816)? With the
    Browser off there are none: a plain folder (D1803)."""
    if not enabled():
        return False
    at = profile_at(path)
    path = os.path.abspath(path) if at else ""
    return bool(at) and os.path.dirname(path) == at[0] and browser_sites.is_site(path)


def write_marker(folder: str, marker: dict) -> None:
    global _GEN
    storage.write_json(marker_path(folder), {
        "v": 1, "id": marker["id"], "colour": marker["colour"],
        "created": int(marker["created"])})
    _GEN += 1


def _read_registry() -> dict:
    data = storage.read_json(registry_path())
    data = data if isinstance(data, dict) else {}
    profiles = data.get("profiles") if isinstance(data.get("profiles"), dict) else {}
    data["profiles"] = {k: v for k, v in profiles.items()
                        if valid_id(k) and isinstance(v, dict)}
    return data


def _write_registry(reg: dict) -> None:
    storage.write_json(registry_path(), reg)


def _store_root() -> str:
    from fused_render import chromium

    return chromium.profile_dir()


def store_dir(profile_id: str, root_cache_path: str | None = None) -> str:
    """`<root>/tab-<id>`: a direct child of the engine's root cache path.
    Raises ValueError for anything that is not a profile id — the id becomes
    a path part."""
    if not valid_id(profile_id):
        raise ValueError(f"not a profile id: {profile_id!r}")
    return os.path.join(root_cache_path or _store_root(), STORE_PREFIX + profile_id)


# ---- names ------------------------------------------------------------------


def clean_name(raw, exclude_id: str | None = None) -> tuple[str | None, str | None]:
    """`(name, None)` or `(None, plain sentence)`. Trimmed, inner spaces
    collapsed, cut at 40 letters; `/`, `:` and a leading dot refused; unique
    ignoring capitals among the profiles and every other entry in `browser/`."""
    if not isinstance(raw, str):
        return None, "Enter a name."
    name = "".join(ch for ch in re.sub(r"\s+", " ", raw) if ch.isprintable())
    name = re.sub(r" {2,}", " ", name).strip()
    name = name[:MAX_NAME].strip()
    if not name:
        return None, "Enter a name."
    if "/" in name or ":" in name or "\\" in name:
        return None, "A name cannot contain / or :."
    if name.startswith("."):
        return None, "A name cannot start with a dot."
    taken = set()
    for row in list_profiles():
        if row["id"] != exclude_id:
            taken.add(row["name"].casefold())
    own = get(exclude_id) if exclude_id else None
    try:
        for entry in os.listdir(browser_dir()):
            if own is None or entry.casefold() != own["name"].casefold():
                taken.add(entry.casefold())
    except OSError:
        pass
    if name.casefold() in taken:
        return None, "Name already used."
    return name, None


# ---- reading the disk -----------------------------------------------------------


def _scan() -> dict[str, list[tuple[str, dict]]]:
    """id -> [(folder, marker)] for every profile folder directly in
    `browser/`."""
    out: dict[str, list[tuple[str, dict]]] = {}
    root = browser_dir()
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return out
    for name in names:
        if name.startswith("."):
            continue
        folder = os.path.join(root, name)
        if os.path.islink(folder) or not os.path.isdir(folder):
            continue
        marker = read_marker(folder)
        if marker is not None:
            out.setdefault(marker["id"], []).append((folder, marker))
    return out


def _settle_move(old: str, new: str) -> None:
    """A profile folder moved outside the app: the same chat relocation and
    store rewrite `POST /api/fs/rename` runs after its own move."""
    try:
        from fused_render.server import fs_mutate

        fs_mutate.settle_folder_move(old, new)
    except Exception:  # noqa: BLE001 — a reconcile never fails a listing
        logger.warning("browser: could not carry chats %s -> %s", old, new, exc_info=True)


def reconcile(force: bool = False) -> None:
    """Bring the registry in line with `browser/` on disk (throttled to once
    per RECONCILE_EVERY_S unless `force`). Never raises.

    * an id seen at a NEW path — renamed or moved in Finder: its chats and the
      app's stores follow (`_settle_move`), before anything else can call the
      old folder missing;
    * the same id in two folders — a Finder copy: the newcomer gets a fresh
      id (no sign-ins; its site folders stay);
    * an id the registry marks deleted showing up again — restored from the
      Trash after an app delete: it comes back under a fresh id, signed out,
      and its chats with it;
    * a folder gone — `gone_since`; back again — cleared; gone longer than
      GONE_KEEP_S — marked deleted, so its store goes at the next start."""
    root = fused_dir()
    now = time.monotonic()
    with _LOCK:
        last = _RECONCILED["at"]
        if (not force and last is not None and _RECONCILED["root"] == root
                and now - last < RECONCILE_EVERY_S):
            return
        _RECONCILED.update(at=now, root=root)
        _LIST_MEMO["key"] = None  # a hand edit to a marker shows within one pass
        try:
            _reconcile(root)
        except Exception:  # noqa: BLE001
            logger.warning("browser: profile reconcile failed", exc_info=True)


def _reconcile(root: str) -> None:
    ts = int(time.time())
    reg = _read_registry()
    entries = reg["profiles"]
    changed = False
    found = _scan()
    # Copies first: one folder keeps the id, every other one is a new profile.
    for pid, places in list(found.items()):
        if len(places) < 2:
            continue
        entry = entries.get(pid) or {}
        keeper = next((p for p in places if p[0] == entry.get("path")), places[0])
        found[pid] = [keeper]
        for folder, marker in places:
            if folder == keeper[0]:
                continue
            fresh = {**marker, "id": new_id(), "created": ts}
            try:
                write_marker(folder, fresh)
            except OSError:
                continue
            found[fresh["id"]] = [(folder, fresh)]
    for pid, [(folder, marker)] in list(found.items()):
        entry = entries.get(pid)
        name = os.path.basename(folder)
        if entry is not None and entry.get("deleted"):
            fresh = {**marker, "id": new_id(), "created": marker["created"] or ts}
            try:
                write_marker(folder, fresh)
            except OSError:
                continue
            try:
                browser_sites.reassign_profile(pid, fresh["id"])
            except OSError:
                pass
            pid, marker, entry = fresh["id"], fresh, None
        if entry is not None and entry.get("root") not in (None, root):
            other = entry.get("path")
            if other and other != folder and (read_marker(other) or {}).get("id") == pid:
                # The same id under another workspace root: a copy of it.
                fresh = {**marker, "id": new_id(), "created": ts}
                try:
                    write_marker(folder, fresh)
                except OSError:
                    continue
                pid, marker, entry = fresh["id"], fresh, None
        if entry is None:
            entries[pid] = {"root": root, "path": folder, "name": name,
                            "colour": marker["colour"], "seen": ts,
                            "gone_since": None, "deleted": None, "order": time.time_ns()}
            changed = True
            continue
        old = entry.get("path")
        if old and old != folder:
            if changed:
                _write_registry(reg)
            changed = False
            _settle_move(old, folder)
            reg = _read_registry()
            entries = reg["profiles"]
            entry = entries.setdefault(pid, {})
        update = {"root": root, "path": folder, "name": name, "colour": marker["colour"],
                  "gone_since": None, "deleted": None}
        if any(entry.get(k) != v for k, v in update.items()) or not entry.get("seen"):
            entry.update(update)
            entry["seen"] = ts
            changed = True
    for pid, entry in entries.items():
        if pid in found or entry.get("deleted") or entry.get("root") != root:
            continue
        if not entry.get("gone_since"):
            entry["gone_since"] = ts
            changed = True
        elif ts - int(entry["gone_since"]) > GONE_KEEP_S:
            entry["deleted"] = ts
            changed = True
    if changed:
        _write_registry(reg)
    live = {pid: places[0][0] for pid, places in found.items()}
    _retry_moves(live)
    _settle_sites(live)


#: Profile folder -> its mtime when it last held no site file to migrate: a
#: pass over a settled profile is one stat.
_SITES_SETTLED: dict[str, int] = {}


def _settle_sites(live: dict[str, str]) -> None:
    """The site files of before D1816 become site folders, and the chats of
    each go to it, those running now on a later pass
    (`browser_sites.migrate_folder`, `move_chats`). Only while the Browser is
    on. `live`: id -> profile folder."""
    if not enabled():
        return
    unfinished = set(_moves(_read_registry()).values())
    settled = []
    for pid, folder in live.items():
        try:
            stamp = os.stat(folder).st_mtime_ns
            if _SITES_SETTLED.get(folder) != stamp:
                if browser_sites.migrate_folder(pid, folder, _carry_site(folder)):
                    _SITES_SETTLED[folder] = os.stat(folder).st_mtime_ns
            # A rename that left chats behind settles first (`_retry_moves`):
            # they are not in this folder's bucket yet.
            if pid not in unfinished:
                settled += browser_sites.move_chats(folder)
        except Exception:  # noqa: BLE001 — tried again on the next pass
            logger.warning("browser: could not settle the sites of %s", folder, exc_info=True)
    if settled:
        _tasks_changed()


def _carry_site(folder: str):
    """`carry(old file, new folder)`, False when a store failed: favourites, recents, scheduled tasks and
    the pin that name the file follow it. The stores are read once, on the
    first site, and only one they name is rewritten (a profile has hundreds)."""
    from urllib.parse import quote

    from fused_render import pin_store, schedule, workspace_migration

    seen: list[str] = []

    def stores():
        for path in (os.path.join(storage.home_dir(), "bookmarks.json"),
                     os.path.join(storage.home_dir(), "recents.json"), schedule.store_path(),
                     os.path.join(workspace_migration._app_support_dir(), pin_store.PIN_FILENAME)):
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    yield fh.read()
            except OSError:
                pass

    def carry(old: str, new: str) -> bool:
        if not seen:
            seen.append("\n".join(stores()))
        name = os.path.basename(old)
        if name in seen[0] or quote(name) in seen[0]:
            return workspace_migration.rewrite_absolute_paths(old, new)
        return True
    return carry


def _tasks_changed() -> None:
    try:
        from fused_render import tasks_watch

        tasks_watch.notify_all()
    except Exception:  # noqa: BLE001
        logger.debug("browser: tasks notify failed", exc_info=True)


def _row(pid: str, folder: str, colour: str, created: int = 0, missing: bool = False,
         name: str | None = None) -> dict:
    name = name if name is not None else os.path.basename(folder)
    return {"id": pid, "name": name, "colour": colour,
            "letter": (name[:1] or "?").upper(), "path": folder,
            "created": created, "missing": missing}


def list_profiles(include_missing: bool = False) -> list[dict]:
    """The live profiles, oldest first (the first owns what names none); with
    `include_missing`, then the ones whose folder is gone (kept 30 days)."""
    reconcile()
    rows = _live_rows()
    if include_missing:
        root = fused_dir()
        live = {r["id"] for r in rows}
        for pid, entry in sorted(_read_registry()["profiles"].items()):
            if (pid in live or entry.get("deleted") or not entry.get("gone_since")
                    or entry.get("root") != root):
                continue
            colour = entry.get("colour") if entry.get("colour") in COLOURS else DEFAULT_COLOUR
            rows.append(_row(pid, str(entry.get("path") or ""), colour, missing=True,
                             name=str(entry.get("name") or "")))
    return rows


def _live_rows() -> list[dict]:
    """The live profiles as the disk shows them now, WITHOUT a reconcile and
    without `_LOCK`: the markers in `browser/`, memoised on its mtime. A
    profile renamed in Finder is already found here under its id (the store
    goes by id), so the engine's lookup (`engine_store`, AppKit's main
    thread) never needs the registry brought up to date first (D1741)."""
    root_dir = browser_dir()
    try:
        stamp = os.stat(root_dir).st_mtime_ns
    except OSError:
        stamp = None
    key = (root_dir, stamp, _GEN)
    if _LIST_MEMO["key"] != key or stamp is None:
        live = []
        order = {pid: e.get("order") or 0 for pid, e in _read_registry()["profiles"].items()}
        for pid, places in _scan().items():
            folder, marker = places[0]
            live.append(_row(pid, folder, marker["colour"], marker["created"]))
        # Oldest first; two made in the same second by the order they were made.
        live.sort(key=lambda r: (r["created"], order.get(r["id"], 0), r["name"].casefold()))
        _LIST_MEMO.update(key=key, rows=live)
    return [dict(r) for r in _LIST_MEMO["rows"]]


def get(profile_id) -> dict | None:
    """The live profile with this id, else None (bad ids included)."""
    if not valid_id(profile_id):
        return None
    return next((r for r in list_profiles() if r["id"] == profile_id), None)


def last_known_name(profile_id) -> str | None:
    """The name the registry last saw for this id — also a deleted or gone
    profile's (a chat of it still names it). None for an id it never knew."""
    if not valid_id(profile_id):
        return None
    name = (_read_registry()["profiles"].get(profile_id) or {}).get("name")
    return name if isinstance(name, str) and name else None


def default_profile() -> dict | None:
    """The FIRST profile: what a tab, a chat or old history naming none is in.
    Never the user's pick (`preferred`): moving it would move those too."""
    rows = list_profiles()
    return rows[0] if rows else None


def resolve(profile_id) -> dict | None:
    """The profile a tab URL means: this id when it is live, else the
    first one (contract §2: a missing or unknown profile is the first)."""
    return get(profile_id) or default_profile()


# ---- making and changing --------------------------------------------------------


def _reads(path: str, text: str) -> bool:
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read(len(text) + 1) == text
    except (OSError, ValueError):
        return False


def _ensure_browser_dir() -> str:
    """`browser/` with its `.gitignore` (`*`: the browsing records never reach
    a repo above the workspace) and `CLAUDE.md` — each written whenever it is
    missing, also in a `browser/` folder that was there before profiles. Only
    called while profiles are live (the switch on). A file already there is
    left as it is."""
    root = browser_dir()
    os.makedirs(root, exist_ok=True)
    for name, text in ((".gitignore", GITIGNORE), ("CLAUDE.md", CLAUDE_MD)):
        path = os.path.join(root, name)
        if name == "CLAUDE.md" and _reads(path, _OLD_CLAUDE_MD):
            try:
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(text)
            except OSError:
                logger.warning("browser: could not write %s", path, exc_info=True)
        elif not os.path.lexists(path):
            try:
                with open(path, "x", encoding="utf-8") as fh:
                    fh.write(text)
            except OSError:
                logger.warning("browser: could not write %s", path, exc_info=True)
    return root


def _make(name: str, colour: str) -> dict:
    root = _ensure_browser_dir()
    folder = os.path.join(root, name)
    os.makedirs(folder)
    marker = {"v": 1, "id": new_id(), "colour": colour, "created": int(time.time())}
    write_marker(folder, marker)
    reg = _read_registry()
    reg["profiles"][marker["id"]] = {
        "root": fused_dir(), "path": folder, "name": name, "colour": colour,
        "seen": marker["created"], "gone_since": None, "deleted": None,
        "order": time.time_ns()}
    _write_registry(reg)
    _RECONCILED["at"] = None
    return _row(marker["id"], folder, colour, marker["created"])


def ensure_default() -> dict | None:
    """The first profile, making `browser/` and "Personal" (blue, with an
    empty `google.com` site) the first time a profile is needed — only with
    the Browser tabs switch on; None while it is off."""
    if not enabled():
        return None
    with _LOCK:
        reconcile(force=True)
        row = default_profile()
        if row is not None:
            try:
                _ensure_browser_dir()
            except OSError:
                logger.warning("browser: could not settle %s", browser_dir(), exc_info=True)
            return row
        name, n = DEFAULT_NAME, 1
        while True:
            taken = {e.casefold() for e in _listdir(browser_dir())}
            if name.casefold() not in taken:
                break
            n += 1
            name = f"{DEFAULT_NAME} {n}"
        try:
            row = _make(name, DEFAULT_COLOUR)
        except OSError:
            logger.warning("browser: could not make the first profile", exc_info=True)
            return None
        browser_sites.ensure_file(row["path"], browser_sites.SEARCH_SITE)
        return row


def _listdir(path: str) -> list[str]:
    try:
        return os.listdir(path)
    except OSError:
        return []


def create(name, colour=None) -> tuple[dict | None, str | None]:
    with _LOCK:
        clean, error = clean_name(name)
        if error:
            return None, error
        if colour is not None and colour not in COLOURS:
            return None, "Pick one of the colours."
        if colour is None:
            used = {r["colour"] for r in list_profiles()}
            colour = next((c for c in COLOURS if c not in used),
                          COLOURS[len(used) % len(COLOURS)])
        try:
            row = _make(clean, colour)
        except FileExistsError:
            return None, "Name already used."
        except OSError as e:
            return None, f"Could not make the profile folder: {e.strerror or e}."
        browser_sites.ensure_file(row["path"], browser_sites.SEARCH_SITE)
        return row, None


def _fs_rename(src: str, dst: str) -> str | None:
    """Move through `POST /api/fs/rename`'s own code, so chats and the app's
    stores follow exactly as they do for any folder renamed in the app."""
    from fastapi.responses import JSONResponse

    from fused_render.server import fs_mutate

    result = fs_mutate.api_fs_rename(body={"src": src, "dst": dst}, x_fused="1")
    if isinstance(result, JSONResponse):
        try:
            import json

            detail = json.loads(result.body).get("error")
        except (ValueError, AttributeError):
            detail = None
        if result.status_code == 409:
            return "Name already used."
        return f"Could not rename the profile folder ({detail or result.status_code})."
    return None


def rename(profile_id, name) -> tuple[dict | None, str | None]:
    with _LOCK:
        row = get(profile_id)
        if row is None:
            return None, None
        clean, error = clean_name(name, exclude_id=row["id"])
        if error:
            return None, error
        src = row["path"]
        dst = os.path.join(browser_dir(), clean)
        if src == dst:
            return row, None
        if os.path.exists(dst) and os.path.samefile(src, dst):
            # Only the capitals change, on a disk that ignores them: through a
            # hidden name, or the move would see its own target as taken.
            step = os.path.join(browser_dir(), f".renaming-{row['id']}")
            error = _fs_rename(src, step) or _fs_rename(step, dst)
        else:
            error = _fs_rename(src, dst)
        if error:
            return None, error
        _record_path(row["id"], dst)
        return get(row["id"]), None


def _record_path(pid: str, folder: str) -> None:
    reg = _read_registry()
    entry = reg["profiles"].setdefault(pid, {"root": fused_dir(), "seen": int(time.time()),
                                             "gone_since": None, "deleted": None})
    entry.update(path=folder, name=os.path.basename(folder), gone_since=None)
    _write_registry(reg)
    _RECONCILED["at"] = None


def set_colour(profile_id, colour) -> tuple[dict | None, str | None]:
    with _LOCK:
        row = get(profile_id)
        if row is None:
            return None, None
        if colour not in COLOURS:
            return None, "Pick one of the colours."
        marker = read_marker(row["path"])
        if marker is None:
            return None, None
        try:
            write_marker(row["path"], {**marker, "colour": colour})
        except OSError as e:
            return None, f"Could not save the colour: {e.strerror or e}."
        reg = _read_registry()
        if row["id"] in reg["profiles"]:
            reg["profiles"][row["id"]]["colour"] = colour
            _write_registry(reg)
        return get(row["id"]), None


def delete(profile_id) -> tuple[dict | None, str | None, int]:
    """Folder to the Trash, registry `deleted`, the store removed now when
    the engine lets it go (`set_store_release`), else at the next start.
    `(result, error, status)`; the last live profile is refused."""
    from fastapi.responses import JSONResponse

    from fused_render.server import fs_mutate

    with _LOCK:
        row = get(profile_id)
        if row is None:
            return None, "No such profile.", 404
        if len(list_profiles()) <= 1:
            return None, "The last profile cannot be deleted.", 400
        # Remembered voices are removed for good, not moved to the Trash
        # with the folder (D1798); if they cannot be, nothing moves.
        err = _forget_voices(row["path"])
        if err is not None:
            return None, err, 500
        result = fs_mutate.api_fs_delete(body={"path": row["path"], "trash": True},
                                         x_fused="1")
        if isinstance(result, JSONResponse):
            if result.status_code == 501:
                return None, "This computer has no Trash for that folder.", 501
            return None, "Could not move the profile folder to the Trash.", result.status_code
        reg = _read_registry()
        entry = reg["profiles"].setdefault(row["id"], {"root": fused_dir(), "path": row["path"],
                                                      "name": row["name"]})
        entry.update(deleted=int(time.time()), gone_since=None)
        _write_registry(reg)
        _RECONCILED["at"] = None
        _forget_permissions(row["id"])
        store = purge_store(row["id"])
        out = {"deleted": row["id"], "store": store}
        if isinstance(result, dict) and result.get("trashed_to"):
            out["trashed_to"] = result["trashed_to"]
        return out, None, 200


def reset_store(profile_id) -> tuple[dict | None, str | None, int]:
    """Clear browsing data's "Sign out everywhere and clear site data"
    (D1743, SPEC BT-17): the profile's ENGINE STORE goes — every sign-in,
    cookie and bit of site data at once (the engine has no call to clear
    them by date) — through the same release path a delete uses; the
    profile itself (folder, sites, chats, id) stays, so its next tab
    starts signed out. The page closes the profile's tabs first. When the
    engine cannot let go of the store now, the registry says `reset` and the
    next start removes it before the engine starts. `(result, error,
    status)`."""
    with _LOCK:
        row = get(profile_id)
        if row is None:
            return None, "No such profile.", 404
        # The voices remembered from its calls go first: if they cannot be
        # removed, nothing is reported cleared (D1798).
        err = _forget_voices(row["path"])
        if err is not None:
            return None, err, 500
        path = store_dir(row["id"])
        status = "pending"
        release = _STORE_RELEASE
        if release is not None:
            try:
                freed = bool(release(path))
            except Exception:  # noqa: BLE001
                logger.warning("browser: store release failed for %s", row["id"], exc_info=True)
                freed = False
            if freed:
                try:
                    if os.path.isdir(path):
                        shutil.rmtree(path)
                    status = "removed"
                except OSError:
                    logger.warning("browser: could not remove the store %s", path, exc_info=True)
        reg = _read_registry()
        entry = reg["profiles"].setdefault(row["id"], {"root": fused_dir(), "path": row["path"],
                                                      "name": row["name"]})
        if status == "pending":
            entry["reset"] = int(time.time())
        else:
            entry.pop("reset", None)
        _write_registry(reg)
        _forget_permissions(row["id"])
        return {"reset": row["id"], "store": status}, None, 200


def _forget_permissions(profile_id: str) -> None:
    """The sites' remembered camera / microphone / … yeses go with the
    profile and with its cleared site data (D1750)."""
    try:
        from fused_render.shell import browser_site_permissions

        browser_site_permissions.forget_profile(profile_id)
    except Exception:  # noqa: BLE001 — never fails the delete or the reset
        logger.warning("browser: could not forget site permissions of %s", profile_id, exc_info=True)


def _forget_voices(folder: str) -> str | None:
    """The voices remembered from this profile's calls go with the profile
    and with Clear browsing data (D1798). None when they are gone (or there
    were none); else the error to report: the caller does not go on as if
    they were removed."""
    try:
        from fused_render import browser_voices

        browser_voices.forget_profile(folder)
    except Exception:  # noqa: BLE001 — reported, never claimed done
        logger.warning("browser: could not forget the remembered voices of a profile", exc_info=True)
        return "Could not remove the voices remembered from this profile's calls."
    return None


def _sweep_reset_stores(root_cache_path: str) -> None:
    """Before the engine starts: the stores a reset could not remove while
    the app ran (`reset_store`'s `reset` mark) go now; the profile stays."""
    reg = _read_registry()
    changed = False
    for pid, entry in reg["profiles"].items():
        if not entry.get("reset") or entry.get("deleted"):
            continue
        path = store_dir(pid, root_cache_path)
        try:
            if os.path.isdir(path):
                shutil.rmtree(path)
        except OSError:
            logger.warning("browser: could not remove the reset store %s", path, exc_info=True)
            continue
        entry.pop("reset", None)
        changed = True
    if changed:
        _write_registry(reg)


# ---- the default for new tabs (D1830) ---------------------------------------------


def preferred() -> str | None:
    """The profile a new tab naming none opens in: the user's pick while it is
    live, else the first. Read only (no reconcile): also asked while profiles
    wait for the restart."""
    value = prefs.read_prefs().get(PREFERRED_PREF)
    ids = [r["id"] for r in _live_rows()]
    return value if value in ids else (ids[0] if ids else None)


def set_preferred(profile_id: str) -> None:
    if valid_id(profile_id) and prefs.read_prefs().get(PREFERRED_PREF) != profile_id:
        prefs.write_pref(PREFERRED_PREF, profile_id)


# ---- moves done elsewhere -------------------------------------------------------


def rewrite_paths(old_root: str, new_root: str) -> None:
    """`app_state_move.rewrite_stores`' share: a folder moved in the app
    (a profile renamed, or a folder holding `browser/`) — the registry's
    paths follow. Idempotent."""
    old = os.path.abspath(old_root).rstrip(os.sep)
    new = os.path.abspath(new_root).rstrip(os.sep)
    with _LOCK:
        reg = _read_registry()
        changed = False
        for entry in reg["profiles"].values():
            path = entry.get("path")
            if not isinstance(path, str):
                continue
            if path == old or path.startswith(old + os.sep):
                moved = new + path[len(old):]
                entry["path"] = moved
                if os.path.dirname(moved) == browser_dir():
                    entry["name"] = os.path.basename(moved)
                changed = True
        if changed:
            _write_registry(reg)


# ---- chats a rename could not carry yet -----------------------------------------
#
# A profile renamed (in the app or in Finder) carries its chats along
# (`fs_mutate.settle_folder_move`), but a chat still RUNNING keeps its
# transcript at the old path (`claude_session_move.relocate` leaves it
# pending). The registry remembers such a move — `moves`: old path -> profile
# id — and every reconcile tries it again until it is done. Meanwhile a chat
# whose folder is that old path is the profile's chat (`current_path`): its
# current folder, so it is never "Folder missing" and never filed away.

_MOVES_MEMO: dict = {"key": None, "moves": {}}


def _moves(reg: dict) -> dict:
    raw = reg.get("moves")
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items()
            if isinstance(k, str) and os.path.isabs(k) and valid_id(v)}


def note_unfinished_move(old: str, new: str) -> None:
    """`old` moved to `new` but some of its chats stayed behind (running).
    Remembered only when `new` is a profile folder (its marker names the
    id); any other folder is left as before. Never raises."""
    try:
        new = os.path.abspath(new)
        if os.path.dirname(new) != os.path.abspath(browser_dir()):
            return
        marker = read_marker(new)
        if marker is None:
            return
        old = os.path.abspath(old).rstrip(os.sep)
        with _LOCK:
            reg = _read_registry()
            moves = _moves(reg)
            moves[old] = marker["id"]
            reg["moves"] = moves
            _write_registry(reg)
    except Exception:  # noqa: BLE001 — the rename itself is done
        logger.warning("browser: could not note the move %s -> %s", old, new, exc_info=True)


def _retry_moves(live: dict[str, str]) -> None:
    """Try every unfinished move again (`live`: id -> folder now). Done ones,
    ones whose profile is deleted, and ones whose old path is in use again
    are dropped."""
    reg = _read_registry()
    moves = _moves(reg)
    if not moves:
        return
    from fused_render import claude_session_move

    keep: dict[str, str] = {}
    carried = False
    for old, pid in moves.items():
        folder = live.get(pid)
        if folder is None:
            entry = reg["profiles"].get(pid) or {}
            if not entry.get("deleted"):
                keep[old] = pid  # gone for now (moved again in Finder): wait
            continue
        if os.path.lexists(old):
            continue
        try:
            result = claude_session_move.relocate(old, folder)
        except Exception:  # noqa: BLE001
            logger.warning("browser: retrying the move %s -> %s failed", old, folder,
                           exc_info=True)
            keep[old] = pid
            continue
        carried = carried or bool(result.get("moved"))
        if not result.get("complete", True):
            keep[old] = pid
    if keep != moves:
        reg["moves"] = keep
        _write_registry(reg)
    if carried:
        _tasks_changed()


def current_path(path: str) -> str:
    """`path` as it reads now: under the old path of a profile whose rename
    has not carried every chat yet, the profile's current folder (the rest
    of the path kept); anything else as it is. Cheap: no reconcile, the
    registry read once per change."""
    if not isinstance(path, str) or not path:
        return path
    try:
        key = os.stat(registry_path()).st_mtime_ns
    except OSError:
        return path
    if _MOVES_MEMO["key"] != key:
        _MOVES_MEMO.update(key=key, moves=_moves(_read_registry()))
    moves = _MOVES_MEMO["moves"]
    if not moves:
        return path
    for old, pid in moves.items():
        if path == old or path.startswith(old + os.sep):
            folder = next((r["path"] for r in _live_rows() if r["id"] == pid), None)
            if folder and folder != old:
                return folder + path[len(old):]
    return path


# ---- the engine's stores ----------------------------------------------------------


def engine_store(profile_id=None) -> str | None:
    """The engine store folder a browser tab of `profile_id` uses: the
    profile's own `tab-<id>` (None id, an unknown id = the default profile,
    contract §2). None = the global store as before: the switch is off, or
    there is no profile at all. Path only.

    Called on AppKit's main thread as a view is made (`chromium.profile_store`
    from `browser_views`): a cheap lookup only — no reconcile, no chat
    relocation, no `_LOCK` (a reconcile on the server thread may hold it
    while it carries chats). The server-side callers (the profiles routes,
    the task listing) run the reconcile (D1741)."""
    if not enabled() or not _ENGINE["live"]:
        return None
    if profile_id is not None and not valid_id(profile_id):
        profile_id = None
    rows = _live_rows()
    row = next((r for r in rows if r["id"] == profile_id), None) or (rows[0] if rows else None)
    if row is None:
        return None
    return store_dir(row["id"])


def engine_ready() -> bool:
    """The page may use profiles (`hello.profiles`, with the engine's own
    support): the switch is on, it was on when this run's engine started,
    and a default profile exists. Main thread, the same cheap lookup as
    `engine_store`."""
    return enabled() and _ENGINE["live"] and bool(_live_rows())


def waiting_for_restart() -> bool:
    """This process's engine started with profiles off (the switch was off,
    or no profile could be made): the switch is on now, but profiles wait
    for the next start (Settings says "Restart the app to use profiles.")."""
    return _ENGINE["started"] and not _ENGINE["live"]


def set_store_release(fn) -> None:
    """The Chromium side registers `fn(store_path) -> bool`: close what holds
    that store and answer True once the engine no longer uses it (or False
    when that cannot be had now)."""
    global _STORE_RELEASE
    _STORE_RELEASE = fn


def purge_store(profile_id: str, root_cache_path: str | None = None) -> str:
    """Remove a DELETED profile's engine store: "removed", or "pending" when
    the engine still holds it (then the next start removes it).

    Removed while the app runs, the registry entry stays (still `deleted`)
    until the next start sweeps the folder once more: the engine keeps a
    released store's Chromium profile alive until it quits and writes a few
    files back into the folder (seen in the integrated proof, 2026-12-21:
    README, DIPS, GCM Store — no cookies). Only the before-start sweep
    (`root_cache_path` given) forgets the entry."""
    if not valid_id(profile_id):
        return "pending"
    entry = _read_registry()["profiles"].get(profile_id) or {}
    if not entry.get("deleted"):
        return "pending"
    path = store_dir(profile_id, root_cache_path)
    if root_cache_path is None:
        release = _STORE_RELEASE
        if release is None:
            return "pending"
        try:
            if not release(path):
                return "pending"
        except Exception:  # noqa: BLE001
            logger.warning("browser: store release failed for %s", profile_id, exc_info=True)
            return "pending"
    try:
        if os.path.isdir(path):
            shutil.rmtree(path)
    except OSError:
        logger.warning("browser: could not remove the store %s", path, exc_info=True)
        return "pending"
    if root_cache_path is not None:
        with _LOCK:
            reg = _read_registry()
            reg["profiles"].pop(profile_id, None)
            _write_registry(reg)
    return "removed"


def _copy_cookie_jar(root_cache_path: str, store: str) -> None:
    """The global store's cookie jar only (`Default/Network/Cookies*`, the
    older `Default/Cookies*`) into the new store's matching place."""
    copied = 0
    for src_sub, dst_sub in ((("Default", "Network"), ("Network",)), (("Default",), ())):
        src_dir = os.path.join(root_cache_path, *src_sub)
        dst_dir = os.path.join(store, *dst_sub)
        for name in _listdir(src_dir):
            if not name.startswith("Cookies"):
                continue
            src = os.path.join(src_dir, name)
            if not os.path.isfile(src):
                continue
            os.makedirs(dst_dir, mode=0o700, exist_ok=True)
            shutil.copy2(src, os.path.join(dst_dir, name))
            copied += 1
    logger.info("browser: copied %d cookie file(s) into %s", copied, store)


def before_engine_start(root_cache_path: str) -> None:
    """Called once before the engine starts. With the switch on: the first
    profile exists, and — once ever — today's sign-ins (the cookie jar only)
    are copied into it, and the stores of profiles deleted here are removed.
    With the switch off it does nothing at all (no scan, no registry write,
    no chat moved): the feature is inert. Never raises. Records whether
    profiles are live in this run (`_ENGINE`)."""
    live = False
    try:
        if not enabled():
            return
        reconcile(force=True)
        row = ensure_default()
        reg = _read_registry()
        if row is not None and not reg.get("cookies_copied"):
            store = store_dir(row["id"], root_cache_path)
            if not os.path.exists(store):
                try:
                    os.makedirs(store, mode=0o700)
                    _copy_cookie_jar(root_cache_path, store)
                except OSError:
                    logger.warning("browser: could not copy sign-ins into %s; it "
                                   "starts signed out", row["name"], exc_info=True)
            reg = _read_registry()
            reg["cookies_copied"] = row["id"]
            _write_registry(reg)
        live = row is not None
        for pid, entry in list(_read_registry()["profiles"].items()):
            if entry.get("deleted"):
                purge_store(pid, root_cache_path)
        _sweep_reset_stores(root_cache_path)
    except Exception:  # noqa: BLE001
        logger.warning("browser: profile setup before the engine failed", exc_info=True)
    finally:
        _ENGINE.update(started=True, live=live)


# ---- signed-in sites ----------------------------------------------------------


def signed_in(profile_id: str) -> list[str]:
    """The site labels this profile's store is signed in to (the bots'
    reader, pointed at the profile's cookie jar)."""
    try:
        from fused_render.bots import browsers as bot_browsers

        store = store_dir(profile_id)
        jar = bot_browsers.cookie_jar(store)
        return bot_browsers.signed_in_sites(jar) if jar else []
    except Exception:  # noqa: BLE001
        return []
