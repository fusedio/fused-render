"""Browser profiles and site folders over HTTP (D1741 / D1742, SPEC BT-15 / BT-16).

The HTTP skin over `shell/browser_profiles` (which folder is which profile,
the engine stores) and `shell/browser_sites` (site folders, the chats on web
tabs). Writes need the usual `X-Fused: 1` header and answer 409 while the
Browser tabs switch is off — nothing about profiles is made then. The page
never sends a store path and never computes a site key: it sends ids and
URLs, and this side turns them into paths after checking them.
"""
from __future__ import annotations

import logging
import os
import re
import sys

from fastapi import APIRouter, Body, Header
from fastapi.responses import JSONResponse

from fused_render import tasks_watch
from fused_render.server.common import _error, _require_fused
from fused_render.shell import browser_profiles as profiles
from fused_render.shell import browser_sites as sites

logger = logging.getLogger(__name__)

router = APIRouter()

_SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$")
_OFF = "The browser is off (Settings → Experimental flags → Browser)."
_RESTART = "Restart the app to use profiles."


def _off_guard() -> JSONResponse | None:
    """409 while the switch is off, or while this run's engine started
    without profiles (the switch turned on mid-run: nothing is made before
    the next start, D1741)."""
    if not profiles.enabled():
        return _error(_OFF, 409)
    if profiles.waiting_for_restart():
        return _error(_RESTART, 409)
    return None


def _engine_supports_profiles() -> bool:
    """The engine answers the per-profile view call (`chromium.mac
    .profiles_supported`); an old engine, another platform, or a server with
    no engine at all → False, and every tab keeps the one global store."""
    if sys.platform != "darwin":
        return False
    try:
        from fused_render.chromium import mac

        probe = getattr(mac, "profiles_supported", None)
        return bool(probe and probe())
    except Exception:  # noqa: BLE001
        return False


def _public(row: dict, with_sites: bool = True) -> dict:
    out = {k: row[k] for k in ("id", "name", "colour", "letter", "path", "missing")}
    if with_sites and not row["missing"]:
        out["sites"] = profiles.signed_in(row["id"])
        out["site_count"] = sites.site_count(row["path"])
    else:
        out["sites"] = []
        out["site_count"] = 0
    return out


def _profile_arg(value) -> tuple[dict | None, JSONResponse | None]:
    """A request's `profile`: absent or unknown = the default profile
    (contract §2); not shaped like an id = 400."""
    if value not in (None, "") and not profiles.valid_id(value):
        return None, _error("'profile' is not a profile id.")
    row = profiles.resolve(value or None)
    if row is None:
        row = profiles.ensure_default()
    if row is None:
        return None, _error("There is no browser profile.", 404)
    return row, None


def _session_arg(value) -> str | None:
    return value if isinstance(value, str) and _SESSION_RE.match(value) else None


@router.get("/api/browser/profiles")
def api_browser_profiles():
    """`supported`: the page may use profiles in this run — the switch is
    on, this run's engine keeps them apart and started with them on.
    `restart`: the switch is on but profiles wait for the next start.
    `default`: the first, which owns what names no profile; `preferred`: the
    one the user made the default, for new tabs (D1830)."""
    on = profiles.enabled()
    restart = on and profiles.waiting_for_restart()
    if on and not restart:
        profiles.ensure_default()
    rows = profiles.list_profiles(include_missing=True) if not restart else []
    default = next((r["id"] for r in rows if not r["missing"]), None)
    return {"supported": on and not restart and _engine_supports_profiles(),
            "restart": restart,
            "default": default,
            "preferred": profiles.preferred() if default else None,
            "profiles": [_public(r) for r in rows]}


