"""The launcher's data: what it can open, how a query ranks it, its settings.

The launcher (the ``/launcher`` page in ``launcher_panel.py``) is a
Spotlight-like panel on a global shortcut (⌥Space by default): an empty
query lists the RECENTLY OPENED apps (``routers.apps.recent_apps`` — the
clock Home's strip reads, stamped whenever an app page renders, D301),
newest open first, with the sidebar's desk (``current_apps``, newest-added
first) filling any gap below them; typing searches every app this machine
knows — those, every app in the workspace (``app_listing.workspace_apps``,
which covers the ``showcase`` and ``local`` tags), the linked folders
(``registered_apps``). The same set the /apps hub shows — a ``.fused`` file
is an installer, not an app (AF-14), and is not listed — and, with Canvases
on, every canvas of the account, cloned or not (``kind: "canvas"``, opened
in its editor) — and for "new canvas
<name>" a "Create canvas <name>" row at the top (`new_canvas_row`,
``kind: "new-canvas"``), which makes it in the Canvases catalog and opens it. Under the app rows, a non-empty query also lists files
and folders from the file index (``file_results``): the home search box's
engine, a handful of rows, opened in the explorer — its own groups of BOTS
(``bot_results``: every bot and every expert, ``kind: "bot"``, opened on the
Bots page as the Dock opens one) and TASKS (``task_results``: the Tasks
listing matched on title and number, ``kind: "task"``), so neither competes
with the apps for their nine rows — and, with Canvases on,
a few objects from the indexed S3 buckets (``remote_results``,
``kind: "s3"``: the Home search's "Fused assets" group), opened in the
explorer at their ``s3://`` address. The bottom rows
(`home_rows`: the shell home and the Bots page) sit under the list when the
query is empty and rank with everything else when it is not.

Settings live in ``prefs.json`` (shell/prefs.py), one key::

    {"launcher_hotkey": "alt+space"}

The hotkey opens the launcher (``hotkey.py`` spec syntax) — the launcher's
only system-wide shortcut. While the launcher is up, ⌥1…9 open the Nth row
shown and ⌥0 the shell home (the page's own keys, launcher-view.ts). Missing
or corrupt → the default (``hotkey.DEFAULT_SPEC``). A
``launcher_row_modifier`` left in prefs.json by an older build (global
``<modifier>+1…9`` app shortcuts, removed 2026-12-11) is ignored.

``search`` is pure and ranks by match quality then by registry order: a
name that starts with the query, then a word inside the name that does,
then the query as a substring, then its letters in order (``"os"`` finds
``OpenSVG``). Page titles are searched too. Case-insensitive throughout.

``native_hooks`` is what the uvicorn thread may call into AppKit-land:
`app.py` fills it once the panel exists (``rebind``, ``hotkey_bound``,
``open_keys``); each hook hops to the main thread itself.
Empty on every other platform and under ``fused-render serve``, where the
settings still store but nothing binds.

Ported from Render App (fused-render-lite `launcher.py`); the registry and
the settings store are main's.
"""
from __future__ import annotations

import logging
import os
import re
import sys
import threading
import time
import urllib.parse

from fused_render import _flavor, hotkey
from fused_render._view_url_codec import (app_page_path, canonical_fs_path, embed_url_path,
                                          entry_view_url_path, view_url_path)

logger = logging.getLogger(__name__)

MAX_RESULTS = 9  # one ⌥-digit each in the panel

#: Filled by app.py on macOS once the panel exists. See the module docstring.
native_hooks: dict = {}


# ---- settings (prefs.json) --------------------------------------------------------

def _read_prefs() -> dict:
    from fused_render.shell.prefs import read_prefs

    return read_prefs()


def get_hotkey() -> str:
    """The stored shortcut spec, canonical; the default when absent or invalid."""
    raw = _read_prefs().get("launcher_hotkey")
    try:
        return hotkey.canonical(raw) if isinstance(raw, str) else hotkey.DEFAULT_SPEC
    except hotkey.SpecError:
        return hotkey.DEFAULT_SPEC


def canonical_hotkey(spec) -> str:
    """``spec`` canonicalised for storing; raises ``hotkey.SpecError``."""
    return hotkey.canonical(str(spec or ""))


#: The in-app search's shortcut (SPEC §57; prefs.json ``search_hotkey``): an
#: in-app key the shell's pages match themselves, on every platform — never a
#: system hotkey, so nothing here binds it. ``cmd`` is the platform's primary
#: modifier (Ctrl off a Mac), as the frontend's `isMod` reads it.
DEFAULT_SEARCH_HOTKEY = "cmd+k"


def canonical_search_hotkey(spec) -> str:
    """``spec`` canonicalised for storing as the in-app search's shortcut;
    ``hotkey.SpecError`` when malformed or when ⇧ is its only modifier (a
    capital letter is typing, not a shortcut)."""
    value = hotkey.canonical(str(spec or ""))
    if not set(value.split("+")[:-1]) & {"cmd", "ctrl", "alt"}:
        raise hotkey.SpecError("add ⌘/Ctrl, ⌃ or ⌥ — ⇧ alone is typing")
    return value


def get_search_hotkey() -> str:
    """The stored in-app search shortcut, canonical; the default when absent or invalid."""
    raw = _read_prefs().get("search_hotkey")
    try:
        return canonical_search_hotkey(raw) if isinstance(raw, str) else DEFAULT_SEARCH_HOTKEY
    except hotkey.SpecError:
        return DEFAULT_SEARCH_HOTKEY


def settings() -> dict:
    """What the pages read: the shortcut with its display form, whether the
    panel exists in THIS process (the packaged macOS app installs the
    hooks; a `fused-render serve` on a Mac has no panel, so the Preferences
    section stays hidden there), whether the system accepted the
    binding (None = nothing has tried)."""
    spec = get_hotkey()
    bound = native_hooks.get("hotkey_bound")
    return {
        "available": sys.platform == "darwin" and "rebind" in native_hooks,
        "hotkey": spec,
        "display": hotkey.display(spec),
        "bound": bound() if bound is not None else None,
    }


# ---- who holds the live shortcuts suspended (POST /api/launcher/suspend) -----------------

#: How long a named hold lasts without being re-asserted. An in-app search
#: (SPEC §57) holds the launcher's system-wide shortcut while it is up (else
#: ⌥Space would open the native panel over it) and re-asserts
#: well inside this; a window that dies without saying so (a crash, no
#: `pagehide`) lets go when it runs out, so ⌥Space is never dead for good.
SUSPEND_TTL_S = 45.0

#: The Preferences recorder's hold: it names no holder and keeps today's
#: behaviour — on until its own off, no expiry.
RECORDER_HOLDER = "_recorder"

_suspend_lock = threading.Lock()
#: Held from a transition to its native call, so the native side hears the
#: on/off calls in the order the holds changed (two requests on two threads
#: could otherwise hand it a stale False after a newer True). Safe to hold
#: across the call: app.py's hook only queues onto the main thread
#: (`AppHelper.callAfter`), never blocks on it nor calls back in here.
_suspend_apply_lock = threading.Lock()
_suspend_holders: dict[str, float | None] = {}  # holder -> expiry (monotonic), None = until released
#: Named holds already let go -> until when a take in that name is refused. A
#: page going away sends its give-back at once, so a re-assert still on the wire
#: can arrive after it; taken, it would keep the shortcuts off for a full
#: `SUSPEND_TTL_S` with nobody left to release it. A holder id names one
#: opening and is never used again, so refusing it costs nothing.
_suspend_released: dict[str, float] = {}
_suspend_timer: threading.Timer | None = None


