"""Site permissions a reader answered in a browser tab, remembered (D1750,
D1788).

A web page's camera, microphone, location or clipboard request is asked
once per site (origin) and browser profile; the answer is kept here, so the
next visit — another tab, another window, the next launch — is not asked
again: Allow as "allow", Don't Allow as "block" (D1788: the bar's site
permissions control can take either back, so a remembered no is no longer
a dead end). No entry = "ask".

File: `<base_home>/browser_profiles/permissions.json` (private, beside the
profile registry) = `{"v": 2, "profiles": {"<profile id or "">": {"<origin>":
{"<kind>": <unix s> | {"s": "allow" | "block", "t": <unix s>}}}}}`. A bare
number is a v1 "allow". "" is the store of a tab with no profile (an engine
without profiles). Unreadable JSON is an empty file; atomic writes."""
from __future__ import annotations

import os
import threading
import time

from fused_render.shell import storage

#: Sites kept per profile: the oldest answers go first past it.
MAX_ORIGINS = 500
#: A screen share is never remembered (D1785): every share asks.
_KINDS = ("camera", "microphone", "geolocation", "clipboard")
#: What a kept answer can be; "ask" is the absence of one.
STATES = ("allow", "block")
_lock = threading.Lock()


def path() -> str:
    return os.path.join(storage.base_home_dir(), "browser_profiles", "permissions.json")


def _profile_key(profile) -> str:
    return profile if isinstance(profile, str) else ""


def _entry(value) -> tuple[str, float] | None:
    """A kept answer as (state, time), or None for anything else."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return ("allow", float(value))           # v1: a yes
    if isinstance(value, dict) and value.get("s") in STATES:
        t = value.get("t")
        return (value["s"], float(t) if isinstance(t, (int, float)) and not isinstance(t, bool) else 0.0)
    return None


def _read() -> dict:
    """{profile key: {origin: {kind: (state, time)}}}."""
    data = storage.read_json(path())
    profiles = data.get("profiles") if isinstance(data, dict) else None
    out: dict = {}
    for pk, sites in (profiles or {}).items():
        if not isinstance(pk, str) or not isinstance(sites, dict):
            continue
        clean = {}
        for origin, kinds in sites.items():
            if not isinstance(origin, str) or not isinstance(kinds, dict):
                continue
            got = {k: e for k, e in ((k, _entry(v)) for k, v in kinds.items()) if k in _KINDS and e is not None}
            if got:
                clean[origin] = got
        out[pk] = clean
    return out


def _write(profiles: dict) -> None:
    raw = {pk: {o: {k: {"s": s, "t": int(t)} for k, (s, t) in kinds.items()}
                for o, kinds in sites.items() if kinds}
           for pk, sites in profiles.items()}
    storage.write_json(path(), {"v": 2, "profiles": raw})


def state(profile, origin: str, kind: str) -> str:
    """"allow", "block" or "ask" for ``kind`` on ``origin`` in ``profile``."""
    if not origin:
        return "ask"
    with _lock:
        got = _read().get(_profile_key(profile), {}).get(origin, {}).get(kind)
    return got[0] if got else "ask"


def site(profile, origin: str) -> dict[str, str]:
    """Every kept kind of ``origin`` in ``profile``: {kind: "allow" | "block"}."""
    if not origin:
        return {}
    with _lock:
        kinds = _read().get(_profile_key(profile), {}).get(origin, {})
    return {k: s for k, (s, _t) in kinds.items()}


def allowed(profile, origin: str, kind: str) -> bool:
    """Did the reader allow ``kind`` for ``origin`` in ``profile``?"""
    return state(profile, origin, kind) == "allow"


def blocked(profile, origin: str, kind: str) -> bool:
    return state(profile, origin, kind) == "block"


def set_state(profile, origin: str, kinds, value: str) -> None:
    """Keep ``value`` ("allow", "block", or "ask" = forget) for ``kinds`` of
    ``origin`` in ``profile``."""
    kinds = [k for k in kinds if k in _KINDS]
    if not origin or not kinds or value not in STATES + ("ask",):
        return
    now = time.time()
    with _lock:
        profiles = _read()
        sites = profiles.setdefault(_profile_key(profile), {})
        entry = sites.setdefault(origin, {})
        for k in kinds:
            if value == "ask":
                entry.pop(k, None)
            else:
                entry[k] = (value, now)
        if not entry:
            sites.pop(origin, None)
        if len(sites) > MAX_ORIGINS:
            newest = sorted(sites, key=lambda o: max((t for _s, t in sites[o].values()), default=0), reverse=True)
            for o in newest[MAX_ORIGINS:]:
                del sites[o]
        _write(profiles)


def allow(profile, origin: str, kinds) -> None:
    """Remember the reader's yes to ``kinds`` for ``origin`` in ``profile``."""
    set_state(profile, origin, kinds, "allow")


def block(profile, origin: str, kinds) -> None:
    """Remember the reader's no (D1788)."""
    set_state(profile, origin, kinds, "block")


def reset_site(profile, origin: str) -> None:
    """Forget every answer for ``origin`` in ``profile``: it asks again."""
    if not origin:
        return
    with _lock:
        profiles = _read()
        sites = profiles.get(_profile_key(profile), {})
        if sites.pop(origin, None) is not None:
            _write(profiles)


def forget_profile(profile) -> None:
    """Drop every answer of ``profile`` (the profile was deleted or its site
    data cleared)."""
    with _lock:
        profiles = _read()
        if profiles.pop(_profile_key(profile), None) is not None:
            _write(profiles)
