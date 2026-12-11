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
is an installer, not an app (AF-14), and is not listed — and, by typing only,
every bot (`_bot_registry`, ``kind: "bot"``, opened on the Bots page as the
Dock opens one) and, with Canvases on, every canvas of the account, cloned
or not (``kind: "canvas"``, opened in its editor) — and for "new canvas
<name>" a "Create canvas <name>" row at the top (`new_canvas_row`,
``kind: "new-canvas"``), which makes it in the Canvases catalog and opens it. Under the app rows, a non-empty query also lists files
and folders from the file index (``file_results``): the home search box's
engine, a handful of rows, opened in the explorer — and, with Canvases on,
a few objects from the indexed S3 buckets (``remote_results``,
``kind: "s3"``: the Home search's "Fused assets" group), opened in the
explorer at their ``s3://`` address. The bottom rows
(`home_rows`: the shell home and the Bots page) sit under the list when the
query is empty and rank with everything else when it is not.

Settings live in ``prefs.json`` (shell/prefs.py), two keys::

    {"launcher_hotkey": "alt+space", "launcher_row_modifier": "alt"}

The hotkey opens the launcher (``hotkey.py`` spec syntax). The row
modifier is the modifier (or ``+``-joined modifiers) that,
with a digit 1–9, opens the Nth app of the empty-query list (nine global
shortcuts, resolved at press time — the Nth recently opened app, the desk
behind them); while the launcher is up, the Nth row shown. The SAME list
when the query is empty, by design (owner, 2026-10-03). ``<modifier>+0``
opens the shell home. One knob from the user's point of view. Missing or
corrupt → the defaults (``hotkey.DEFAULT_SPEC`` / ``DEFAULT_ROW_MODIFIER``).

``search`` is pure and ranks by match quality then by registry order: a
name that starts with the query, then a word inside the name that does,
then the query as a substring, then its letters in order (``"os"`` finds
``OpenSVG``). Page titles are searched too. Case-insensitive throughout.

``native_hooks`` is what the uvicorn thread may call into AppKit-land:
`app.py` fills it once the panel exists (``rebind``, ``hotkey_bound``,
``pinned_bound``, ``open_keys``); each hook hops to the main thread itself.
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

from fused_render import _flavor, _platform, hotkey
from fused_render._view_url_codec import (app_page_path, canonical_fs_path, embed_url_path,
                                          entry_view_url_path, view_url_path)

logger = logging.getLogger(__name__)

MAX_RESULTS = 9  # one <modifier>-digit each
DEFAULT_ROW_MODIFIER = "alt"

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


def canonical_modifiers(spec) -> str:
    """``"cmd+alt"`` → ``"alt+cmd"``; SpecError when empty or not all modifiers."""
    parts = [p.strip().lower() for p in str(spec or "").split("+") if p.strip()]
    if not parts:
        raise hotkey.SpecError("pick at least one modifier")
    names = set()
    for m in parts:
        m = hotkey.MODIFIER_ALIASES.get(m, m)
        if m not in hotkey.MODIFIERS:
            raise hotkey.SpecError(f"unknown modifier {m!r}")
        names.add(m)
    return "+".join(m for m in hotkey.MODIFIER_ORDER if m in names)


def get_row_modifier() -> str:
    raw = _read_prefs().get("launcher_row_modifier")
    try:
        return canonical_modifiers(raw) if isinstance(raw, str) else DEFAULT_ROW_MODIFIER
    except hotkey.SpecError:
        return DEFAULT_ROW_MODIFIER


def pinned_specs(modifier: str) -> list[str]:
    """The nine specs ``<modifier>+1`` … ``+9``; empty when off."""
    return [f"{modifier}+{n}" for n in range(1, 10)] if modifier else []


def home_spec(modifier: str) -> str | None:
    """``<modifier>+0`` opens the shell home."""
    return f"{modifier}+0" if modifier else None


def modifier_display(spec: str) -> str:
    """``"alt+cmd"`` → ``"⌥⌘"``."""
    names = set(str(spec or "").split("+"))
    return "".join(hotkey.MODIFIER_SYMBOLS[m] for m in hotkey.MODIFIER_ORDER if m in names)


def settings() -> dict:
    """What the pages read: both shortcuts with display forms, whether the
    panel exists in THIS process (the packaged macOS app installs the
    hooks; a `fused-render serve` on a Mac has no panel, so the Preferences
    section stays hidden there), whether the system accepted the
    bindings (None = nothing has tried)."""
    spec, row = get_hotkey(), get_row_modifier()
    bound = native_hooks.get("hotkey_bound")
    pinned = native_hooks.get("pinned_bound")
    return {
        "available": sys.platform == "darwin" and "rebind" in native_hooks,
        "hotkey": spec,
        "display": hotkey.display(spec),
        "row_modifier": row,
        "row_modifier_display": modifier_display(row),
        "bound": bound() if bound is not None else None,
        "pinned_bound": pinned() if pinned is not None else None,
    }


# ---- who holds the live shortcuts suspended (POST /api/launcher/suspend) -----------------

#: How long a named hold lasts without being re-asserted. An in-app search
#: (SPEC §57) holds the launcher's system-wide shortcuts while it is up (else
#: ⌥1…9 would open the Nth app natively instead of its Nth row) and re-asserts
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


def notify_settings_changed(hotkey_spec: str | None) -> None:
    """After a settings write: rebind the launcher shortcut (``hotkey_spec``
    given) or just refresh the row shortcuts and the page (None). A no-op
    where no panel exists."""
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
    """The bottom rows: the shell home (``kind: "home"``, ``<modifier>+0``)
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


def recent_rows(limit: int = MAX_RESULTS) -> list[dict]:
    """The recently opened apps, newest open first — Home's definition
    (`routers.apps.recent_apps`), so the panel and the Home strip never
    disagree about what was opened last. Folders carry the page's title the
    way desk rows do; ``pinned`` says whether the row is also on the desk.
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
            rows.append(_appfile_row(a, recent=True))
            continue
        entry = a.get("entry")
        title = app_listing.entry_title(entry) if entry else None
        pinned = os.path.realpath(a["path"]) in desk
        rows.append(_folder_row({**a, "title": title}, pinned=pinned, recent=True))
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
    order), then the rest most recently updated first. Neither ``recent``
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
        return []
    pinned = sorted((b for b in bots if b["pinned"]), key=lambda b: (b["name"].casefold(), b["id"]))
    rest = sorted((b for b in bots if not b["pinned"]), key=lambda b: -b["updated"])

    def row(b: dict) -> dict:
        return {"kind": "bot", "id": b["id"], "path": b["id"], "url": dock.bot_view_path(b["id"]),
                "name": b["name"], "title": b["name"], "icon": None, "face": b["face"],
                "status": b["status"], "running": b["running"],
                "pinned": False, "recent": False}

    return [row(b) for b in pinned + rest]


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
    # Bots last, search-only (`_bot_registry`): a bot id is not a path, so it
    # is not run through the realpath dedupe above.
    rows.extend(_bot_registry())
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
    Bot rows (`_bot_registry`) add ``id``, ``face``, ``status``; their
    ``running`` is the bot's own status, not a window, so ``running``
    (window paths) is not applied to them.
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
    return [r if r.get("kind") == "bot"
            else {**r, "running": os.path.realpath(r["path"]) in running_abs} for r in rows]