def _now() -> float:
    return time.monotonic()


def _apply_suspend(on: bool) -> None:
    hook = native_hooks.get("suspend")
    if hook is not None:
        hook(on)


def _prune_holders(now: float) -> None:
    for k in [k for k, exp in _suspend_holders.items() if exp is not None and exp <= now]:
        del _suspend_holders[k]
    for k in [k for k, until in _suspend_released.items() if until <= now]:
        del _suspend_released[k]


def _reschedule_expiry(now: float) -> None:
    global _suspend_timer
    if _suspend_timer is not None:
        _suspend_timer.cancel()
        _suspend_timer = None
    expiries = [exp for exp in _suspend_holders.values() if exp is not None]
    if expiries:
        _suspend_timer = threading.Timer(max(0.0, min(expiries) - now) + 0.05, expire_suspend_holds)
        _suspend_timer.daemon = True
        _suspend_timer.start()


def suspend_hold(holder: str | None, on: bool) -> bool:
    """Take (``on``) or let go of a hold on the live launcher shortcuts. The
    shortcuts are unbound while ANY hold stands and bound again when the last
    one goes, so one window's search closing never re-arms them under another
    window's search or the recorder. ``holder`` None is the Preferences
    recorder's single hold (no expiry); a named hold expires unless re-asserted
    within `SUSPEND_TTL_S`, and once let go its name cannot take again (a
    re-assert that arrives after the give-back). Returns whether the shortcuts
    are suspended now."""
    key = holder or RECORDER_HOLDER
    with _suspend_apply_lock:
        with _suspend_lock:
            now = _now()
            before = bool(_suspend_holders)
            _prune_holders(now)
            if on:
                if holder is None:
                    _suspend_holders[key] = None
                elif key not in _suspend_released:  # a take after its own give-back: late, not a hold
                    _suspend_holders[key] = now + SUSPEND_TTL_S
            else:
                _suspend_holders.pop(key, None)
                if holder is not None:
                    _suspend_released[key] = now + SUSPEND_TTL_S
            after = bool(_suspend_holders)
            _reschedule_expiry(now)
        if after != before:
            _apply_suspend(after)
    return after


def expire_suspend_holds() -> None:
    """Drop the named holds that ran out; the last one gone binds the
    shortcuts again (the expiry timer's callback)."""
    with _suspend_apply_lock:
        with _suspend_lock:
            now = _now()
            before = bool(_suspend_holders)
            _prune_holders(now)
            after = bool(_suspend_holders)
            _reschedule_expiry(now)
        if before and not after:
            _apply_suspend(False)


def notify_settings_changed(hotkey_spec: str) -> None:
    """After a settings write: rebind the launcher shortcut. A no-op where
    no panel exists."""
    rebind = native_hooks.get("rebind")
    if rebind is not None:
        rebind(hotkey_spec)


# ---- registry ------------------------------------------------------------------------

#: The Bots page's row: a second bottom row beside Home
#: (`home_rows`). ``kind: "bots"`` is what the native side dispatches on
#: (app.py ``_open_bots_native``): no key, the page itself.
BOTS_ROW = {"home": True, "path": "", "url": "/bots", "name": "Fused Bot",
            "title": "Fused Bot", "kind": "bots", "pinned": False,
            "recent": False, "running": False, "icon": None}


def home_rows() -> list[dict]:
    """The bottom rows: the shell home (``kind: "home"``, ⌥0 in the panel)
    and the Bots page (`BOTS_ROW`) after it."""
    name = _flavor.display_name()
    home = {"home": True, "path": "", "url": "/", "name": name, "title": name, "kind": "home",
            "pinned": False, "recent": False, "running": False, "icon": None}
    return [home, dict(BOTS_ROW)]

_CACHE_TTL_S = 2.0
_cache_lock = threading.Lock()
_cache: tuple[float, list[dict]] | None = None


def _icon_url(icon: str | None, mtime) -> str | None:
    if not icon:
        return None
    return ("/api/fs/raw?path=" + urllib.parse.quote(icon, safe="/")
            + "&v=" + urllib.parse.quote(str(mtime or "")))


def _folder_row(a: dict, *, pinned: bool, recent: bool = False) -> dict:
    """An app folder's row. Its ``url`` — where ⌘K's in-app search opens it —
    is THE APP, its entry page in the explorer (``a["entry"]``, D1595: a quick
    link opens the app, not its project page), else the app page for a folder
    whose entry is not known or no explorer URL can name (UNC). The native ⌥Space pick opens by ``path``
    (app.py ``_open_from_launcher``), never by this."""
    path = canonical_fs_path(os.path.abspath(a["path"])).rstrip("/") or a["path"]
    entry = a.get("entry")
    return {
        "path": path,
        "url": entry_view_url_path(entry) or app_page_path(path),
        "name": a.get("name") or os.path.basename(path),
        "title": a.get("title") or a.get("name") or os.path.basename(path),
        "kind": "app",
        "pinned": pinned,
        "recent": recent,
        "running": False,
        "icon": _icon_url(a.get("icon"), a.get("icon_mtime")),
    }


def _appfile_row(a: dict, *, recent: bool = False) -> dict:
    path = a["path"]
    return {
        "path": path,
        "url": embed_url_path(path),
        "name": a.get("name") or os.path.basename(path),
        "title": a.get("name") or os.path.basename(path),
        "kind": "appfile",
        "pinned": False,
        "recent": recent,
        "running": False,
        "icon": None,
    }


def canvas_page_for(clone_dir: str) -> str | None:
    """The shell URL PATH a canvas row opens at — the canvas's editor
    (`/canvases/<env>/<name>`, the sidebar's canvas-row door), or None when
    ``clone_dir`` is not a clone. The native side (app.py
    ``_open_from_launcher``) resolves the row's key through this, the way
    `window_policy.shell_path_for` resolves an app folder's."""
    from fused_render.canvases import clone_dir_for

    clone = clone_dir_for(clone_dir)
    if clone is None:
        return None
    env, name, _dir = clone
    return f"/canvases/{env}/{name}"


def _canvas_row(env: str, name: str, clone_dir: str, *, pinned: bool) -> dict:
    """A canvas (`~/Fused/canvas/<env>/user/<name>`, cloned or where its clone
    would be): ``kind: "canvas"``,
    ``path`` the clone dir (the key the open callback receives, and what
    `file_results` dedupes against), ``url`` the canvas editor, ``env`` so
    the panel can say which Fused a same-named prod/unstable pair belongs
    to. Never ``running``: a window's key (`window_policy.window_key_of`)
    names /apps and /explorer URLs only, so no window is ever keyed on a
    canvas page — accepted, not worth a view prefix for the dot."""
    path = canonical_fs_path(os.path.abspath(clone_dir)).rstrip("/") or clone_dir
    return {
        "path": path,
        "url": f"/canvases/{env}/{name}",
        "name": name,
        "title": name,
        "kind": "canvas",
        "env": env,
        "pinned": pinned,
        "recent": False,
        "running": False,
        "icon": None,
    }


