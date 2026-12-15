"""Browser-tab profiles: named cookie jars a browser tab runs in, who may drive
them, and their encryption at rest.

A profile is NEW and separate from the bots' browsers (`bots/browsers.py`):
bots keep their own folders and behaviour (D1691). Under CEF a profile is one request
context, and CEF initialises once per process with one `root_cache_path`, so a
context's folder MUST be a direct child of that root:

* engine folder (cookies, storage; what CEF writes):
  `<chromium.profile_dir()>/tab-<id>/`
* metadata and the sealed archive, OUTSIDE the engine root so CEF never sees
  them: `<base home>/browser_tabs/profiles/<id>/profile.json`, `profile.enc`
* downloads from the profile's tabs: `<base home>/browser_tabs/downloads/<id>/`

Ids are `bp_<12 hex>`, checked with a strict regex at every entry point because
they become path parts (a `../` can never reach the filesystem).

Grants: which agents may drive this profile's tabs. Default deny; an entry is
`{"kind": "expert" | "task", "id": <slug | session id | "*">}`, `*` matching
every agent of that kind. Agents get a logged-in profile only when the user
said so.

Seal state machine (encrypt on, D1692): the engine calls `acquire` before it creates a
tab's view (unseals a sealed profile, counts the tab) and `release` after the
view closed. At zero open tabs, `release` waits, bounded, until no file under
the engine folder is held open (measured on CEF: released within 0.3 s of the
last browser closing), then seals. A folder still held when the wait runs out
is NEVER sealed: it stays plaintext, is marked `seal_pending`, and a later
`acquire` / `release` / `seal_pending()` retries. Sealing reuses the bots'
scheme (`bots/browser.py` `profile_key`, `SEAL_SKIP`, the openssl command):
one Keychain key per machine, `tar | openssl enc -aes-256-cbc`.

Sealing never loses the plaintext before the archive is proven (D1702): the archive
is written to a temporary file, decrypted and listed, put in place, and only
then is the plaintext folder renamed aside (`trash-tab-<id>-<hex>`, a name
nothing reads as a profile) and deleted; a leftover trash folder is removed on
the profile's next use or the start-up sweep. A deleted profile's engine
folder that came back (the engine still writing as it was deleted) is removed
by the same sweep (`sweep_orphans`).

At quit (D1702), after the engine shut down, `seal_at_quit` seals every encrypted
profile whose folder exists, bounded in time, whatever the in-memory counts
say (the host's shutdown closes views without telling the registry).

The counts live in this process's memory: only this process hosts the engine,
and a restart has no open tab. A second server on the same home is not
supported for tabs (its counts and `tabs.json` writes would not see this one's).
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from fused_render import chromium
from fused_render.bots import browser as bbrowser
from fused_render.bots.browser import write_json_atomic
from fused_render.shell.storage import base_home_dir

log = logging.getLogger(__name__)

PROFILE_ID_RE = re.compile(r"bp_[0-9a-f]{12}")
AGENT_KINDS = ("expert", "task")
# An expert slug or a task session id. `*` (every agent of the kind) is allowed in a grant, never as an agent.
AGENT_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
NAME_MAX = 60
GRANTS_MAX = 200
CACHE_PREFIX = "tab-"

# How long `folder_released` trusts a quiet folder when no fd probe is available, and lsof's own bound.
QUIET_S = 3.0
LSOF_TIMEOUT_S = 5.0
POLL_S = 0.2
# Sealing: how long tar | openssl may run, how long `delete` waits for the engine to let go of a folder, and
# how long the quit-time seal may hold up the exit.
SEAL_TIMEOUT_S = 600.0
DELETE_WAIT_S = 5.0
SEAL_AT_QUIT_S = 15.0
CACHE_NAME_RE = re.compile(r"tab-(bp_[0-9a-f]{12})")
TRASH_NAME_RE = re.compile(r"trash-tab-(bp_[0-9a-f]{12})-[0-9a-f]{8}")

# Injectable for tests (no real sleeps): the release wait reads these through the module.
_clock = time.monotonic
_sleep = time.sleep


class ProfileError(ValueError):
    """A request about a profile that cannot be honoured (bad name, bad grant, ...)."""


class ProfileBusy(ProfileError):
    """The profile has open tabs."""


class UnknownProfile(ProfileError):
    """No profile with that id (including ids that are not ids at all)."""


# ------------------------------------------------------------------ paths ---
def _check_id(pid) -> str:
    if not isinstance(pid, str) or not PROFILE_ID_RE.fullmatch(pid):
        raise UnknownProfile("no such profile")
    return pid


def root() -> str:
    return os.path.join(base_home_dir(), "browser_tabs")


def profiles_root() -> str:
    return os.path.join(root(), "profiles")


def profile_dir(pid: str) -> str:
    return os.path.join(profiles_root(), _check_id(pid))


def meta_path(pid: str) -> str:
    return os.path.join(profile_dir(pid), "profile.json")


def sealed_path(pid: str) -> str:
    return os.path.join(profile_dir(pid), "profile.enc")


def cache_path(pid: str) -> str:
    """The profile's CEF cache folder: a direct child of the engine root (CEF refuses any other)."""
    return os.path.join(chromium.profile_dir(), CACHE_PREFIX + _check_id(pid))


