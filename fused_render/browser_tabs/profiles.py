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

The counts live in this process's memory: only this process hosts the engine,
and a restart has no open tab.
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


def _plock(pid: str) -> threading.RLock:
    with _state_lock:
        lk = _plocks.get(pid)
        if lk is None:
            lk = _plocks[pid] = threading.RLock()
        return lk


def reset_for_tests() -> None:
    with _state_lock:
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


def delete(pid) -> None:
    """Remove the profile: metadata, sealed archive, engine folder (its logins) and downloads."""
    with _plock(_check_id(pid)):
        _require(pid)
        if open_count(pid):
            raise ProfileBusy("close this profile's tabs first")
        shutil.rmtree(cache_path(pid), ignore_errors=True)
        shutil.rmtree(downloads_dir(pid), ignore_errors=True)
        with _meta_lock:
            shutil.rmtree(profile_dir(pid), ignore_errors=True)  # last: a half-done delete can be retried
        with _state_lock:
            _pending.discard(pid)
            _gen.pop(pid, None)
        _sites_cache.pop(pid, None)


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
    _retry_pending(skip=pid)
    return cache_path(pid)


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
    were sealed."""
    done = 0
    for p in list_profiles():
        pid = p["id"]
        if not p["encrypt"] or p["open"] or not os.path.isdir(cache_path(pid)):
            continue
        if _probe_once(pid) and _seal_if_closed(pid):
            done += 1
    return done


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
def seal_folder(folder: str, enc_path: str) -> None:
    """Encrypt `folder` into `enc_path` and remove the plaintext, with the bots' key and command
    (bots/browser.py). Caches and lock files (SEAL_SKIP) are left out; CEF rebuilds them."""
    parent, name = os.path.split(folder.rstrip(os.sep))
    key = bbrowser.profile_key()
    tmp = enc_path + ".tmp"
    skip = bbrowser.SEAL_SKIP
    excludes = [f"--exclude={name}/{n}" for n in skip] + [f"--exclude={name}/*/{n}" for n in skip]
    tar = subprocess.Popen(["tar", "-C", parent, *excludes, "-cf", "-", name],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False)
    enc = subprocess.Popen(bbrowser._openssl_cmd("-out", tmp), stdin=tar.stdout, stderr=subprocess.PIPE,
                           env={**os.environ, "BB_PROFILE_KEY": key}, close_fds=False)
    tar.stdout.close()  # openssl holds the read end
    _, err = enc.communicate(timeout=600)
    _, tar_err = tar.communicate(timeout=60)
    if enc.returncode or tar.returncode not in (0, 1):  # tar 1 = a file changed while reading; fine
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise RuntimeError("encrypting the profile failed: "
                           f"{err.decode(errors='replace').strip() or tar_err.decode(errors='replace').strip()}")
    os.chmod(tmp, 0o600)
    os.replace(tmp, enc_path)
    shutil.rmtree(folder, ignore_errors=True)


def unseal_folder(enc_path: str, folder: str) -> None:
    """Restore `folder` from `enc_path` (the caller removes the archive once this returns)."""
    parent, name = os.path.split(folder.rstrip(os.sep))
    key = bbrowser.profile_key()
    tmpdir = os.path.join(os.path.dirname(enc_path), "unseal.tmp")
    shutil.rmtree(tmpdir, ignore_errors=True)
    _mkdir_private(tmpdir)
    try:
        dec = subprocess.Popen(bbrowser._openssl_cmd("-d", "-in", enc_path), stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, env={**os.environ, "BB_PROFILE_KEY": key}, close_fds=False)
        tar = subprocess.Popen(["tar", "-C", tmpdir, "-xf", "-"], stdin=dec.stdout, stderr=subprocess.PIPE,
                               close_fds=False)
        dec.stdout.close()
        _, tar_err = tar.communicate(timeout=600)
        _, dec_err = dec.communicate(timeout=60)
        if dec.returncode or tar.returncode:
            raise RuntimeError("decrypting the profile failed (wrong or missing Keychain key?): "
                               f"{dec_err.decode(errors='replace').strip() or tar_err.decode(errors='replace').strip()}")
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