def _canvases_offered() -> bool:
    """Whether canvas rows exist at all: the `canvases_enabled` preference
    (D427). Off, the launcher lists no canvas — not even one on the desk,
    which the sidebar hides too (its Canvases section is behind the same
    switch). The flag alone, not the account: the canvas editor answers
    signed out, as every canvases route does."""
    from fused_render.shell.prefs import canvases_enabled

    return canvases_enabled()


#: "new canvas <name>" / "create canvas <name>" — and, before the name, any
#: prefix of "canvas" ("new c", "create canv"): the launcher's way to make a
#: canvas (`new_canvas_row`).
_NEW_CANVAS_RE = re.compile(r"^(?:new|create)\s+(\S+)(?:\s+(.+))?$", re.I)


def _sanitize_canvas_name(raw: str) -> str:
    """canvas-name.ts `sanitizeCanvasName`: spaces become underscores, the
    rest of what a name cannot hold is dropped, capped at the 128 of
    `_NAME_RE`."""
    return re.sub(r"[^A-Za-z0-9_]", "", re.sub(r"\s", "_", raw))[:128]


def _next_canvas_name(taken: set[str]) -> str:
    """canvas-name.ts `generateCanvasName`: ``canvas_<n>``, one past the
    highest taken ``canvas_<n>`` (casefold ``taken``), bumped until free."""
    nums = [int(m.group(1)) for n in taken if (m := re.fullmatch(r"canvas_(\d{1,15})", n))]
    n = max(nums) + 1 if nums else 1
    while f"canvas_{n}" in taken:
        n += 1
    return f"canvas_{n}"


def new_canvas_page_for(key: str) -> str | None:
    """The shell URL a ``new-canvas`` row opens (key ``<env>/<name>``): the
    Canvases catalog on that env with ``create=<name>``, which makes the
    canvas there with no dialog and opens it (Canvases.tsx). None for a key
    that is not an env and a canvas name."""
    from fused_render.canvases import _NAME_RE
    from fused_render.fusedcli import WORKBENCH_ENV_CHOICES

    env, _, name = str(key or "").partition("/")
    if env not in WORKBENCH_ENV_CHOICES or not _NAME_RE.fullmatch(name):
        return None
    return "/canvases?" + urllib.parse.urlencode({"env": env, "create": name})


def new_canvas_row(query: str) -> dict | None:
    """The "Create canvas <name>" row for a query that asks for one
    (`_NEW_CANVAS_RE`), in the default workbench environment; None for any
    other query, with Canvases off, signed out of that env, or when the name
    is taken there (the canvas's own row is the answer then). No name yet
    ("new canvas", "new c") → the catalog's suggested ``canvas_<n>``. Taken
    is judged against this machine's clones and the listing's baseline, as
    the search rows are; the catalog checks the live listing again before it
    creates. Never raises."""
    m = _NEW_CANVAS_RE.match(str(query or "").strip())
    if m is None:
        return None
    word, rest = m.group(1).lower(), (m.group(2) or "").strip()
    if not "canvas".startswith(word) or (rest and word != "canvas"):
        return None
    if not _canvases_offered():
        return None
    try:
        from fused_render import canvases as canvases_mod
        from fused_render.fusedcli import WORKBENCH_ENV_CHOICES, workbench_env

        env = workbench_env()
        if env not in WORKBENCH_ENV_CHOICES or not canvases_mod._logged_in(env):  # noqa: SLF001
            return None
        taken = {n.casefold() for e, n, _d in canvases_mod.cloned_canvases() + canvases_mod.listed_canvases()
                 if e == env}
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("new canvas row failed", exc_info=True)
        return None
    if rest:
        name = _sanitize_canvas_name(rest)
        if not name or name.casefold() in taken:
            return None
    else:
        name = _next_canvas_name(taken)
    key = f"{env}/{name}"
    return {"path": key, "url": new_canvas_page_for(key), "name": f"Create canvas {name}",
            "title": f"Create canvas {name}", "kind": "new-canvas", "env": env,
            "pinned": False, "recent": False, "running": False, "icon": None}


def recent_rows(limit: int = MAX_RESULTS, *, with_opened_at: bool = False) -> list[dict]:
    """The recently opened apps, newest open first — Home's definition
    (`routers.apps.recent_apps`), so the panel and the Home strip never
    disagree about what was opened last. Folders carry the page's title the
    way desk rows do; ``pinned`` says whether the row is also on the desk.
    ``with_opened_at`` adds each row's ``opened_at`` (the palette's recents).
    Never raises: a store that cannot be read is zero rows, and the desk
    still fills the empty query."""
    from fused_render import app_listing, current_apps

    try:
        from fused_render.server.routers.apps import recent_apps

        apps = recent_apps(limit)
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("recent apps failed", exc_info=True)
        return []
    # realpath on both sides: the desk stores canonical abspaths, `app_dict`
    # hands back realpaths, and a symlinked workspace spells them apart.
    try:
        desk = {os.path.realpath(a["path"]) for a in current_apps.read_state()["apps"]}
    except Exception:  # noqa: BLE001
        desk = set()
    rows = []
    for a in apps:
        if a.get("kind") == "appfile":
            row = _appfile_row(a, recent=True)
        else:
            entry = a.get("entry")
            title = app_listing.entry_title(entry) if entry else None
            pinned = os.path.realpath(a["path"]) in desk
            row = _folder_row({**a, "title": title}, pinned=pinned, recent=True)
        if with_opened_at:
            opened = a.get("opened_at")
            row["opened_at"] = float(opened) if isinstance(opened, (int, float)) else None
        rows.append(row)
    return rows


def desk_rows() -> list[dict]:
    """The sidebar's desk (``current_apps``) in the SIDEBAR'S OWN ORDER: the
    stored array is display order, top first — a new app lands at index 0 and
    a drag rewrites the whole list (D1386; it used to be added order with the
    drag held in the browser's localStorage, which this process could not
    see, so this list reversed the file to approximate "newest first"). In
    the launcher's empty-query list they trail the recently opened apps
    (`search`). Folders that are gone are skipped."""
    from fused_render import app_listing, current_apps

    rows = []
    offered = _canvases_offered()
    for a in current_apps.list_apps():
        if not a.get("exists"):
            continue
        canvas = a.get("canvas")
        if canvas:
            # A canvas clone on the desk (its Canvases section): a canvas
            # row to its editor, never an app row to an app page the
            # clone does not have. Dropped outright while the feature is
            # off, as the sidebar drops the section.
            if offered:
                rows.append(_canvas_row(canvas["env"], canvas["name"], a["path"], pinned=True))
            continue
        entry = a.get("entry")
        title = app_listing.entry_title(entry) if entry else None
        rows.append(_folder_row({**a, "title": title}, pinned=True))
    return rows


def _bot_registry() -> list[dict]:
    """The bot rows: every listed bot (``dock._bot_rows``, the one bot.json
    reader the Dock uses too), pinned first by name (casefold, the Dock's
    order), then the rest most recently updated first, then every expert
    (`_expert_rows`). Neither ``recent``
    nor ``pinned`` is set: bots are found by TYPING only — the empty list,
    and so the nine global digit shortcuts, stay the recently opened apps.
    ``path`` is the bot id:
    the key the open callback receives. Never raises: a bots store that
    cannot be read is zero rows."""
    from fused_render import dock

    try:
        bots = dock._bot_rows()  # noqa: SLF001 — the Dock's reader, deliberately shared
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("bot rows failed", exc_info=True)
        return _expert_rows()  # the experts are their own store: still listed
    pinned = sorted((b for b in bots if b["pinned"]), key=lambda b: (b["name"].casefold(), b["id"]))
    rest = sorted((b for b in bots if not b["pinned"]), key=lambda b: -b["updated"])

    def row(b: dict) -> dict:
        return {"kind": "bot", "id": b["id"], "path": b["id"], "url": dock.bot_view_path(b["id"]),
                "name": b["name"], "title": b["name"], "icon": None, "face": b["face"],
                "status": b["status"], "running": b["running"], "needs_you": bool(b.get("needs_you")),
                "pinned": False, "recent": False}

    return [row(b) for b in pinned + rest] + _expert_rows()


