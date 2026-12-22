"""Site permissions a reader ALLOWED in a browser tab, remembered (D1750).

A web page's camera, microphone, location or clipboard request is
asked once per site (origin) and browser profile; a yes is kept here, so the
next visit — another tab, another window, the next launch — is not asked
again. A "Don't Allow" is NOT kept here: it lasts as long as the window
(`browser_views.BrowserViews`), because there is no site-settings screen to
take a remembered no back, and a page that can never ask again is a dead end.

File: `<base_home>/browser_profiles/permissions.json` (private, beside the
profile registry) = `{"v": 1, "profiles": {"<profile id or "">": {"<origin>":
{"<kind>": <unix s>}}}}`. "" is the store of a tab with no profile (an engine
without profiles). Unreadable JSON is an empty file; atomic writes."""
from __future__ import annotations

import os
import threading
import time

from fused_render.shell import storage

#: Sites kept per profile: the oldest grants go first past it.
MAX_ORIGINS = 500
#: A screen share is never remembered (D1768): every share asks.
_KINDS = ("camera", "microphone", "geolocation", "clipboard")
_lock = threading.Lock()


def path() -> str:
    return os.path.join(storage.base_home_dir(), "browser_profiles", "permissions.json")


def _profile_key(profile) -> str:
    return profile if isinstance(profile, str) else ""


def _read() -> dict:
    data = storage.read_json(path())
    profiles = data.get("profiles") if isinstance(data, dict) else None
    out: dict = {}
    for pk, sites in (profiles or {}).items():
        if not isinstance(pk, str) or not isinstance(sites, dict):
            continue
        clean = {}
        for origin, kinds in sites.items():
            if isinstance(origin, str) and isinstance(kinds, dict):
                clean[origin] = {k: v for k, v in kinds.items()
                                 if k in _KINDS and isinstance(v, (int, float))}
        out[pk] = clean
    return out


def allowed(profile, origin: str, kind: str) -> bool:
    """Did the reader allow ``kind`` for ``origin`` in ``profile``?"""
    if not origin:
        return False
    with _lock:
        sites = _read().get(_profile_key(profile), {})
    return kind in sites.get(origin, {})


def allow(profile, origin: str, kinds) -> None:
    """Remember the reader's yes to ``kinds`` for ``origin`` in ``profile``."""
    kinds = [k for k in kinds if k in _KINDS]
    if not origin or not kinds:
        return
    now = int(time.time())
    with _lock:
        profiles = _read()
        sites = profiles.setdefault(_profile_key(profile), {})
        entry = sites.setdefault(origin, {})
        for k in kinds:
            entry[k] = now
        if len(sites) > MAX_ORIGINS:
            newest = sorted(sites, key=lambda o: max(sites[o].values() or [0]), reverse=True)
            for o in newest[MAX_ORIGINS:]:
                del sites[o]
        storage.write_json(path(), {"v": 1, "profiles": profiles})


def forget_profile(profile) -> None:
    """Drop every answer of ``profile`` (the profile was deleted or its site
    data cleared)."""
    with _lock:
        profiles = _read()
        if profiles.pop(_profile_key(profile), None) is not None:
            storage.write_json(path(), {"v": 1, "profiles": profiles})
