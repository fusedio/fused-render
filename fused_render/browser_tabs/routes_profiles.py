"""`/api/browser-tabs/profiles*`: the browser-tab profiles' HTTP API.

Behind the `browser_tabs_enabled` preference (D1688): while it is off every route here
answers 404, as if the feature did not exist. Reads are plain GETs; every
POST/PATCH/PUT/DELETE needs `X-Fused: 1` (D36: a custom header forces a CORS
preflight, so a foreign page, a browser tab's own content included, cannot fire
them blind). Errors are `{"error": "<sentence>"}`: an unknown or malformed
profile id -> 404, open tabs -> 409, anything else the registry refuses -> 400.

`engine` says whether tabs can be opened at all here (the desktop app on Apple
Silicon hosts the engine; a CLI server has none), from the tab host.
"""
from __future__ import annotations

import functools
import logging

from fastapi import APIRouter, Body, Header

from fused_render.browser_tabs import profiles
from fused_render.server.common import _error, _require_fused

log = logging.getLogger(__name__)

router = APIRouter()

NO_ENGINE = "browser tabs need the desktop app on Apple Silicon"


def _enabled() -> bool:
    from fused_render.shell import prefs
    return prefs.browser_tabs_enabled()


def _host_usable() -> tuple[bool, str]:
    from fused_render.browser_tabs import host  # lazy: the host module is the engine seam, built separately
    return host.get_host().usable()


def engine_state() -> dict:
    """{usable, reason} from the tab host; no host module (or a broken one) reads as unusable."""
    try:
        usable, reason = _host_usable()
        return {"usable": bool(usable), "reason": "" if usable else str(reason or NO_ENGINE)}
    except Exception:  # noqa: BLE001 — ImportError while the host is absent, or a host that throws
        log.debug("browser tabs: no usable tab host", exc_info=True)
        return {"usable": False, "reason": NO_ENGINE}


def _row(p: dict) -> dict:
    return {**p, "sites": profiles.sites(p["id"])}


def _handled(fn):
    """Flag gate, header guard (a route taking `x_fused` mutates), and the registry's errors as JSON."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        if not _enabled():
            return _error("not found", 404)
        if "x_fused" in kwargs:
            guard = _require_fused(kwargs["x_fused"])
            if guard is not None:
                return guard
        try:
            return fn(*args, **kwargs)
        except profiles.UnknownProfile as e:
            return _error(str(e) or "no such profile", 404)
        except profiles.ProfileBusy as e:
            return _error(str(e), 409)
        except profiles.ProfileError as e:
            return _error(str(e), 400)
    return wrapper


def _body(body) -> dict:
    if not isinstance(body, dict):
        raise profiles.ProfileError("send a JSON object")
    return body


@router.get("/api/browser-tabs/profiles")
@_handled
def profiles_list():
    return {"profiles": [_row(p) for p in profiles.list_profiles()], "engine": engine_state()}


@router.post("/api/browser-tabs/profiles")
@_handled
def profiles_create(body=Body(default=None), x_fused: str | None = Header(default=None)):
    b = _body(body)
    encrypt = b.get("encrypt", False)
    if not isinstance(encrypt, bool):
        raise profiles.ProfileError("encrypt must be true or false")
    if not isinstance(b.get("name"), str):
        raise profiles.ProfileError("give the profile a name")
    return _row(profiles.create(b["name"], encrypt=encrypt))


@router.patch("/api/browser-tabs/profiles/{pid}")
@_handled
def profiles_patch(pid: str, body=Body(default=None), x_fused: str | None = Header(default=None)):
    b = _body(body)
    if profiles.get(pid) is None:
        raise profiles.UnknownProfile("no such profile")
    if "name" in b and not isinstance(b["name"], str):
        raise profiles.ProfileError("name must be text")
    if "encrypt" in b and not isinstance(b["encrypt"], bool):
        raise profiles.ProfileError("encrypt must be true or false")
    if "name" in b:
        profiles.rename(pid, b["name"])
    if "encrypt" in b:
        profiles.set_encrypt(pid, b["encrypt"])
    return _row(profiles.get(pid))


@router.delete("/api/browser-tabs/profiles/{pid}")
@_handled
def profiles_delete(pid: str, x_fused: str | None = Header(default=None)):
    profiles.delete(pid)
    return {"ok": True}


@router.put("/api/browser-tabs/profiles/{pid}/grants")
@_handled
def profiles_grants(pid: str, body=Body(default=None), x_fused: str | None = Header(default=None)):
    return _row(profiles.set_grants(pid, _body(body).get("grants")))