def _expert_rows() -> list[dict]:
    """Every expert (`experts.store.all`, by name) as a bot row: the Bots page
    lists them beside the bots and opens one at the same ``/bots/<id>``
    (the left + menu rows them as bots too, D1638). Their working state is
    the experts routes' business, not read here: idle. Never raises."""
    from fused_render import dock
    from fused_render.experts import store as experts_store

    try:
        specs = experts_store.all()
    except Exception:  # noqa: BLE001 — an experts root that cannot be read is zero rows
        logger.debug("expert rows failed", exc_info=True)
        return []
    return [{"kind": "bot", "id": s.id, "path": s.id, "url": dock.bot_view_path(s.id),
             "name": s.name, "title": s.name, "icon": None, "face": s.face or {},
             "status": "idle", "running": False, "expert": True,
             "pinned": False, "recent": False} for s in specs]


#: Bot rows shown for a non-empty query: their own group (``bots`` in the
#: reply), under the apps — so a query that matches nine apps still finds them.
BOT_RESULTS = 4


def bot_results(query: str, limit: int = BOT_RESULTS) -> list[dict]:
    """The bots and experts a typed query matches (`search`'s ranking); none
    for an empty one — the empty list stays the recently opened apps."""
    if not str(query or "").strip():
        return []
    return search(query, _bot_registry(), limit)


# ---- tasks -----------------------------------------------------------------------------

#: Task rows shown for a non-empty query (``tasks`` in the reply).
TASK_RESULTS = 5

#: What a task row carries for the in-app search's door (tasks-lib `taskHref`,
#: the shell's one rule for where a task opens): the listing row's own fields.
_TASK_DOOR_FIELDS = ("key", "session_id", "target", "project", "entry", "entry_origin",
                     "canvas", "status")


def task_page_for(key: str) -> str | None:
    """The shell URL PATH a task row opens at where only a path will do (the
    native panel, app.py ``_open_from_launcher``): the Tasks page with that
    task's chat in its side panel (``/tasks?peek=<key>``, the "Open in Tasks"
    deep link)."""
    if not isinstance(key, str) or not key:
        return None
    return "/tasks?peek=" + urllib.parse.quote(key, safe="")


def task_results(query: str, rows: list[dict], limit: int = TASK_RESULTS) -> list[dict]:
    """The tasks a typed query matches among the Tasks listing's ``rows``
    (routers/tasks.py `launcher_task_rows`): by title — a name that starts
    with it, a word that does, the text inside it; no letters-in-order match,
    which a long title answers for almost any query — or by number
    (``TASK-012``), or a web chat by its profile or a site (`_web_score`). Open tasks before closed (archived) ones, then the better
    match, then the most recently active. Drafts are not tasks here. None for
    an empty query. Pure."""
    q = str(query or "").strip().lower()
    if not q:
        return []
    scored = []
    for r in rows:
        if not isinstance(r, dict) or r.get("kind") == "draft" or not r.get("key"):
            continue
        title = str(r.get("title") or "").strip()
        tid = str(r.get("task_id") or "")
        score = _score(q, {"name": title})
        if score is not None and score >= 30:
            score = None
        # By number only when the query has a digit: every id reads "TASK-…",
        # so "t" or "task" alone would match them all.
        if tid and any(c.isdigit() for c in q) and q in tid.lower() and (score is None or score > 5):
            score = 5
        # …or, for a chat started on a web tab, by its browser profile's name
        # and the sites it went to (D1742, SPEC BT-16): after every title
        # match of the same strength.
        if score is None:
            score = _web_score(q, r.get("web"))
        if score is None:
            continue
        closed = r.get("status") == "archived"
        try:
            at = float(r.get("last_active") or r.get("started") or 0)
        except (TypeError, ValueError):
            at = 0.0
        scored.append((closed, score, -at, len(scored), r))
    scored.sort(key=lambda t: t[:4])
    return task_rows_for([t[4] for t in scored[:limit]])


def _web_score(q: str, web) -> int | None:
    """How well ``q`` names a web chat's profile or one of its sites (the
    listing row's ``web``: ``profile_name``, ``site``, ``sites``) — `_score`
    on each name, the best of them, ranked a step under a title match. None
    for a row that is no web chat or that ``q`` does not name."""
    if not isinstance(web, dict):
        return None
    names = [web.get("profile_name"), web.get("site"), *(web.get("sites") or [])]
    best = None
    for name in names:
        if not isinstance(name, str) or not name:
            continue
        s = _score(q, {"name": name})
        if s is not None and s < 30 and (best is None or s < best):
            best = s
    return None if best is None else min(best + 10, 29)


def task_rows_for(rows: list[dict]) -> list[dict]:
    """Launcher task rows (the shape the search emits) for listing ``rows``, in order."""
    out = []
    for r in rows:
        key = str(r["key"])
        title = str(r.get("title") or "").strip() or str(r.get("task_id") or "") or "Untitled task"
        out.append({"kind": "task", "id": str(r.get("task_id") or ""), "path": key,
                    "url": task_page_for(key), "name": title, "title": title,
                    "status": str(r.get("status") or ""), "icon": None, "running": False,
                    "pinned": False, "recent": False,
                    "task": {f: r.get(f) for f in _TASK_DOOR_FIELDS}})
    return out


def _registry_uncached() -> list[dict]:
    from fused_render import app_listing, registered_apps
    from fused_render.shell.seed import fused_dir

    rows: list[dict] = []
    seen: set[str] = set()

    def key_of(path: str) -> str:
        return os.path.realpath(path)

    for r in recent_rows() + desk_rows():
        k = key_of(r["path"])
        if k in seen:
            continue
        seen.add(k)
        rows.append(r)
    listed: list[dict] = []
    try:
        listed.extend(app_listing.workspace_apps(fused_dir()))
    except Exception:  # noqa: BLE001 — a workspace that cannot be walked is zero rows
        logger.debug("workspace walk failed", exc_info=True)
    try:
        listed.extend(registered_apps.registered_apps())
    except Exception:  # noqa: BLE001
        logger.debug("registered apps failed", exc_info=True)
    # An uninstalled showcase app is hidden here as on the hub (AF-15).
    from fused_render import app_hidden

    listed = app_hidden.drop_hidden(listed)
    for a in listed:
        if not a.get("entry"):
            continue
        k = key_of(a["path"])
        if k in seen:
            continue
        seen.add(k)
        rows.append(_folder_row(a, pinned=False))
    # Every canvas: the clones on this machine (`canvases.cloned_canvases`),
    # then the rest of the account's own listing (`canvases.listed_canvases`,
    # from its disk baseline — a canvas not cloned yet, keyed on where its
    # clone would be, which the realpath dedupe folds into a clone's row).
    # Search-only like a workspace app — only the desk's clones (above) fill
    # the empty query. Behind the canvases_enabled preference
    # (`_canvases_offered`).
    if _canvases_offered():
        from fused_render import canvases as canvases_mod

        canvas_rows: list[tuple[str, str, str]] = []
        for source in (canvases_mod.cloned_canvases, canvases_mod.listed_canvases):
            try:
                canvas_rows.extend(source())
            except Exception:  # noqa: BLE001 — a root or listing that cannot be read is zero rows
                logger.debug("%s failed", source.__name__, exc_info=True)
        for env, name, clone_dir in canvas_rows:
            k = key_of(clone_dir)
            if k in seen:
                continue
            seen.add(k)
            rows.append(_canvas_row(env, name, clone_dir, pinned=False))
    # Bots are not here: they are their own group (`bot_results`).
    return rows