def invalidate() -> None:
    """Drop the registry cache (tests; a desk mutation could call it too)."""
    global _cache
    with _cache_lock:
        _cache = None


def nth_pinned(n: int) -> dict | None:
    """The ROW the global ``<modifier>+n`` opens (1-based): the ``n``-th row
    of the empty-query list — exactly what the panel shows before any typing,
    so the digit means the same app (or bot) whether or not the panel is up.
    A row rather than a path because the caller dispatches on ``kind`` (an
    app path vs a bot id). Through `registry`, so the per-keystroke cache
    serves a press too. None past the end."""
    rows = search("", registry())
    return rows[n - 1] if 1 <= n <= len(rows) else None


# ---- search ----------------------------------------------------------------------------

def _subsequence(q: str, s: str) -> bool:
    it = iter(s)
    return all(ch in it for ch in q)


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
    scored.sort(key=lambda t: (t[0], t[1]))
    return [r for _s, _i, r in scored[:limit]]


def results(query: str, running=frozenset()) -> list[dict]:
    """``search`` over the live registry plus the bottom rows (`home_rows`).
    An empty query: the list, then the bottom rows after it, never counted
    against the limit — the shell itself on ``<modifier>+0``, the Bots page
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


def _file_row(path: str, is_dir: bool) -> dict:
    path = canonical_fs_path(os.path.abspath(path)).rstrip("/") or path
    return {
        "path": path,
        "url": view_url_path(path),
        "name": os.path.basename(path) or path,
        "title": os.path.basename(path) or path,
        "kind": "folder" if is_dir else "file",
        "pinned": False,
        "recent": False,
        "running": False,
        "icon": None,
    }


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
    if not _platform.IS_WINDOWS and "\\" in s:
        candidates.append(re.sub(r"\\(.)", r"\1", s))
    for c in candidates:
        try:
            p = os.path.expanduser(c)
            if os.path.isabs(p) and os.path.exists(p):
                return _file_row(p, os.path.isdir(p))
        except (OSError, ValueError):
            continue
    return None


def file_results(query: str, limit: int = FILE_RESULTS, exclude=()) -> dict:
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
    rows, so an app folder is not listed twice."""
    q = str(query or "").strip()
    if not q:
        return {"files": [], "reason": ""}
    try:
        from fused_render.index.config import load_config
        from fused_render.server.routers.index import _rank_body, _rank_reason

        cfg = load_config()
        root = os.path.expanduser(FILE_SEARCH_ROOT)
        # A few over the cap: the app-row overlap is dropped below.
        out = _rank_body(cfg, root, q, limit=limit + len(exclude) + 4)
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
        rows.append(_file_row(path, bool(hit.get("is_dir"))))
        if len(rows) >= limit:
            break
    return {"files": rows, "reason": str(out.get("reason") or "")}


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