def downloads_dir(pid: str) -> str:
    """Where the profile's tabs save downloads (made by `acquire`, never the workspace)."""
    return os.path.join(root(), "downloads", _check_id(pid))


def _mkdir_private(path: str) -> None:
    os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        os.chmod(path, 0o700)  # makedirs' mode is masked by the umask, and an existing folder keeps its own
    except OSError:
        pass


# ---------------------------------------------------------------- state -----
_meta_lock = threading.RLock()   # every read-modify-write of a profile.json
_state_lock = threading.Lock()   # the dicts below
_plocks: dict[str, threading.RLock] = {}  # pid -> serialises acquire / seal / unseal / delete of one profile
_open: dict[str, int] = {}       # pid -> open tabs
_gen: dict[str, int] = {}        # pid -> acquires so far: a release wait outlived by a reopen stands down
_pending: set[str] = set()       # pids left plaintext with encrypt on (folder was still busy, or sealing failed)
_sites_cache: dict[str, tuple[float, list[str]]] = {}
_workers: list[threading.Thread] = []   # pending-seal retries started by acquire


def _plock(pid: str) -> threading.RLock:
    with _state_lock:
        lk = _plocks.get(pid)
        if lk is None:
            lk = _plocks[pid] = threading.RLock()
        return lk


def reset_for_tests() -> None:
    wait_background(10.0)
    with _state_lock:
        _workers.clear()
        _plocks.clear()
        _open.clear()
        _gen.clear()
        _pending.clear()
    _sites_cache.clear()