def registry(running=frozenset()) -> list[dict]:
    """Every app the launcher can open: the recently opened ones first
    (newest open first), then the rest of the desk (newest-added first),
    then the workspace + linked apps, then — with Canvases on — every
    canvas of the account, cloned or not (``kind: "canvas"``, search-only
    unless on the desk). Cached
    for a couple of seconds: the workspace walk is not free and a query
    arrives per keystroke. ``running`` marks the rows whose path a window
    shows. Ties in a search keep this order, so a recent app outranks a
    never-opened one with the same match.

    Rows: ``{path, url, name, title, kind, pinned, recent, running, icon}``.
    """
    global _cache
    now = time.monotonic()
    with _cache_lock:
        if _cache is not None and now - _cache[0] < _CACHE_TTL_S:
            rows = _cache[1]
        else:
            rows = _registry_uncached()
            _cache = (now, rows)
    running_abs = {os.path.realpath(p) for p in running}
    return [{**r, "running": os.path.realpath(r["path"]) in running_abs} for r in rows]


def invalidate() -> None:
    """Drop the registry cache (tests; a desk mutation could call it too)."""
    global _cache
    with _cache_lock:
        _cache = None


# ---- search ----------------------------------------------------------------------------

def _subsequence(q: str, s: str) -> bool:
    it = iter(s)
    return all(ch in it for ch in q)


_SUBSEQUENCE_TIER = 30  # `_score` at or above this = letters-in-order only (D1667)


def _score(q: str, row: dict) -> int | None:
    """Lower is better; None when the row does not match."""
    best = None
    for field, penalty in ((row.get("name") or "", 0), (row.get("title") or "", 1)):
        s = field.lower()
        if not s:
            continue
        if s.startswith(q):
            score = 0
        elif any(w.startswith(q) for w in s.replace("-", " ").replace("_", " ").split()):
            score = 10
        elif q in s:
            score = 20
        elif _subsequence(q, s):
            score = 30
        else:
            continue
        score += penalty
        if best is None or score < best:
            best = score
    # A page row's other words ("settings" for a Preferences group): a match there ranks just under a name's (a prefix under its word-start tier, a substring under its substring tier).
    for word in row.get("keywords") or ():
        w = str(word).lower()
        score = 15 if w.startswith(q) else 25 if q in w else None
        if score is not None and (best is None or score < best):
            best = score
    return best


def search(query: str, rows: list[dict], limit: int = MAX_RESULTS) -> list[dict]:
    """An empty query → the recently opened rows, then the desk rows, in
    registry order (recents are already newest first, the desk newest-added
    first, and a row on both lists appears once, where its open put it).
    Otherwise every row that matches, best match first, ties in registry
    order."""
    q = str(query or "").strip().lower()
    if not q:
        return [r for r in rows if r.get("recent") or r.get("pinned")][:limit]
    scored = []
    for i, r in enumerate(rows):
        s = _score(q, r)
        if s is not None:
            scored.append((s, i, r))
    # Letters-in-order hits (score 30/31, D1667) are a fallback: typing only narrows, so they show only when nothing better matched.
    if any(t[0] < _SUBSEQUENCE_TIER for t in scored):
        scored = [t for t in scored if t[0] < _SUBSEQUENCE_TIER]
    scored.sort(key=lambda t: (t[0], t[1]))
    return [r for _s, _i, r in scored[:limit]]


def results(query: str, running=frozenset()) -> list[dict]:
    """``search`` over the live registry plus the bottom rows (`home_rows`).
    An empty query: the list, then the bottom rows after it, never counted
    against the limit — the shell itself (⌥0 in the panel), the Bots page
    beside it. A typed query: the bottom rows take part in the search like
    any row, ranked by `_score` and counted against the limit, so "fus"
    finds the Bots row where it ranks rather than pinning it last; they come
    after the registry in the scored list, so an app with the same match
    outranks them on the index tiebreak."""
    if not str(query or "").strip():
        return list(search(query, registry(running))) + home_rows()
    rows = list(search(query, registry(running) + home_rows()))
    # "new canvas <name>" asks for one thing: its row leads, the search's
    # matches (if any) follow inside the same limit.
    create = new_canvas_row(query)
    return ([create] + rows)[:MAX_RESULTS] if create is not None else rows


# ---- files -----------------------------------------------------------------------------

#: Files and folders shown under the app rows for a non-empty query. Fewer
#: than the apps: they are the second answer, and the panel grows per row.
FILE_RESULTS = 6

#: Where a launcher file search looks: the same root as the shell's home
#: search box. A query may still walk out of it (``~/x``, ``/x``) — that is
#: `resolve_query`'s business, and the launcher inherits it unchanged.
FILE_SEARCH_ROOT = "~"


#: A browser profile's site file (D1742): its rows print the site key, never
#: the extension.
_SITE_EXT = ".fusedsite"


def _browser_on() -> bool:
    """Off, a site file is a plain file and prints its whole name (D1803)."""
    from fused_render.shell import prefs

    return prefs.browser_enabled()


def _file_row(path: str, is_dir: bool) -> dict:
    path = canonical_fs_path(os.path.abspath(path)).rstrip("/") or path
    name = os.path.basename(path) or path
    if not is_dir and name.lower().endswith(_SITE_EXT) and len(name) > len(_SITE_EXT) and _browser_on():
        name = name[:-len(_SITE_EXT)]
    site = is_dir and _is_site(path)
    return {
        "path": path,
        "url": view_url_path(path) + (_site_door() if site else ""),
        "name": name,
        "title": name,
        "kind": "folder" if is_dir else "file",
        "pinned": False,
        "recent": False,
        "running": False,
        "icon": None,
        **({"site": True} if site else {}),
    }


def _is_site(path: str) -> bool:
    """A browser profile's site folder (D1816; off, a plain folder)."""
    from fused_render.shell import browser_profiles

    return browser_profiles.is_site_folder(path)


def _site_door() -> str:
    from fused_render.shell import browser_profiles

    return browser_profiles.SITE_DOOR


_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")


def path_row(query: str) -> dict | None:
    """A pasted path as its one row: when ``query`` spells a file or folder
    that exists — absolute (``/x``, ``C:\\x``, ``\\\\server\\x``), under
    ``~``, or a ``file://`` URL; wrapped in quotes or with a shell's
    ``\\ ``-escaped spaces — the row that opens it (``kind`` file/folder,
    as `file_results` gives). None for anything else, so the query is
    searched as usual. Never raises."""
    s = str(query or "").strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "'\"":
        s = s[1:-1].strip()
    if s.startswith("file://"):
        s = urllib.parse.unquote(urllib.parse.urlsplit(s).path)
        if _DRIVE_RE.match(s[1:]):  # file:///C:/x
            s = s[1:]
    if not (s.startswith(("/", "~")) or _DRIVE_RE.match(s) or s.startswith("\\\\")):
        return None
    candidates = [s]
    if sys.platform != "win32" and "\\" in s:
        candidates.append(re.sub(r"\\(.)", r"\1", s))
    for c in candidates:
        try:
            p = os.path.expanduser(c)
            if os.path.isabs(p) and os.path.exists(p):
                return _file_row(p, os.path.isdir(p))
        except (OSError, ValueError):
            continue
    return None