@router.post("/api/browser/profiles/{profile_id}/default")
def api_browser_profile_default(profile_id: str, x_fused: str | None = Header(default=None)):
    """Manage profiles' "Make default" (D1830): new tabs naming no profile
    open in this one."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    if profiles.get(profile_id) is None:
        return _error("No such profile.", 404)
    profiles.set_preferred(profile_id)
    return {"preferred": profile_id}


@router.post("/api/browser/profiles")
def api_browser_profile_create(body: dict = Body(...),
                               x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    profiles.ensure_default()
    row, error = profiles.create(body.get("name"), body.get("colour"))
    if error:
        return _error(error)
    return _public(row)


@router.patch("/api/browser/profiles/{profile_id}")
def api_browser_profile_edit(profile_id: str, body: dict = Body(...),
                             x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    if not profiles.valid_id(profile_id) or profiles.get(profile_id) is None:
        return _error("No such profile.", 404)
    row = profiles.get(profile_id)
    if "colour" in body:
        row, error = profiles.set_colour(profile_id, body.get("colour"))
        if error or row is None:
            return _error(error or "No such profile.", 400 if error else 404)
    if "name" in body:
        row, error = profiles.rename(profile_id, body.get("name"))
        if error or row is None:
            return _error(error or "No such profile.", 400 if error else 404)
        tasks_watch.notify_all()
    return _public(row)


@router.delete("/api/browser/profiles/{profile_id}")
def api_browser_profile_delete(profile_id: str, x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    if not profiles.valid_id(profile_id):
        return _error("No such profile.", 404)
    result, error, status = profiles.delete(profile_id)
    if error:
        return _error(error, status)
    tasks_watch.notify_all()
    return result


@router.post("/api/browser/profiles/{profile_id}/reset-store")
def api_browser_profile_reset_store(profile_id: str, x_fused: str | None = Header(default=None)):
    """Clear browsing data's "Sign out everywhere and clear site data"
    (D1743, SPEC BT-17): the page has closed the profile's tabs; its engine
    store goes, the profile stays. `store`: "removed", or "pending" (the
    next start removes it)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    if not profiles.valid_id(profile_id):
        return _error("No such profile.", 404)
    result, error, status = profiles.reset_store(profile_id)
    if error:
        return _error(error, status)
    return result


@router.get("/api/browser/site")
def api_browser_site(profile: str = "", url: str = ""):
    """`path`: the site's folder (`exists`: is it there yet); `home`: where a
    chat started on `url` works, and so the tab's place (`sites.chat_home`)."""
    row, err = _profile_arg(profile)
    if err is not None:
        return err
    key = sites.site_key(url)
    if key is None:
        return {"key": None, "path": None, "exists": False, "home": row["path"]}
    path = sites.site_path(row["path"], key)
    return {"key": key, "path": path, "exists": sites.is_site(path),
            "home": sites.chat_home(row["path"], url)}


@router.get("/api/browser/site-file")
def api_browser_site_file(path: str = ""):
    """The record of a site folder, or of an old site file (D1816). A folder's
    also says what goes with it: `chat_count`, `files`."""
    if not path or not os.path.isabs(path) or not (
            profiles.is_site_folder(path)
            or (path.lower().endswith(sites.EXT) and os.path.isfile(path))):
        return _error("Not a web site.", 404)
    data = sites.read_file(path)
    at = profiles.profile_at(path)
    owner = None
    if at is not None:
        folder, marker = at
        owner = {"id": marker["id"], "name": os.path.basename(folder),
                 "colour": marker["colour"]}
    held = ({} if path.endswith(sites.EXT)
            else {"chat_count": sites.chat_count(path), "files": sites.has_files(path)})
    return {**data, "profile": owner, **held}


@router.post("/api/browser/visit")
def api_browser_visit(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    if not isinstance(body.get("url"), str):
        return _error("'url' must be a string.")
    row, err = _profile_arg(body.get("profile"))
    if err is not None:
        return err
    chat = body.get("chat")
    if chat not in (None, "") and _session_arg(chat) is None:
        return _error("'chat' is not a session id.")
    result = sites.record_visit(row, body["url"], body.get("title"),
                                typed=bool(body.get("typed")),
                                bump=body.get("bump") is not False, chat=chat or None)
    if result is None:
        return {"site": None}
    if "chat" in result:
        tasks_watch.notify({chat})
    return result


@router.post("/api/browser/chat/attach")
def api_browser_chat_attach(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    off = _off_guard()
    if off is not None:
        return off
    session = _session_arg(body.get("session"))
    if session is None:
        return _error("'session' is not a session id.")
    row, err = _profile_arg(body.get("profile"))
    if err is not None:
        return err
    folder = body.get("folder")
    result = sites.attach(session, row, body.get("url"),
                          folder=folder if isinstance(folder, str) else None)
    if result is None:
        return _error("The profile folder is not there.", 409)
    tasks_watch.notify({session})
    return result


@router.get("/api/browser/chat")
def api_browser_chat(session: str = ""):
    sid = _session_arg(session)
    rec = sites.web_record(sid) if sid else None
    if rec is None:
        return _error("No web record for that chat.", 404)
    return rec