# ------------------------------------------------------------- metadata -----
def _read(pid: str) -> dict | None:
    try:
        with open(meta_path(pid), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(m, dict) or m.get("id") != pid:
        return None
    return m


def _write(pid: str, meta: dict) -> None:
    _mkdir_private(profile_dir(pid))
    write_json_atomic(meta_path(pid), meta)


def _require(pid: str) -> dict:
    m = _read(_check_id(pid))
    if m is None:
        raise UnknownProfile("no such profile")
    return m


def _clean_name(name) -> str:
    name = " ".join(str(name or "").split())[:NAME_MAX].strip()
    if not name:
        raise ProfileError("give the profile a name")
    return name


def _sealed(pid: str) -> bool:
    return os.path.exists(sealed_path(pid)) and not os.path.isdir(cache_path(pid))


def _stored_grants(meta: dict) -> list[dict]:
    """The valid grants in a stored profile.json: a hand-edited bad entry is dropped (fails closed)."""
    out = []
    raw = meta.get("grants")
    for g in raw if isinstance(raw, list) else []:
        try:
            out.extend(_clean_grants([g]))
        except ProfileError:
            continue
    return out


def _public(pid: str, meta: dict) -> dict:
    n = open_count(pid)
    with _state_lock:
        pending = pid in _pending
    return {"id": pid, "name": meta.get("name") or "", "encrypt": meta.get("encrypt") is True,
            "created": meta.get("created") or 0, "grants": _stored_grants(meta),
            "sealed": _sealed(pid), "open": n > 0, "open_count": n, "seal_pending": pending}


# --------------------------------------------------------------- registry ---
def list_profiles() -> list[dict]:
    try:
        names = os.listdir(profiles_root())
    except OSError:
        return []
    out = []
    for n in names:
        if not PROFILE_ID_RE.fullmatch(n):
            continue
        m = _read(n)
        if m is not None:
            out.append(_public(n, m))
    out.sort(key=lambda p: (p["created"], p["id"]))
    return out


def get(pid) -> dict | None:
    try:
        _check_id(pid)
    except ProfileError:
        return None
    m = _read(pid)
    return _public(pid, m) if m is not None else None


def create(name: str, encrypt: bool = False) -> dict:
    name = _clean_name(name)
    if not isinstance(encrypt, bool):
        raise ProfileError("encrypt must be true or false")
    with _meta_lock:
        while True:
            pid = "bp_" + secrets.token_hex(6)
            if not os.path.exists(profile_dir(pid)):
                break
        meta = {"id": pid, "name": name, "encrypt": encrypt, "created": time.time(), "grants": []}
        _write(pid, meta)
    return _public(pid, meta)


def rename(pid, name) -> dict:
    name = _clean_name(name)
    with _meta_lock:
        m = _require(pid)
        m["name"] = name
        _write(pid, m)
    return _public(pid, m)


def set_encrypt(pid, on: bool) -> dict:
    """Turn encryption at rest on or off. On, a closed profile is sealed right away (a folder some
    process still holds is left plaintext and marked pending, like a timed-out release); off, a
    sealed profile is unsealed. A seal or unseal that fails leaves the flag as it was."""
    if not isinstance(on, bool):
        raise ProfileError("encrypt must be true or false")
    with _plock(_check_id(pid)):
        with _meta_lock:
            m = _require(pid)
            was = m.get("encrypt") is True
            m["encrypt"] = on
            _write(pid, m)
        try:
            if on and open_count(pid) == 0 and os.path.isdir(cache_path(pid)):
                if folder_released(cache_path(pid)):
                    _seal(pid)
                    with _state_lock:
                        _pending.discard(pid)
                else:
                    with _state_lock:
                        _pending.add(pid)
                    log.warning("browser profile %s: folder still in use; sealing when it is released", pid)
            elif not on:
                _unseal(pid)
                with _state_lock:
                    _pending.discard(pid)
        except Exception as e:  # noqa: BLE001 — keychain/openssl/tar: report, keep the old flag
            with _meta_lock:
                m = _require(pid)
                m["encrypt"] = was
                _write(pid, m)
            raise ProfileError(f"could not {'seal' if on else 'unseal'} the profile: {e}") from e
        return _public(pid, _require(pid))


def _engine_release_probe(pid: str):
    """The engine's "no view holds this profile" probe (`release_probe` on the macOS host), or None when the
    host has none (no engine: nothing can hold the folder)."""
    try:
        from fused_render.browser_tabs import host as tab_host  # lazy: the engine seam

        probe = getattr(tab_host.get_host(), "release_probe", None)
        return probe(cache_path(pid)) if probe is not None else None
    except Exception:  # noqa: BLE001
        log.debug("browser profile %s: no release probe", pid, exc_info=True)
        return None


def delete(pid, *, timeout_s: float = DELETE_WAIT_S) -> None:
    """Remove the profile: metadata, sealed archive, engine folder (its logins) and downloads, then its tab
    records. The last tab's close may leave the engine still writing the folder for a moment, so this waits
    (bounded) for the engine to let go first; a folder that comes back anyway is removed by the next
    `sweep_orphans` (start-up, `seal_pending`)."""
    with _plock(_check_id(pid)):
        _require(pid)
        if open_count(pid):
            raise ProfileBusy("close this profile's tabs first")
        probe = _engine_release_probe(pid)
        if probe is not None and os.path.isdir(cache_path(pid)):
            deadline = _clock() + timeout_s
            while not _probe_says_free(pid, probe) and _clock() < deadline:
                _sleep(POLL_S)
        shutil.rmtree(cache_path(pid), ignore_errors=True)
        _remove_trash(pid)
        shutil.rmtree(downloads_dir(pid), ignore_errors=True)
        with _meta_lock:
            shutil.rmtree(profile_dir(pid), ignore_errors=True)  # last: a half-done delete can be retried
        with _state_lock:
            _pending.discard(pid)
            _gen.pop(pid, None)
        _sites_cache.pop(pid, None)
    try:
        from fused_render.browser_tabs import tabs as tab_registry  # lazy: tabs imports this module

        tab_registry.forget_profile(pid)
    except Exception:  # noqa: BLE001 — the profile is gone either way; its records read as closed
        log.warning("browser profile %s: forgetting its tab records failed", pid, exc_info=True)


def _probe_says_free(pid: str, probe) -> bool:
    try:
        return bool(probe())
    except Exception:  # noqa: BLE001
        log.debug("browser profile %s: release probe failed", pid, exc_info=True)
        return False


# ----------------------------------------------------------------- grants ---
def _clean_grants(grants) -> list[dict]:
    if not isinstance(grants, list):
        raise ProfileError("grants must be a list")
    if len(grants) > GRANTS_MAX:
        raise ProfileError(f"at most {GRANTS_MAX} grants")
    out, seen = [], set()
    for g in grants:
        if not isinstance(g, dict):
            raise ProfileError("a grant is {kind, id}")
        kind, gid = g.get("kind"), g.get("id")
        if kind not in AGENT_KINDS:
            raise ProfileError(f"a grant's kind must be one of {', '.join(AGENT_KINDS)}")
        if not isinstance(gid, str) or not (gid == "*" or AGENT_ID_RE.fullmatch(gid)):
            raise ProfileError("a grant's id must be an expert or task id, or *")
        if (kind, gid) in seen:
            continue
        seen.add((kind, gid))
        out.append({"kind": kind, "id": gid})
    return out


def grants(pid) -> list[dict]:
    return _stored_grants(_require(pid))


def set_grants(pid, grants: list[dict]) -> dict:
    clean = _clean_grants(grants)
    with _meta_lock:
        m = _require(pid)
        m["grants"] = clean
        _write(pid, m)
    return _public(pid, m)


def allowed(pid, agent: dict) -> bool:
    """May `agent` ({kind, id}) drive tabs of profile `pid`? Default deny (D1694): an unknown profile, a
    malformed agent or no matching grant is False."""
    if not isinstance(agent, dict):
        return False
    kind, aid = agent.get("kind"), agent.get("id")
    if kind not in AGENT_KINDS or not isinstance(aid, str) or aid == "*" or not AGENT_ID_RE.fullmatch(aid):
        return False
    try:
        m = _read(_check_id(pid))
    except ProfileError:
        return False
    if m is None:
        return False
    return any(g["kind"] == kind and g["id"] in ("*", aid) for g in _stored_grants(m))


# ------------------------------------------------------------------ sites ---
def sites(pid) -> list[str]:
    """Sites the profile is signed in to, from its cookie DB's host keys (the bots' tables and
    reader). A sealed profile answers the list recorded when it was sealed."""
    folder = cache_path(pid)
    jars = [p for p in (os.path.join(folder, "Network", "Cookies"), os.path.join(folder, "Cookies"))
            if os.path.isfile(p)]
    if not jars:
        if _sealed(pid):
            stored = (_read(pid) or {}).get("sites")
            return [s for s in stored if isinstance(s, str)] if isinstance(stored, list) else []
        return []
    try:
        jar = max(jars, key=os.path.getmtime)  # CEF measured at <cache>/Cookies; Chrome 115+ uses Network/
        mt = os.path.getmtime(jar)
    except OSError:
        return []
    hit = _sites_cache.get(pid)
    if hit and hit[0] == mt:
        return hit[1]
    from fused_render.bots import browsers
    out = browsers.jar_sites(jar)
    _sites_cache[pid] = (mt, out)
    return out


# ------------------------------------------------------ open / seal states ---
def open_count(pid) -> int:
    with _state_lock:
        return _open.get(pid, 0)


def acquire(pid) -> str:
    """The engine is about to open a tab in `pid`: unseal it if sealed, count the tab, and return
    the CEF cache folder to create the request context on."""
    with _plock(_check_id(pid)):
        _require(pid)
        try:
            _unseal(pid)
        except Exception as e:  # noqa: BLE001
            raise ProfileError(f"could not unseal the profile: {e}") from e
        _mkdir_private(cache_path(pid))
        _mkdir_private(downloads_dir(pid))
        with _state_lock:
            _open[pid] = _open.get(pid, 0) + 1
            _gen[pid] = _gen.get(pid, 0) + 1
            _pending.discard(pid)  # in use again: sealed at its next last close
            retry = bool(_pending)
    if retry:
        # Other profiles' retries seal (tar, openssl): never on the thread opening this tab.
        th = threading.Thread(target=_retry_pending, args=(pid,), name="browser-profile-retry", daemon=True)
        with _state_lock:
            _workers[:] = [w for w in _workers if w.is_alive()] + [th]
        th.start()
    return cache_path(pid)


def wait_background(timeout_s: float = 10.0) -> bool:
    """Join the pending-seal retries `acquire` started (tests). True when none is left running."""
    deadline = time.monotonic() + timeout_s
    with _state_lock:
        todo = list(_workers)
    for th in todo:
        th.join(max(0.0, deadline - time.monotonic()))
    return not any(th.is_alive() for th in todo)


def release(pid, *, files_released=None, timeout_s: float = 10.0, poll_s: float = POLL_S) -> None:
    """A tab of `pid` closed. At zero open tabs with encrypt on, wait (bounded by `timeout_s`) until
    `files_released()` says the engine let go of the folder, then seal. A wait that runs out leaves
    the folder plaintext and pending; a reopen during the wait cancels it."""
    with _plock(_check_id(pid)):
        with _state_lock:
            n = _open.get(pid, 0)
            if n <= 0:
                log.warning("browser profile %s: release without a matching acquire", pid)
                return
            n -= 1
            if n:
                _open[pid] = n
            else:
                _open.pop(pid, None)
            gen = _gen.get(pid, 0)
        m = _read(pid)
        if n or not m or m.get("encrypt") is not True:
            done = True
        else:
            done = False
    if not done:
        _wait_and_seal(pid, gen, files_released, timeout_s, poll_s)
    _retry_pending(skip=pid)


def _wait_and_seal(pid: str, gen: int, files_released, timeout_s: float, poll_s: float) -> None:
    probe = files_released or (lambda: folder_released(cache_path(pid)))
    deadline = _clock() + timeout_s
    while True:
        with _state_lock:
            if _open.get(pid, 0) or _gen.get(pid, 0) != gen:
                return  # reopened meanwhile: its own last close seals
        try:
            ok = bool(probe())
        except Exception:  # noqa: BLE001 — a broken probe means "not known to be released"
            log.warning("browser profile %s: release probe failed", pid, exc_info=True)
            ok = False
        if ok:
            _seal_if_closed(pid)
            return
        if _clock() >= deadline:
            with _state_lock:
                _pending.add(pid)
            log.warning("browser profile %s: folder still in use %.1fs after its last tab closed; left"
                        " unsealed until a later retry", pid, timeout_s)
            return
        _sleep(poll_s)


def _seal_if_closed(pid: str) -> bool:
    """Seal `pid` if it is still closed, still exists and still wants encryption. A failure leaves
    it plaintext and pending."""
    with _plock(pid):
        m = _read(pid)
        if open_count(pid) or m is None or m.get("encrypt") is not True:
            with _state_lock:
                _pending.discard(pid)
            return False
        try:
            sealed = _seal(pid)
        except Exception:  # noqa: BLE001
            with _state_lock:
                _pending.add(pid)
            log.warning("browser profile %s: sealing failed; left unsealed", pid, exc_info=True)
            return False
        with _state_lock:
            _pending.discard(pid)
        return sealed


def seal_pending() -> int:
    """Retry every closed profile with encrypt on whose folder is still plaintext (a timed-out
    release, a failed seal, a crash with tabs open). One probe each, no waiting. Returns how many
    were sealed. Sweeps orphaned engine folders and leftover trash first (`sweep_orphans`)."""
    try:
        sweep_orphans()
    except Exception:  # noqa: BLE001
        log.warning("browser profiles: sweeping orphaned folders failed", exc_info=True)
    done = 0
    for p in list_profiles():
        pid = p["id"]
        if not p["encrypt"] or p["open"] or not os.path.isdir(cache_path(pid)):
            continue
        if _probe_once(pid) and _seal_if_closed(pid):
            done += 1
    return done


def sweep_orphans() -> int:
    """Remove, under the engine root, the engine folder of a profile that no longer exists (`tab-bp_<12
    hex>` whose metadata folder is gone and that has no open tab: the engine wrote it again after `delete`)
    and leftover trash from a seal (`trash-tab-bp_<12 hex>-<8 hex>`). Nothing else is touched. Returns how
    many went."""
    try:
        names = os.listdir(chromium.profile_dir())
    except OSError:
        return 0
    gone = 0
    for n in names:
        m = CACHE_NAME_RE.fullmatch(n)
        if m is not None:
            pid = m.group(1)
            if open_count(pid) or os.path.exists(profile_dir(pid)):
                continue
            with _plock(pid):
                if os.path.exists(profile_dir(pid)):
                    continue
                shutil.rmtree(os.path.join(chromium.profile_dir(), n), ignore_errors=True)
            log.info("browser profiles: removed the engine folder of deleted profile %s", pid)
            gone += 1
        elif TRASH_NAME_RE.fullmatch(n):
            shutil.rmtree(os.path.join(chromium.profile_dir(), n), ignore_errors=True)
            gone += 1
    return gone


def _remove_trash(pid: str) -> None:
    """Leftover plaintext of `pid` renamed aside by a seal whose delete did not finish."""
    root_dir = chromium.profile_dir()
    try:
        names = os.listdir(root_dir)
    except OSError:
        return
    for n in names:
        m = TRASH_NAME_RE.fullmatch(n)
        if m is not None and m.group(1) == pid:
            shutil.rmtree(os.path.join(root_dir, n), ignore_errors=True)


def seal_at_quit(timeout_s: float = SEAL_AT_QUIT_S) -> int:
    """Quit, after the engine shut down: seal every profile with encrypt on whose folder exists, whatever
    the in-memory open counts say (the host's shutdown closed the views without telling the registry, so
    they are stale). Each folder is still probed (a process holding it is never sealed) and the whole
    pass is bounded by `timeout_s`, on a thread of its own so the quit never waits longer. Returns how
    many were sealed in time."""
    deadline = _clock() + timeout_s
    box = {"n": 0}

    def seal_one(pid: str) -> None:
        lk = _plock(pid)
        if not lk.acquire(timeout=max(0.0, deadline - _clock())):
            return
        try:
            if _seal(pid):
                box["n"] += 1
            with _state_lock:
                _open.pop(pid, None)
                _pending.discard(pid)
        except Exception:  # noqa: BLE001 — left plaintext, retried at the next start
            log.warning("browser profile %s: sealing at quit failed", pid, exc_info=True)
        finally:
            lk.release()

    def run():
        # Passes over the folders still held: one the engine has not let go of must not use up the
        # whole budget while the ones after it could have been sealed.
        waiting = [p["id"] for p in list_profiles()
                   if p["encrypt"] and os.path.isdir(cache_path(p["id"]))]
        while waiting and _clock() < deadline:
            held = []
            for pid in waiting:
                if _clock() >= deadline:
                    return
                if _probe_once(pid):
                    seal_one(pid)
                else:
                    held.append(pid)
            waiting = held
            if waiting:
                _sleep(POLL_S)

    th = threading.Thread(target=run, name="browser-profiles-seal-at-quit", daemon=True)
    th.start()
    th.join(max(0.0, timeout_s))
    if th.is_alive():
        log.warning("browser profiles: sealing at quit did not finish in %.0fs; the rest seal at the next start",
                    timeout_s)
    return box["n"]


def _probe_once(pid: str) -> bool:
    try:
        return bool(folder_released(cache_path(pid)))
    except Exception:  # noqa: BLE001
        log.warning("browser profile %s: release probe failed", pid, exc_info=True)
        return False


def _retry_pending(skip: str) -> None:
    """Opportunistic retry of the pending set on every acquire/release (empty almost always)."""
    with _state_lock:
        todo = [p for p in _pending if p != skip]
    for pid in todo:
        if open_count(pid) == 0 and _probe_once(pid):
            _seal_if_closed(pid)


def _seal(pid: str) -> bool:
    folder = cache_path(pid)
    if not os.path.isdir(folder):
        return False
    with _meta_lock:  # remember "signed in to" for the sealed profile's row
        m = _read(pid)
        if m is not None:
            m["sites"] = sites(pid)
            _write(pid, m)
    seal_folder(folder, sealed_path(pid))
    return True


def _unseal(pid: str) -> bool:
    folder, enc = cache_path(pid), sealed_path(pid)
    _remove_trash(pid)
    if os.path.isdir(folder):  # plaintext is the newer state; a blob beside it is stale (as bots do)
        try:
            os.remove(enc)
        except FileNotFoundError:
            pass
        return False
    if not os.path.exists(enc):
        return False
    unseal_folder(enc, folder)
    os.remove(enc)
    return True


# ----------------------------------------------------- "files released" -----
def folder_released(path: str) -> bool:
    """Has every process let go of the files under `path`? Linux: this process tree's open fds;
    macOS: `lsof +D`, bounded; otherwise (or when those cannot answer) the folder having been quiet
    (no write) for QUIET_S."""
    if not os.path.isdir(path):
        return True
    busy = None
    if sys.platform.startswith("linux"):
        held = open_fds_under(path)
        busy = None if held is None else bool(held)
    elif sys.platform == "darwin":
        busy = _lsof_busy(path)
    if busy is not None:
        return not busy
    return _quiet_for(path, QUIET_S)


def open_fds_under(path: str) -> list[str] | None:
    """Files under `path` held open by this process or a descendant (Linux /proc), or None when
    /proc cannot be read."""
    real = os.path.realpath(path)
    pids = _process_tree(os.getpid())
    if pids is None:
        return None
    hits = []
    for p in pids:
        d = f"/proc/{p}/fd"
        try:
            names = os.listdir(d)
        except OSError:
            continue  # gone, or not ours to read
        for n in names:
            try:
                t = os.readlink(os.path.join(d, n))
            except OSError:
                continue
            if t == real or t.startswith(real + os.sep):
                hits.append(t)
    return hits


def _process_tree(top: int) -> list[int] | None:
    try:
        entries = os.listdir("/proc")
    except OSError:
        return None
    kids: dict[int, list[int]] = {}
    for e in entries:
        if not e.isdigit():
            continue
        try:
            with open(f"/proc/{e}/stat", encoding="utf-8", errors="replace") as f:
                s = f.read()
            ppid = int(s[s.rindex(")") + 2:].split()[1])  # the name may hold spaces and parens
        except (OSError, ValueError, IndexError):
            continue
        kids.setdefault(ppid, []).append(int(e))
    out, stack = [], [top]
    while stack:
        p = stack.pop()
        out.append(p)
        stack.extend(kids.get(p, ()))
    return out


def _lsof_busy(path: str) -> bool | None:
    try:
        r = subprocess.run(["lsof", "-t", "+D", path], capture_output=True, text=True,
                           encoding="utf-8", errors="replace",
                           stdin=subprocess.DEVNULL, timeout=LSOF_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if r.stdout.strip():
        return True
    if r.returncode == 1:  # lsof's "nothing matched"
        return False
    return None


def _quiet_for(path: str, seconds: float) -> bool:
    newest = 0.0
    for d, _, files in os.walk(path):
        for f in files:
            try:
                newest = max(newest, os.lstat(os.path.join(d, f)).st_mtime)
            except OSError:
                continue
    return time.time() - newest >= seconds


# --------------------------------------------------- seal / unseal a folder ---
_gnu_tar: dict = {}   # tar's path -> is it GNU tar


def _tar_is_gnu() -> bool:
    """Is `tar` GNU tar? Only GNU's exit 1 means "a file changed while it was read" (harmless here); bsdtar
    (macOS) exits 1 on a real failure. Asked once per tar binary."""
    path = shutil.which("tar") or "tar"
    hit = _gnu_tar.get(path)
    if hit is None:
        try:
            r = subprocess.run([path, "--version"], capture_output=True, text=True, encoding="utf-8",
                               errors="replace", stdin=subprocess.DEVNULL, timeout=5)
            hit = "GNU tar" in r.stdout
        except (OSError, subprocess.TimeoutExpired):
            hit = False
        _gnu_tar[path] = hit
    return hit


def _pipe(first: list[str], second: list[str], env: dict, timeout_s: float, *, first_out=None):
    """Run `first | second` and wait for both, bounded. stderr of each goes to a temporary FILE, never a pipe:
    a pipe nobody reads while we wait on the other process fills up and stalls it (a deadlock until the
    timeout, holding the profile lock). Returns (first rc, second rc, second's stdout bytes, stderr text)."""
    with tempfile.TemporaryFile() as err1, tempfile.TemporaryFile() as err2:
        p1 = subprocess.Popen(first, stdout=subprocess.PIPE, stderr=err1, stdin=subprocess.DEVNULL, env=env)
        try:
            p2 = subprocess.Popen(second, stdin=p1.stdout, stdout=subprocess.PIPE, stderr=err2, env=env)
        except BaseException:
            p1.kill()
            p1.wait()
            raise
        p1.stdout.close()  # the second process holds the read end
        try:
            out, _ = p2.communicate(timeout=timeout_s)
            p1.wait(timeout=60)
        except subprocess.TimeoutExpired:
            for p in (p1, p2):
                p.kill()
                p.wait()
            raise RuntimeError(f"{first[0]} | {second[0]} took longer than {timeout_s:g}s") from None
        msgs = []
        for f in (err2, err1):
            f.seek(0)
            text = f.read().decode(errors="replace").strip()
            if text:
                msgs.append(text[-500:])
        return p1.returncode, p2.returncode, out, "; ".join(msgs)


def _verify_archive(enc_path: str, name: str, env: dict) -> None:
    """The archive decrypts and its listing holds the profile folder, or RuntimeError."""
    dec_rc, tar_rc, listing, err = _pipe(bbrowser._openssl_cmd("-d", "-in", enc_path), ["tar", "-tf", "-"], env,
                                         SEAL_TIMEOUT_S)
    names = listing.decode(errors="replace").splitlines()
    if dec_rc or tar_rc or not any(n.rstrip("/") == name or n.startswith(name + "/") for n in names):
        raise RuntimeError(f"the sealed archive did not read back{': ' + err if err else ''}")


def _discard_plaintext(folder: str) -> None:
    """Rename the plaintext aside, then delete the renamed copy: a delete that stops halfway leaves a trash
    folder (removed on the profile's next use or at start-up), never a half-empty folder under the live
    name that `_unseal` would trust over the archive."""
    parent, name = os.path.split(folder.rstrip(os.sep))
    trash = os.path.join(parent, f"trash-{name}-{secrets.token_hex(4)}")
    os.rename(folder, trash)
    shutil.rmtree(trash, ignore_errors=True)


def _key_env() -> dict:
    """The environment the openssl step reads the key from. The key lives in the macOS Keychain (`security`);
    where that tool is missing (Linux, Windows) the failure is said plainly instead of as `[Errno 2] … 'security'`."""
    try:
        key = bbrowser.profile_key()
    except OSError as e:
        raise RuntimeError("encryption at rest needs the macOS Keychain, which this computer does not have") from e
    return {**os.environ, "BB_PROFILE_KEY": key}


def seal_folder(folder: str, enc_path: str) -> None:
    """Encrypt `folder` into `enc_path` and remove the plaintext, with the bots' key and command
    (bots/browser.py). Caches and lock files (SEAL_SKIP) are left out; CEF rebuilds them. The plaintext
    goes only once the archive is in place and has been read back."""
    parent, name = os.path.split(folder.rstrip(os.sep))
    env = _key_env()
    tmp = enc_path + ".tmp"
    skip = bbrowser.SEAL_SKIP
    excludes = [f"--exclude={name}/{n}" for n in skip] + [f"--exclude={name}/*/{n}" for n in skip]
    try:
        tar_rc, enc_rc, _, err = _pipe(["tar", "-C", parent, *excludes, "-cf", "-", name],
                                       bbrowser._openssl_cmd("-out", tmp), env, SEAL_TIMEOUT_S)
        # GNU tar's 1 = a file changed while it was read (fine: CEF rewrote a journal); bsdtar's 1 = failed.
        tar_ok = tar_rc == 0 or (tar_rc == 1 and _tar_is_gnu())
        if enc_rc or not tar_ok:
            raise RuntimeError(f"encrypting the profile failed (tar {tar_rc}, openssl {enc_rc}): {err}")
        _verify_archive(tmp, name, env)
        os.chmod(tmp, 0o600)
        os.replace(tmp, enc_path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    _discard_plaintext(folder)


def unseal_folder(enc_path: str, folder: str) -> None:
    """Restore `folder` from `enc_path` (the caller removes the archive once this returns)."""
    parent, name = os.path.split(folder.rstrip(os.sep))
    env = _key_env()
    tmpdir = os.path.join(os.path.dirname(enc_path), "unseal.tmp")
    shutil.rmtree(tmpdir, ignore_errors=True)
    _mkdir_private(tmpdir)
    try:
        dec_rc, tar_rc, _, err = _pipe(bbrowser._openssl_cmd("-d", "-in", enc_path), ["tar", "-C", tmpdir, "-xf", "-"],
                                       env, SEAL_TIMEOUT_S)
        if dec_rc or tar_rc:
            raise RuntimeError(f"decrypting the profile failed (wrong or missing Keychain key?): {err}")
        src = os.path.join(tmpdir, name)
        if not os.path.isdir(src):
            raise RuntimeError("the sealed archive holds no profile folder")
        os.makedirs(parent, exist_ok=True)
        try:
            os.replace(src, folder)
        except OSError:  # the engine root on another filesystem than the home
            shutil.move(src, folder)
        os.chmod(folder, 0o700)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