#: The type filter's file list (``type=file``): a screenful, with the count of
#: what else matched (`RANK_FETCH` hits are fetched to say it).
FILE_FILTER_RESULTS = 20
#: Home's `RANK_FETCH_LIMIT`: how many hits a counted file search fetches.
RANK_FETCH = 200


def file_results(query: str, limit: int = FILE_RESULTS, exclude=(), total: bool = False,
                 sizes: bool = False) -> dict:
    """Files and folders under ``~`` matching ``query``, from the file index
    — the ranked engine behind the shell's home search (`_rank_body`, so
    ``~``/``/`` bases, whitespace wildcards and the mount guard all behave
    exactly as they do there). Returns ``{"files": [rows], "reason": str}``:
    ``reason`` is the index's own coverage word (``""`` when it answered,
    else ``scanning``/``uncovered``/``mount``/``package``), so the page can
    say WHY there are no files rather than "no matches".

    Never raises and never blocks on anything but the index query: an
    empty query, a missing index, a closed engine, an import failure on a
    build without duckdb all read as zero rows. App search must not fail
    because file search did. ``exclude`` holds paths already shown as app
    rows, so an app folder is not listed twice. ``total`` fetches
    `RANK_FETCH` hits and adds ``total`` (how many came back) and ``more``
    (the index says it cut the matches off) to the reply, still keeping only ``limit`` rows;
    ``sizes`` puts each hit's ``size`` (bytes or None) on its row."""
    q = str(query or "").strip()
    if not q:
        return {"files": [], "reason": ""}
    try:
        from fused_render.index.config import load_config
        from fused_render.server.routers.index import _rank_body, _rank_reason

        cfg = load_config()
        root = os.path.expanduser(FILE_SEARCH_ROOT)
        # A few over the cap: the app-row overlap is dropped below.
        out = _rank_body(cfg, root, q,
                         limit=RANK_FETCH if total else limit + len(exclude) + 4)
        base = str(out.get("base") or root)
        if not out.get("hits"):
            # `_rank_body` only ever says `uncovered`/`package`; "a scan is
            # running" and "that is a mount" are `_rank_reason`'s words, the
            # same call the home search route makes — without it a home still
            # being scanned read as permanently unindexed.
            out["reason"] = _rank_reason(cfg, base, out)
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("launcher file search failed", exc_info=True)
        return {"files": [], "reason": ""}
    skip = {os.path.realpath(p) for p in exclude}
    rows: list[dict] = []
    for hit in out.get("hits") or []:
        rel = hit.get("rel") or ""
        path = os.path.join(base, rel) if rel else base
        if os.path.realpath(path) in skip:
            continue
        row = _file_row(path, bool(hit.get("is_dir")))
        if sizes:
            size = hit.get("size")
            row["size"] = size if isinstance(size, int) else None
        rows.append(row)
        if len(rows) >= limit:
            break
    reply = {"files": rows, "reason": str(out.get("reason") or "")}
    if total:
        n = len(out.get("hits") or [])
        reply["total"] = n
        reply["more"] = bool(out.get("truncated"))  # the index's own flag: exactly-RANK_FETCH matches are not "more"
    return reply


# ---- indexed S3 buckets ------------------------------------------------------------

#: Bucket objects shown under the file rows for a non-empty query — the Home
#: search's "Fused assets" group, smaller: a bonus answer, as it is there.
REMOTE_RESULTS = 4


def remote_page_for(url: str) -> str | None:
    """The shell URL PATH an `s3://` row opens at — the explorer on that
    address (`/explorer/view/s3%3A/<bucket>/<key>`, the frontend's
    `rootedFsPath` reads it back), or None for anything that is not an
    `s3://` address. The native side (app.py ``_open_from_launcher``)
    resolves an ``s3`` row's key through this, as a canvas row's goes
    through `canvas_page_for`."""
    if not isinstance(url, str) or not url.startswith("s3://"):
        return None
    segments = [urllib.parse.quote(seg, safe="!*'()")
                for seg in ["s3:", *url[5:].split("/")] if seg]
    return "/explorer/view/" + "/".join(segments)


def _remote_row(hit: dict) -> dict:
    """One `remote_index.rank` hit as a launcher row: ``kind: "s3"``, ``path``
    the `s3://` address (the key the open callback receives), ``url`` its
    explorer page. The bucket's own hit (key "") is named after the bucket."""
    url = hit["url"]
    key = str(hit.get("key") or "").rstrip("/")
    name = key.rsplit("/", 1)[-1] if key else url[5:].rstrip("/")
    return {
        "path": url,
        "url": remote_page_for(url),
        "name": name,
        "title": name,
        "kind": "s3",
        "is_dir": bool(hit.get("is_dir")),
        "pinned": False,
        "recent": False,
        "running": False,
        "icon": None,
    }


def remote_results(query: str, limit: int = REMOTE_RESULTS) -> list[dict]:
    """Objects and folders in the account's indexed S3 buckets matching
    ``query``, from its index (`remote_index.rank`, the Home search's
    "Fused assets" engine — `s3://…` spellings included). Gated on the
    canvases preference, as that group and every remote route are. Like
    `file_results`, never raises: an index still loading, a missing extra
    or a failed query all read as no rows."""
    q = str(query or "").strip()
    if not q or limit <= 0:
        return []
    try:
        from fused_render import remote_index
        from fused_render.shell.prefs import canvases_enabled

        if not canvases_enabled():
            return []
        remote_index.retry_if_needed()
        out = remote_index.rank(q, limit, True)
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("launcher remote search failed", exc_info=True)
        return []
    if not out.get("ready"):
        return []
    # A key with an empty segment (`a//b`, `/a`) has no explorer address: the URL
    # codec drops empty segments (path-url.ts rootedFsPath), so its row would
    # open a different key. Left out rather than shown and mis-opened.
    def addressable(key: str) -> bool:
        # A folder key ends in exactly one "/" of its own; strip only that.
        body = key[:-1] if key.endswith("/") else key
        return "//" not in body and not body.startswith("/") and not body.endswith("/")

    hits = [h for h in (out.get("hits") or []) if addressable(str(h.get("key") or ""))]
    return [_remote_row(h) for h in hits[:limit]]


# ---- type filters and the Cmd+K palette -------------------------------------------

#: The `type` values of GET /api/launcher: one group, searched on its own.
#: ``page`` (the Pages filter) is Cmd+K's alone: the native page ignores it.
FILTER_TYPES = ("file", "app", "canvas", "task", "bot", "s3", "page")

#: Rows per group in the palette's empty-state recents.
PALETTE_RECENTS = 4
# A type chip on with nothing typed lists that one type's recents, a longer page than a section.
PALETTE_FILTER_RECENTS = 9
# ...and when that type has no recents, its first few items instead (never mixed with recents).
PALETTE_FILTER_FALLBACK = 6

#: A row opened within this many seconds takes the recency lift in `mixed_rank`.
_RECENT_WINDOW_S = 48 * 3600.0


#: Pages in Cmd+K's one mixed list (the Pages filter lists them all).
PAGE_MIXED_RESULTS = 5

#: The shell's top-level pages Cmd+K can open: (url, name). Only top-level pages: no Preferences groups or AI Models tabs (D1666).
_TOP_PAGES = (
    ("/home", "Home"), ("/tasks", "Tasks"), ("/bots", "Bots"), ("/canvases", "Canvases"),
    ("/apps", "Apps"), ("/marketplace", "Community"), ("/marketplace/installed", "Installed apps"),
    ("/skills", "Skills"), ("/claude-config", "Claude Code config"), ("/templates", "Templates"),
    ("/preferences", "Preferences"), ("/ai-models", "AI Models"),
)
_PAGE_KEYWORDS = {"/preferences": ("settings", "preferences"), "/ai-models": ("ai", "models"), "/skills": ("settings",), "/claude-config": ("settings",),
                  "/templates": ("settings",), "/marketplace": ("marketplace", "store"),
                  "/marketplace/installed": ("community",)}


def _monitor_offered() -> bool:
    try:
        from fused_render.shell import prefs

        return bool(prefs.monitor_enabled())
    except Exception:  # noqa: BLE001 — a page that cannot be asked about is left out
        return False


def page_rows() -> list[dict]:
    """The shell's pages as launcher rows (``kind: "page"``) — Cmd+K only: the
    top-level pages only (one Preferences row, one AI Models row; no settings
    groups or tabs, D1666). Monitor only while its flag is on. ``subtitle`` is the grey line;
    ``keywords`` are extra words a search matches (`_score`)."""
    def row(url: str, name: str, subtitle: str, keywords: tuple[str, ...] = ()) -> dict:
        return {"kind": "page", "name": name, "title": name, "path": "", "url": url, "subtitle": subtitle,
                "keywords": list(keywords), "pinned": False, "recent": False, "running": False, "icon": None}

    top = [(u, n) for u, n in _TOP_PAGES if u != "/canvases" or _canvases_offered()]
    if _monitor_offered():
        top.append(("/monitor", "Monitor"))
    # The url's path is searchable too: "claude-config", "ai-models/engines", "claude-cli".
    def path_words(url: str) -> tuple[str, ...]:
        path, _, query = url.partition("?")
        words = [path.strip("/")] + path.strip("/").split("/") + [query.partition("=")[2]]
        return tuple(dict.fromkeys(w for w in words if w))

    def home_words() -> tuple[str, ...]:
        return (_flavor.display_name(), "shell")

    rows = [row(u, n, u, _PAGE_KEYWORDS.get(u, ()) + path_words(u) + (home_words() if u == "/home" else ()))
            for u, n in top]
    return rows


def page_results(query: str, limit: int, *, fuzzy: bool = True) -> list[dict]:
    """The page rows `query` matches, best first (`search`). With ``fuzzy`` off,
    only a prefix, word-start or substring match counts: the mixed list does
    not want a page for every query whose letters happen to appear in order in
    a page's name."""
    rows = page_rows()
    if not str(query or "").strip():
        return rows[:limit]
    q = str(query).strip().lower()
    if not fuzzy:
        rows = [r for r in rows if (_score(q, r) or 0) < 30 and _score(q, r) is not None]
    return search(query, rows, limit=limit)


def filtered_apps(query: str, kind: str, running=frozenset()) -> list[dict]:
    """The ``app`` or ``canvas`` type filter's rows. ``app``: `results`
    narrowed to app folders, app files and the home rows. ``canvas``: the
    canvas rows (and the "new canvas" row, which leads) — searched in a
    registry cut down to canvases first, so the nine-row cap is not spent on
    apps. Empty when canvases are off."""
    if kind == "app":
        # Searched in a registry cut down to non-canvases first (as `results`
        # otherwise would, minus the canvas rows that crowd the cap).
        pool = [r for r in registry(running) if r.get("kind") != "canvas"]
        if not str(query or "").strip():
            rows = list(search(query, pool)) + home_rows()
        else:
            rows = list(search(query, pool + home_rows()))
        return [r for r in rows
                if r.get("kind") in ("app", "appfile") or r.get("home")]
    if kind == "canvas":
        if not _canvases_offered():
            return []
        pool = [r for r in registry(running) if r.get("kind") == "canvas"]
        rows = search(query, pool)
        create = new_canvas_row(query)
        return ([create] + rows)[:MAX_RESULTS] if create is not None else rows
    return []


def _opened_epoch(iso) -> float | None:
    from datetime import datetime, timezone

    try:
        d = datetime.fromisoformat(str(iso))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.timestamp()


def _recent_file_rows(limit: int) -> list[dict]:
    """The file recents (`shell/recents`), newest first, each row's
    ``opened_at`` the entry's open time. App entry pages and files that are
    gone are skipped; the existence checks stop at the store's own
    ``CHECK_BUDGET_S``. Never raises."""
    try:
        from fused_render.shell import recents

        entries = recents._read()["entries"]  # noqa: SLF001
        deadline = time.monotonic() + recents.CHECK_BUDGET_S
        rows: list[dict] = []
        for e in entries:
            if len(rows) >= limit or time.monotonic() > deadline:
                break
            url = e.get("url")
            if not isinstance(url, str):
                continue
            path = recents._decoded_fs_path(url)  # noqa: SLF001
            if path is None or recents._is_app_entry(path):  # noqa: SLF001
                continue
            if not recents._local_exists(path):  # noqa: SLF001
                continue
            row = _file_row(path, os.path.isdir(path))
            row["size"] = None
            row["opened_at"] = _opened_epoch(e.get("openedAt"))
            rows.append(row)
        return rows
    except Exception:  # noqa: BLE001 — an unreadable store is no recents
        logger.debug("recent files failed", exc_info=True)
        return []


def stamp_file_recency(rows: list[dict]) -> None:
    """Stamp ``opened_at`` (epoch seconds) onto the file rows whose path is in
    the file recents, so `mixed_rank` lifts them. In place; never raises, an
    empty or unreadable store is a no-op."""
    try:
        from fused_render.shell import recents

        opened: dict[str, float] = {}
        for e in recents._read()["entries"]:  # noqa: SLF001
            url = e.get("url")
            if not isinstance(url, str):
                continue
            path = recents._decoded_fs_path(url)  # noqa: SLF001
            t = _opened_epoch(e.get("openedAt"))
            if path is not None and t is not None:
                opened.setdefault(_file_row(path, False)["path"], t)
        if not opened:
            return
        for r in rows:
            t = opened.get(r.get("path"))
            if t is not None and r.get("opened_at") is None:
                r["opened_at"] = t
    except Exception:  # noqa: BLE001
        logger.debug("stamp file recency failed", exc_info=True)


def _recent_canvas_rows(limit: int) -> list[dict]:
    """No canvas-open history exists: the clones on this machine, the most
    recently touched clone dir first (``opened_at`` is None — it is not an
    open time). Empty when canvases are off. Never raises."""
    if not _canvases_offered():
        return []
    try:
        from fused_render import canvases as canvases_mod

        def mtime(c: tuple[str, str, str]) -> float:
            try:
                return os.stat(c[2]).st_mtime
            except OSError:
                return 0.0

        clones = sorted(canvases_mod.cloned_canvases(), key=mtime, reverse=True)[:limit]
        rows = []
        for env, name, clone_dir in clones:
            row = _canvas_row(env, name, clone_dir, pinned=False)
            row["opened_at"] = None
            rows.append(row)
        return rows
    except Exception:  # noqa: BLE001
        logger.debug("recent canvases failed", exc_info=True)
        return []


def palette_recents(limit: int = PALETTE_RECENTS, tasks: list[dict] | None = None,
                    only: str | None = None) -> dict:
    """The Cmd+K palette's empty state: ``{"canvases", "files", "apps",
    "tasks"}``, each at most ``limit`` rows, newest first, every row with
    ``opened_at`` (epoch seconds or None). A section with no history is empty
    (the view hides it); nothing is added to fill one. ``tasks`` are the
    caller's launcher task rows, newest first. ``only`` (one of those keys)
    fills that list alone and leaves the others empty without reading them.
    Never raises."""
    def want(k: str) -> bool:
        return only is None or only == k

    apps: list[dict] = []
    if want("apps"):
        try:
            apps = recent_rows(limit, with_opened_at=True)[:limit]
        except Exception:  # noqa: BLE001 — recent_rows never raises; belt and braces
            apps = []
    return {"canvases": _recent_canvas_rows(limit) if want("canvases") else [],
            "files": _recent_file_rows(limit) if want("files") else [],
            "apps": apps, "tasks": list(tasks or [])[:limit] if want("tasks") else []}


def filter_all(key: str, limit: int = FILE_FILTER_RESULTS) -> list[dict]:
    """A type chip with nothing typed (D1667): the WHOLE type, so typing only
    narrows it. ``apps`` / ``canvases``: the recents first (their order), then
    every other row of the type in registry order; ``bots``: `_bot_registry`.
    At most ``limit``. Never raises."""
    try:
        if key == "bots":
            return _bot_registry()[:limit]
        if key == "apps":
            first = recent_rows(limit, with_opened_at=True)[:limit]
            rest = [r for r in registry() if r.get("kind") in ("app", "appfile")]
        elif key == "canvases":
            first = _recent_canvas_rows(limit)
            rest = [r for r in registry() if r.get("kind") == "canvas"]
        else:
            return []
        seen = {r.get("path") for r in first}
        out = list(first)
        for r in rest:
            if r.get("path") not in seen:
                seen.add(r.get("path"))
                out.append({**r, "opened_at": None})
        return out[:limit]
    except Exception:  # noqa: BLE001
        logger.debug("filter_all failed", exc_info=True)
        return []


def filter_fallback(key: str) -> list[dict]:
    """What a type chip lists with nothing typed and no recents of that type
    (``key`` as `palette_recents` names it): ``apps`` — the desk's apps, then
    the registry's app/appfile rows, de-duplicated by path; ``files`` — the
    existing Desktop, Documents and Downloads folders; ``bots`` — the first
    bots in `_bot_registry` order. At most ``PALETTE_FILTER_FALLBACK``; none
    for any other key. Never raises."""
    n = PALETTE_FILTER_FALLBACK
    try:
        if key == "apps":
            seen: set[str] = set()
            out: list[dict] = []
            reg = [r for r in registry() if r.get("kind") in ("app", "appfile")]
            for r in [r for r in desk_rows() if r.get("kind") != "canvas"] + reg:
                if r.get("kind") == "canvas" or r.get("path") in seen:
                    continue
                seen.add(r.get("path"))
                out.append({**r, "opened_at": None})
            return out[:n]
        if key == "files":
            home = os.path.expanduser("~")
            rows = []
            for d in ("Desktop", "Documents", "Downloads"):
                path = os.path.join(home, d)
                if os.path.isdir(path):
                    row = _file_row(path, True)
                    row["size"] = None
                    row["opened_at"] = None
                    rows.append(row)
            return rows[:n]
        if key == "bots":
            return _bot_registry()[:n]
    except Exception:  # noqa: BLE001 — a fallback that fails is no fallback
        logger.debug("filter fallback failed", exc_info=True)
    return []


def _name_score(q: str, name: str) -> int:
    """The row-name ladder for files and objects: 0 prefix, 10 word start, 20
    substring; 40 when the name does not hold the whole query (a path match,
    a glob, a multi-word query)."""
    s = name.lower()
    if not s or not q:
        return 40
    if s.startswith(q):
        return 0
    if any(w.startswith(q) for w in re.split(r"[\s\-_.]+", s) if w):
        return 10
    if q in s:
        return 20
    return 40


def mixed_rank(query: str, groups: dict, now: float | None = None) -> list[dict]:
    """ONE ranked list from the palette's groups (``apps`` — app, canvas, home
    and new-canvas rows —, ``bots``, ``tasks``, ``files``, ``remote``, ``pages`` (at most
    `PAGE_MIXED_RESULTS`), in that order, which is also the tiebreak between groups). Lower scores lead:
    `_score` for the first three groups (25 for a row it rejects but its own
    group matched, e.g. a task found by number), `_name_score` for files and
    objects; then -5 for apps, app files, canvases and pages, -3 for a recent or
    recently opened row (48h). A "new canvas" row always leads. At most
    `MAX_RESULTS`; the sort is stable, so a group keeps its own order."""
    q = str(query or "").strip().lower()
    now = time.time() if now is None else now
    scored = []
    for gi, key in enumerate(("apps", "bots", "tasks", "files", "remote", "pages")):
        for i, row in enumerate((groups.get(key) or [])[:PAGE_MIXED_RESULTS] if key == "pages"
                                else groups.get(key) or []):
            if key in ("files", "remote"):
                score = _name_score(q, row.get("name") or "")
            else:
                score = _score(q, row)
                if score is None:
                    score = 25
            if row.get("kind") in ("app", "appfile", "canvas", "page"):
                score -= 5
            opened = row.get("opened_at")
            if row.get("recent") or (isinstance(opened, (int, float))
                                     and 0 <= now - opened <= _RECENT_WINDOW_S):
                score -= 3
            lead = 0 if row.get("kind") == "new-canvas" else 1
            scored.append(((lead, score, gi, i), row))
    scored.sort(key=lambda t: t[0])
    return [r for _k, r in scored[:MAX_RESULTS]]


# ---- the panel beside the Claude rail ---------------------------------------------

BESIDE_GAP = 8.0  # the rail's own window A gap (shell/claude-rail rail-peek-lib PEEK_GAP)


def beside_frame(anchor_x: float, anchor_top: float, width: float, height: float,
                 visible: tuple[float, float, float, float]) -> tuple[float, float]:
    """Where the launcher panel stands when the Claude rail's Search door
    summons it (POST /api/launcher/show with an anchor): like the rail's
    window A card — its right edge a gap left of the rail (``anchor_x``, the
    rail's left edge on screen), its top level with the door (``anchor_top``,
    the door's top edge on screen) — kept inside the screen's visible frame
    (``(x, y, w, h)``, AppKit's y-up). Returns the panel's ``(x, y)`` origin
    for ``width`` × ``height``; the panel grows downward from that top as
    its rows come, so a height change never moves its top."""
    vx, vy, vw, vh = visible
    x = anchor_x - BESIDE_GAP - width
    x = max(vx, min(x, vx + vw - width))
    top = min(anchor_top, vy + vh)
    y = max(vy, top - height)
    return round(x), round(y)
