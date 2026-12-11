"""Whether the GitHub CLI is usable on this machine — asked BEFORE the first
"Publish to GitHub" click needs it.

Ported from claude_health.py's shape, deliberately: that module exists so a
Claude-dependent surface is never a dead link, and "Publish to GitHub" is
about to be exactly that kind of surface. The facts a first run can be told
up front are the same two questions:

  * is the `gh` binary there, and where did we find it
  * is it signed in, and as whom

**Nothing here raises.** A report that 500s is worth less than one that says
"I could not tell". Every probe degrades to None/False and the caller still
gets a whole answer.

Two real differences from `claude auth status` shape this module's parser:

  * `gh --version` prints a bare "gh version X.Y.Z (date)" line rather than a
    dotted string on its own, but the same "find the first dotted run" regex
    still reads it.
  * `gh auth status` prints human-readable TEXT to stderr, not JSON, and its
    EXIT CODE is authoritative: 0 means signed in, non-zero means signed out.
    `claude auth status` needed a tri-state (True/False/None) because a CLI
    too old for the subcommand exits non-zero with no way to tell "signed
    out" from "could not ask" apart — `gh auth status` carries no such
    ambiguity, so `signed_in` here is a plain bool, never None.
"""
from __future__ import annotations

import json
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from typing import Optional

from fused_render import _platform
from fused_render import jobs
from fused_render._view_url_codec import canonical_fs_path
from fused_render.shell import storage

logger = logging.getLogger(__name__)

# The same defaults every subprocess in claude_health.py is spawned with, and
# for the same reason (see claude_health.SUBPROCESS_KWARGS for the full
# writeup): close_fds=False forces posix_spawn instead of fork()+exec (a fork
# with libproj resident in the server dies SIGSEGV before exec), and pinning
# UTF-8 keeps a GUI-launched server — which inherits no LANG, so ASCII — from
# UnicodeDecodeError-ing on the first non-ASCII byte a child prints.
SUBPROCESS_KWARGS = {
    "close_fds": False,
    "text": True,
    "encoding": "utf-8",
    "errors": "replace",
}

# An explicit override beats every probe below. Named on the same pattern as
# claude_health.BIN_ENV, for the same reason: it is the escape hatch a stale
# or shadowed resolution can be worked around with.
BIN_ENV = "FUSED_RENDER_GH_BIN"

# Where `gh` gets installed, for when it isn't on the PATH this process
# inherited — a Finder/Dock-launched .app gets the supervisor's PATH, not a
# shell's, so it misses ~/.local/bin and Homebrew (see claude_health.py's
# POSIX_CANDIDATES docstring for the full argument).
#
# This app's OWN install directory (`install_dir()`, where the installer
# below actually writes `gh`) is deliberately NOT a literal in these tuples:
# `FUSED_RENDER_HOME` and a branch ref (see storage.home_dir()) both move it
# at runtime, and a hardcoded `~/.fused-render/bin` here would go stale the
# moment either is set — an install that succeeds with nothing `resolve()`
# ever looks at again. `candidates()` below derives that entry fresh on
# every call instead. The rest of these are fixed, well-known locations a
# package manager puts `gh` in, so a literal is exactly right for them.
POSIX_CANDIDATES = (
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    "/usr/bin/gh",
    "~/.local/bin/gh",
)


# Windows: the MSI (and `winget install GitHub.cli`, which runs it) installs
# under Program Files; winget's portable links and scoop's shims are the
# other two places a user-level install lands.
WINDOWS_CANDIDATES = (
    r"%ProgramFiles%\GitHub CLI\gh.exe",
    r"%LOCALAPPDATA%\Microsoft\WinGet\Links\gh.exe",
    "~/scoop/shims/gh.exe",
)


def candidates() -> tuple:
    """The known install locations, unexpanded except for this
    app's own entry (first), which is already an absolute path — it comes
    from `install_dir()`, which already resolves `FUSED_RENDER_HOME` and any
    active branch ref via `storage.home_dir()`."""
    own = os.path.join(install_dir(), _binary_name())
    return (own,) + (WINDOWS_CANDIDATES if _platform.IS_WINDOWS else POSIX_CANDIDATES)


# `gh --version` prints e.g. "gh version 2.63.0 (2024-10-30)". Take the first
# dotted run and ignore the rest, so a change in the surrounding text can't
# break the parse — same idiom as claude_health._VERSION_RE.
_VERSION_RE = re.compile(r"(\d+(?:\.\d+)*)")

# How long a probe may take. Both are local execs against credential state on
# disk, not a round trip to the API, so both are cheap — bounded anyway so a
# wedged CLI cannot pin the probe.
_VERSION_TIMEOUT_S = 10
_AUTH_TIMEOUT_S = 10


def parse_version(text: str) -> Optional[str]:
    """The dotted version in `text`, or None. Pure, so it is testable without
    a `gh` on the machine."""
    if not text:
        return None
    match = _VERSION_RE.search(text)
    return match.group(1) if match else None


def executable(path: str) -> bool:
    """Whether `path` is a file we could actually exec. Same discipline as
    claude_health.executable: isfile AND the exec bit."""
    if not os.path.isfile(path):
        return False
    return os.access(path, os.X_OK)


def resolve() -> tuple:
    """`(path, source)` for the `gh` to run, or `(None, None)`.

    Order: explicit override, PATH, known install dirs. No login-shell probe
    (unlike claude_health.resolve): `gh` has no volta/fnm/nvm-style ecosystem
    of relocated installs to hunt for, so the two cheap steps plus the
    fixed-path fallback list cover the machines this targets — a Dock-launched
    app missing ~/.local/bin/Homebrew, and this app's own bin dir once Task 2
    populates it.
    """
    forced = os.environ.get(BIN_ENV)
    if forced:
        # A value the USER (or FUSED_RENDER_GH_BIN) set. Reported even when it
        # does not exist: a stale override is a real finding, and silently
        # falling through to a working install would leave the app resolving
        # a different binary than the override implies.
        return forced, "override"
    found = shutil.which("gh")
    if found:
        return found, "path"
    for candidate in candidates():
        path = os.path.expanduser(os.path.expandvars(candidate))
        if executable(path):
            return path, "candidate"
    return None, None


def _run_probe(path: str, *args: str, timeout: float):
    """Run a bounded probe, returning the completed process (or raising).

    Absolute path, close_fds=False, no cwd= — the subprocess discipline
    test_git_posix_spawn.py pins for every git spawn in the package, and the
    same reasoning applies to any spawn in this server: a fork with libproj
    resident in the process dies SIGSEGV before exec. `path` is already
    resolved to an absolute file by `resolve()`/the caller, so no `-C` or cwd
    is ever needed here.
    """
    return subprocess.run(
        [path, *args], capture_output=True, timeout=timeout, **SUBPROCESS_KWARGS,
    )


def probe_version(path: str) -> Optional[str]:
    """What `path --version` says, or None if it would not tell us.

    None covers every way this can fail — not executable any more, hung,
    exited non-zero, printed nothing parseable — because they are one fact to
    the caller: the version is unknown.
    """
    try:
        res = _run_probe(path, "--version", timeout=_VERSION_TIMEOUT_S)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    text = (res.stdout or "") + "\n" + (res.stderr or "")
    return parse_version(text)


# `gh auth status` prints, per logged-in host:
#
#   github.com
#     ✓ Logged in to github.com account octocat (keyring)
#     - Active account: true
#     ...
#
# and on sign-out exits non-zero with a message like "You are not logged
# into any GitHub hosts." — no JSON, unlike `claude auth status`. This reads
# the account name that follows "Logged in to github.com account" and
# ignores everything else, including a second host block for a GHE
# instance: `gh` supports being signed into github.com and an Enterprise
# host at once, and this feature targets github.com only, so any other
# host's line is simply never matched.
_GITHUB_COM_ACCOUNT_RE = re.compile(
    r"Logged in to github\.com account (\S+)")


def parse_auth_status(text: str, returncode: int) -> dict:
    """`gh auth status`'s answer, as `{signed_in, account}`. Pure, so it is
    testable without a CLI.

    THE EXIT CODE IS AUTHORITATIVE, unlike claude_health.signed_in's tri-state:
    `gh auth status` has no "too old for this subcommand" ambiguity to guard
    against, so a non-zero exit is always signed_in=False and a zero exit is
    always signed_in=True — the text is consulted only to name WHO, never to
    decide whether. A future output format this parser does not recognise
    still degrades correctly: signed in with no account, or signed out.
    """
    if returncode != 0:
        return {"signed_in": False, "account": None}
    match = _GITHUB_COM_ACCOUNT_RE.search(text or "")
    return {"signed_in": True, "account": match.group(1) if match else None}


def _auth_status(path: str) -> Optional[dict]:
    """`gh auth status`'s parsed answer, or None when the probe itself could
    not run (hung, missing, raised) — as opposed to a normal signed-out exit,
    which `parse_auth_status` already reports as a real `{signed_in: False}`
    answer, not a None.
    """
    try:
        res = _run_probe(path, "auth", "status", timeout=_AUTH_TIMEOUT_S)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    # gh prints its report to stderr; stdout is checked too since a future
    # version could move it, the same "either stream, whichever has it"
    # tolerance as claude_health.probe_version.
    text = (res.stderr or "") + "\n" + (res.stdout or "")
    return parse_auth_status(text, res.returncode)


# --- the cached snapshot ------------------------------------------------------
#
# Same reasoning as claude_health.py's cache: resolution and both probes are
# process spawns, so neither may run per request. The snapshot lives on disk
# under the shell home so it survives a restart.

_CACHE_NAME = "github-setup.json"
_LOCK = threading.Lock()

#: Bumped whenever the MEANING of a field changes, so a snapshot written by an
#: older build is discarded rather than served — same doctrine as
#: claude_health._CACHE_VERSION.
_CACHE_VERSION = 1

#: How long a snapshot may be served before it is re-measured. Signing out of
#: `gh` changes no path and touches no binary, so — same as
#: claude_health._MAX_AGE_S — only the age check ever notices it; a
#: fingerprint-only cache would serve a stale "signed in" forever.
_MAX_AGE_S = 60.0


def _cache_path() -> str:
    return os.path.join(storage.home_dir(), _CACHE_NAME)


def _fingerprint(path: Optional[str]) -> str:
    """What must be unchanged for a cached snapshot to still be true — the
    override, PATH, resolved path, and the binary's own mtime (an in-place
    upgrade rewrites the file, so this invalidates exactly when it should)."""
    stamp = ""
    if path:
        try:
            stamp = str(os.stat(path).st_mtime_ns)
        except OSError:
            stamp = "missing"
    return "\x1f".join([str(_CACHE_VERSION), os.environ.get(BIN_ENV, ""),
                        os.environ.get("PATH", ""), path or "", stamp])


def _measure() -> dict:
    """Run every probe and build a fresh snapshot. Never raises."""
    path, source = resolve()
    usable = bool(path) and executable(path)
    version = probe_version(path) if usable else None
    # ONE `gh auth status` spawn answers both "signed in?" and "as whom?".
    # Only asked when the binary is actually runnable: asking one that isn't
    # there wastes a spawn on a certain failure.
    auth = _auth_status(path) if usable else None
    signed_in = auth["signed_in"] if auth is not None else False
    account = auth["account"] if auth is not None else None

    return {
        "found": usable,
        "path": path,
        "source": source,
        "version": version,
        "signed_in": signed_in,
        "account": account,
        "checked_at": time.time(),
        "fingerprint": _fingerprint(path),
    }


def _too_old(cached: dict) -> bool:
    """Whether `cached` has aged past the point of being trustworthy. Same
    NaN-safe range check as claude_health._too_old, and for the same reasons:
    an unreadable/missing checked_at, or one from the future (a clock
    correction, a suspended laptop), both count as too old rather than
    permanently fresh."""
    taken = cached.get("checked_at")
    if not isinstance(taken, (int, float)) or isinstance(taken, bool):
        return True
    return not 0 <= time.time() - taken <= _MAX_AGE_S


def _read_cache() -> Optional[dict]:
    """The cached snapshot, or None when there isn't a usable one. A corrupt
    file is disposable and entirely re-derivable, so it is treated the same
    as a missing one (see claude_health._read_cache)."""
    data = storage.read_json(_cache_path())
    return data if isinstance(data, dict) else None


def snapshot(refresh: bool = False) -> dict:
    """The health snapshot: cached when still valid, re-measured when not.

    `refresh=True` re-measures unconditionally — what "Check again" means
    after the user has gone and installed or signed into `gh`.
    """
    with _LOCK:
        if not refresh:
            cached = _read_cache()
            if (cached
                    and cached.get("fingerprint") == _fingerprint(cached.get("path"))
                    and not _too_old(cached)):
                return dict(cached)
        fresh = _measure()
        try:
            storage.write_json(_cache_path(), fresh)
        except OSError:
            pass  # an unwritable home is not a reason to withhold the answer
        return fresh


def _public(data: dict) -> dict:
    """A snapshot without its cache bookkeeping — the endpoint's payload
    shape. `fingerprint` carries the machine's whole PATH, which has no
    business in a browser."""
    return {k: v for k, v in data.items() if k != "fingerprint"}


def summary() -> dict:
    """The cached snapshot, as the endpoint answers it."""
    return _public(snapshot())


def cached_summary() -> Optional[dict]:
    """The last snapshot as it stands — any age, NEVER measured here — or
    None when there is none. `stale` says it is past `_MAX_AGE_S` (or its
    fingerprint no longer matches), so a caller that must not block (a page
    read) can answer from it and re-measure off-thread with `summary()`."""
    cached = _read_cache()
    if not cached:
        return None
    stale = (_too_old(cached)
             or cached.get("fingerprint") != _fingerprint(cached.get("path")))
    return {**_public(cached), "stale": stale}


def access_fix() -> Optional[str]:
    """`fixes.GITHUB` when gh is KNOWN missing or signed out, else None — the
    `fix` a "could not reach this repo" error carries (fused_render/fixes.py).
    Never measures: the last snapshot at any age (`cached_summary`), and with
    none, `resolve()`'s stat walk for "is gh there at all". gh present with
    no snapshot is "could not tell", not "signed out": an auth failure there
    is as likely an ssh key or a private repo as a sign-in, and a "Sign in to
    GitHub" button for a user already signed in fixes nothing."""
    from fused_render import fixes

    snap = cached_summary()
    if snap is None:
        path, _source = resolve()
        return fixes.GITHUB if not path or not executable(path) else None
    if not snap.get("found") or not snap.get("signed_in"):
        return fixes.GITHUB
    return None


def summary_refreshed() -> dict:
    """`summary()` after a forced re-measure. Returns the measurement it just
    took rather than re-reading through `summary()` — the same fix
    claude_health.summary_refreshed applies, and for the same reason: an
    unwritable home is tolerated by design, so re-reading through the cache
    could serve the stale file "Check again" was pressed to get past."""
    return _public(snapshot(refresh=True))


# --- installing `gh` without a package manager -------------------------------
#
# apt/dnf need sudo a desktop app cannot supply, and Homebrew is not a given
# either — so instead of shelling out to the platform's package manager (three
# code paths, one of them a request for a password this app cannot make), this
# downloads GitHub's own official `gh` release binary straight into
# `install_dir()`, the same app-private location `candidates()` above
# derives its own entry from. One code path, no sudo, on all three
# platforms — the same "downloads one binary" shape as claude_install.py's
# native installer, except there the vendor supplies a shell one-liner that
# does the download and unpack itself; `gh` supplies only the archive, so this
# module is the unpacker.
#
# THE VERSION HAS TO BE ASKED FOR, NOT GUESSED. GitHub documents a stable
# `/releases/latest/download/<asset-name>` redirect for exactly this situation
# — a fixed URL that always serves whatever is current — but it only resolves
# when the REQUESTED filename already exists among the latest release's
# assets, and every `gh` asset name embeds its version
# (`gh_2.100.0_linux_amd64.tar.gz`). A filename guessed without knowing the
# version 404s outright rather than redirecting to the right file (checked
# live against the real repo: v2.100.0 was current, and a `gh_1.0.0_...` name
# against `/latest/download/` came back a plain 404). So `_fetch_latest_version`
# asks the release API which tag is current, and the download URL is built
# from that tag — one extra round trip, but one that always lands on a real
# file instead of a guess.


class InstallError(RuntimeError):
    """A refusal the caller should turn into a 4xx with this text in it."""


#: The job id in the shared registry — a `sys:` id because the server runs
#: this work, same convention as claude_install.JOB_ID.
JOB_ID = "sys:github-install"

_LATEST_RELEASE_API = "https://api.github.com/repos/cli/cli/releases/latest"

# Both bounded for the same reason claude_install.TIMEOUT_S is: a network
# that is gone should fail loudly in well under a minute of user-visible
# waiting, not hang the single-flight slot for the life of the process.
_API_TIMEOUT_S = 15
_DOWNLOAD_TIMEOUT_S = 300

# gh's release-asset OS spelling per platform.machine()'s normalized arch —
# see `_target_arch`. Kept to the two architectures this app ships for; `gh`
# itself also publishes 386 and armv6 builds, but this app does not run on
# those, so a machine reporting one is a real refusal, not a silent guess.
_ARCH_ALIASES = {
    "x86_64": "amd64",
    "amd64": "amd64",
    "arm64": "arm64",
    "aarch64": "arm64",
}


def _target_os(platform_name: Optional[str] = None) -> str:
    """gh's release-asset OS name for this machine: `macOS`, `linux` or
    `windows` — the exact spellings its asset filenames use. Pure when
    `platform_name` (a `sys.platform` value) is passed."""
    if platform_name is None:
        platform_name = "win32" if _platform.IS_WINDOWS else sys.platform
    if platform_name == "darwin":
        return "macOS"
    if platform_name == "win32":
        return "windows"
    return "linux"


def _target_arch(machine: str) -> str:
    """gh's release-asset arch name for `platform.machine()`'s raw string.

    Pure — takes the string rather than calling `platform.machine()` itself —
    so it is testable without pretending to be a different CPU."""
    normalized = _ARCH_ALIASES.get(machine.lower())
    if normalized is None:
        raise InstallError(
            f"there is no GitHub CLI build published for this machine's "
            f"architecture ({machine!r})")
    return normalized


def _asset_name(os_kind: str, arch: str, version: str) -> str:
    """The release asset filename `gh` publishes for `(os_kind, arch,
    version)` — e.g. `gh_2.100.0_linux_amd64.tar.gz`.

    Pure: no network, no filesystem. Both platforms' names (and the
    zip-vs-tar.gz split — macOS ships zip, Linux ships tar.gz) are
    checked without a `gh` release or a network connection in play.
    """
    ext = "tar.gz" if os_kind == "linux" else "zip"
    return f"gh_{version}_{os_kind}_{arch}.{ext}"


def _release_url(version: str, asset_name: str) -> str:
    """Where `asset_name` lives for a known release `version` — a real,
    resolvable URL because `version` names an actual tag, not a guess (see
    the module docstring above for why this is not the `/latest/download/`
    shortcut)."""
    return f"https://github.com/cli/cli/releases/download/v{version}/{asset_name}"


def _member_for(os_kind: str, arch: str, version: str) -> str:
    """The path INSIDE the archive that is the `gh` binary itself — e.g.
    `gh_2.100.0_linux_amd64/bin/gh`. The Linux tar.gz and macOS zip both
    unpack into one top-level dir named after the asset (minus its
    extension) containing a `bin/` with the binary, a LICENSE, and man
    pages/shell completions this app has no use for."""
    if os_kind == "windows":
        # The Windows zip has no top-level directory: `bin/gh.exe` and a
        # LICENSE sit at its root.
        return "bin/gh.exe"
    root = f"gh_{version}_{os_kind}_{arch}"
    return f"{root}/bin/gh"


def _binary_name(os_kind: Optional[str] = None) -> str:
    """What the installed binary is called once it is out of the archive —
    the same name every probe in this module already looks for (`gh.exe` on
    Windows, where a file with no extension cannot be run)."""
    if os_kind is None:
        os_kind = _target_os()
    return "gh.exe" if os_kind == "windows" else "gh"


def install_dir() -> str:
    """Where this app installs `gh` — `storage.home_dir()`'s `bin` dir, which
    tracks `FUSED_RENDER_HOME` and any active branch ref. `candidates()`
    derives its own first entry from this at call time, so `resolve()`
    always checks here first regardless of either override."""
    return os.path.join(storage.home_dir(), "bin")


def _fetch_latest_version() -> str:
    """Ask GitHub's release API which `gh` version is current, and return it
    without the leading `v` its tags carry. The network boundary for version
    lookup — tests monkeypatch this directly rather than the HTTP call
    underneath it, since nothing about the state machine cares HOW the
    version was learned.
    """
    request = urllib.request.Request(
        _LATEST_RELEASE_API, headers={"Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=_API_TIMEOUT_S) as resp:
        data = json.load(resp)
    tag = data.get("tag_name") or ""
    return tag[1:] if tag.startswith("v") else tag


def _download(url: str, dest_path: str) -> None:
    """Fetch `url` to `dest_path`, streamed rather than buffered whole in
    memory (a `gh` archive is a few tens of MB, not worth holding twice over).

    THE NETWORK BOUNDARY. This is the one function in the module that ever
    makes an HTTP request for the archive itself — tests monkeypatch exactly
    this name, so nothing else here needs a mock server to be exercised.
    """
    request = urllib.request.Request(url, headers={"User-Agent": "fused-render"})
    with urllib.request.urlopen(request, timeout=_DOWNLOAD_TIMEOUT_S) as resp:
        with open(dest_path, "wb") as f:
            shutil.copyfileobj(resp, f)


def _unpack(archive_path: str, member: str, dest_path: str) -> None:
    """Extract exactly the `gh` binary named `member` out of `archive_path`
    (zip or tar.gz, told apart by the archive's own extension) to
    `dest_path`, then chmod +x.

    Extracts ONLY the binary — not the whole archive — because everything
    else in it (LICENSE, man pages, shell completions) is the vendor's own
    install script's job to place, and this app runs the binary, not that
    script.
    """
    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    if archive_path.endswith(".zip"):
        with zipfile.ZipFile(archive_path) as zf:
            if member not in zf.namelist():
                # The same binary under another top-level folder (gh has
                # shipped the Windows zip both with and without one).
                leaf = "bin/" + member.rsplit("/", 1)[-1]
                alike = [n for n in zf.namelist()
                         if n == leaf or n.endswith("/" + leaf)]
                if len(alike) != 1:
                    raise InstallError(
                        f"{member!r} was not found in the downloaded archive — "
                        "gh may have changed how it packages this release")
                member = alike[0]
            with zf.open(member) as src, open(dest_path, "wb") as dst:
                shutil.copyfileobj(src, dst)
    else:
        with tarfile.open(archive_path, "r:gz") as tf:
            src = tf.extractfile(member)
            if src is None:
                raise InstallError(
                    f"{member!r} was not found in the downloaded archive — "
                    "gh may have changed how it packages this release")
            with src:
                with open(dest_path, "wb") as dst:
                    shutil.copyfileobj(src, dst)
    st = os.stat(dest_path)
    os.chmod(dest_path, st.st_mode | 0o111)


# --- the single-flight install record -----------------------------------------
#
# One record, ported from claude_install.py's `_state`/`_lock`/`_run`/`start`
# shape (see that module's docstring for the full "why a state machine, not a
# call" argument — it applies here unchanged: this is minutes long, replaces a
# binary the rest of the app spawns, and a generic "install failed" would
# throw away a 403 vs. a proxy eating the TLS handshake, which are different
# problems with different fixes).
#
# No subprocess watchdog here, unlike claude_install._run: there is no child
# process to kill if the network stalls, because this downloads over
# `urllib.request` directly rather than shelling out to a vendor installer.
# `_DOWNLOAD_TIMEOUT_S`/`_API_TIMEOUT_S` passed straight to `urlopen` are the
# equivalent bound — a stalled read raises `socket.timeout` on its own,
# without a separate timer thread standing over it.

_install_lock = threading.Lock()
_install_state: dict = {"state": "idle", "detail": "", "error": None,
                        "started_at": None, "finished_at": None}


def _report_install(snapshot: dict) -> None:
    """Mirror one record into the job registry. Never raises — same
    discipline as claude_install._report, and for the same reason: reporting
    must never be what breaks the install."""
    try:
        state = snapshot["state"]
        jobs.upsert({
            "id": JOB_ID,
            "title": "Installing the GitHub CLI",
            "kind": "task",
            "state": (jobs.RUNNING if state == "running"
                      else "error" if state == "error" else "done"),
            "detail": snapshot["detail"],
            "message": snapshot["error"] or "",
            "origin": "GitHub",
        # No repo root applies to an install (there is nothing to publish
        # yet), and there is no dedicated GitHub-settings tab to send this
        # to — /preferences is
        # already where the legacy `_account` sentinel in router.ts lands,
        # and it is the most defensible destination available, not one
        # validated against any live caller: an exhaustive grep of the
        # frontend found no UI that calls any /api/github/* route at all.
        }, page="/preferences", server=True)
    except Exception:  # noqa: BLE001 - reporting must never break the install
        logger.debug("could not report the gh install job")


def _publish_install(**fields) -> None:
    """Update the record and mirror it into the job registry. Never raises."""
    with _install_lock:
        _install_state.update(fields)
        snapshot = dict(_install_state)
    _report_install(snapshot)


def install_status() -> dict:
    """The record as the endpoint answers it. `error` is the download's own
    words where one is available — a 403 and a stalled TLS handshake are
    different documented problems with different fixes, and a generic message
    would leave the user exactly where they were."""
    with _install_lock:
        return dict(_install_state)


def install_running() -> bool:
    with _install_lock:
        return _install_state["state"] == "running"


def _run_install() -> None:
    """The worker body: resolve the version, download, unpack, re-probe.
    Never raises out of the thread — every exit is a `_publish_install` call,
    the same discipline claude_install._run follows for the same reason: an
    escape that skipped publishing a terminal state would wedge the record
    `running` forever.
    """
    try:
        os_kind = _target_os()
        arch = _target_arch(platform.machine())
        _publish_install(detail="Checking the latest release…")
        version = _fetch_latest_version()
        asset = _asset_name(os_kind, arch, version)
        url = _release_url(version, asset)
        member = _member_for(os_kind, arch, version)
        dest_path = os.path.join(install_dir(), _binary_name())

        _publish_install(detail=f"Downloading {asset}…")
        with tempfile.TemporaryDirectory(prefix="gh-install-") as tmp:
            archive_path = os.path.join(tmp, asset)
            _download(url, archive_path)
            _publish_install(detail="Unpacking…")
            _unpack(archive_path, member, dest_path)
    except InstallError as exc:
        _publish_install(state="error", finished_at=time.time(), error=str(exc))
        return
    except (OSError, urllib.error.URLError, zipfile.BadZipFile,
            tarfile.TarError, KeyError) as exc:
        # VERBATIM, same reasoning as claude_install's own catch: "the
        # download failed" throws away exactly the part ("403", "Errno 110:
        # Connection timed out") that tells the user what to try next.
        _publish_install(state="error", finished_at=time.time(),
                         error=f"the download failed: {exc}")
        return

    # THE RE-PROBE IS THE POINT — same argument as claude_install._run: a
    # forced re-measure finds the freshly installed binary (candidates()
    # derives this app's own entry from install_dir(), so it is already
    # first in the list with no PATH change or restart needed) and the
    # snapshot flips to found without the user doing anything else.
    fresh = None
    try:
        fresh = summary_refreshed()
    except Exception:  # noqa: BLE001 - a probe that failed is not a failed install
        logger.warning("gh install finished but the re-probe failed")

    # A download that unpacked cleanly and left nothing runnable behind is a
    # FAILURE however happy it looked a moment ago — reporting success and
    # leaving the "Publish to GitHub" surface still unable to find `gh` would
    # be the app telling the user two contradictory things in the same
    # breath.
    if fresh is not None and not fresh.get("found"):
        _publish_install(
            state="error", finished_at=time.time(),
            error="the download finished, but the GitHub CLI still cannot "
                  "be found on this machine")
        return
    _publish_install(
        state="done", finished_at=time.time(),
        detail=("gh " + ((fresh or {}).get("version") or "")).strip()
                if fresh else "Finished")


def install_start() -> dict:
    """Kick off the `gh` install and return the opening record.

    Refuses rather than queues — two installs writing the same file at once
    is not a race worth surviving, and the honest answer to "install again
    while an install is running" is that one already is.
    """
    with _install_lock:
        if _install_state["state"] == "running":
            raise InstallError("a GitHub CLI install is already running")

    # THE ACTUAL GUARD, and it has to be one operation — same reasoning as
    # claude_install.start: FastAPI runs POSTs on a threadpool, so two
    # concurrent requests could both pass the early check above before either
    # claims the slot. Re-testing state in the SAME critical section that
    # claims it is what makes "one at a time" true rather than likely.
    with _install_lock:
        if _install_state["state"] == "running":
            raise InstallError("a GitHub CLI install is already running")
        _install_state.update(state="running", detail="Starting…", error=None,
                              started_at=time.time(), finished_at=None)
        claimed = dict(_install_state)
    _report_install(claimed)  # mirrored to the job registry outside the lock

    # A CATCH-ALL AROUND THE WHOLE BODY. The slot is claimed now, so any
    # escape from `_run_install` that did not publish a terminal state would
    # leave the record `running` forever and refuse every later install.
    def _guarded() -> None:
        try:
            _run_install()
        except BaseException as exc:  # noqa: BLE001 - a stuck record is worse
            logger.exception("the gh install worker died")
            _publish_install(state="error", finished_at=time.time(),
                             error=f"the install stopped unexpectedly: {exc}")

    threading.Thread(target=_guarded, daemon=True, name="gh-install").start()
    return claimed


def install_reset() -> None:
    """Test seam — the record is module state and suites share a module."""
    with _install_lock:
        _install_state.update({"state": "idle", "detail": "", "error": None,
                               "started_at": None, "finished_at": None})


# --- creating the repo and pushing -------------------------------------------
#
# `gh repo create <name> --source <root> --remote origin --push --private|
# --public` does the whole job — create on github.com, wire the remote,
# push — in one `gh` invocation, so there is exactly one thing that can fail
# and exactly one place that reports it. Everything below is either a
# refusal that fires BEFORE that command is ever built (so a name from the
# page cannot inject an argument, and a repo this should not touch is never
# handed to `gh` at all) or the one-record state machine `install_start`
# above already established the shape for.
#
# Deliberately its own record, not a third `install_state` action: an
# install downloads a binary this app itself will run next, a publish
# creates and pushes to a repository the USER owns on github.com — different
# blast radius, different lifetime, and (per Fork 4 in the plan) a publish
# that is still running when the user closes the modal should not read as
# "the CLI needs reinstalling" if they reopen it.
#
# `root` ARRIVES FROM THE PAGE, exactly like `git_upstream.py`'s POST body
# does, so it gets the same treatment: resolved to a real work-tree root via
# `rev-parse --show-toplevel` and realpath'd on both sides, the way
# `templates/git/ops.py::_locate` and `git_upstream.py::repo_root` both do
# it (duplicated here rather than imported, for the same reason those two
# duplicate each other — see `git_upstream.py`'s module docstring — except
# this module has no template-exec constraint of its own to blame; it is
# duplicated because the two checks this needs, "does a HEAD exist" and
# "is there already a remote", are two two-line spawns, and importing
# `git_upstream` for them would pull in a fetch-throttle module built for an
# unrelated job).


class PublishError(RuntimeError):
    """A refusal with a sentence the modal can show as-is. `fix`: the screen
    that fixes its cause (fused_render/fixes.py), when the cause is one."""

    fix: Optional[str] = None

    def __init__(self, message: str = "", *, fix: Optional[str] = None):
        super().__init__(message)
        self.fix = fix


#: The job id in the shared registry — a `sys:` id, same convention as
#: `JOB_ID` above.
PUBLISH_JOB_ID = "sys:github-publish"

#: `gh repo create --push` also does the initial push, which — unlike the
#: local-only checks around it — is a real network call proportional to the
#: repository's size. Generous for the same reason `_DOWNLOAD_TIMEOUT_S` is:
#: a stalled push should fail loudly well inside a user's patience, not hang
#: the single-flight slot for the life of the process.
_PUBLISH_TIMEOUT_S = 300

#: Visibility has to be named by the caller — see the module docstring's
#: "no default" — so this is a lookup, not an if/else with a fallback
#: branch that could quietly stand in for a missing choice.
_VISIBILITY_FLAGS = {"private": "--private", "public": "--public"}


def _git_run(root: str, *args: str, timeout: float = 15.0):
    """One bounded, local, non-interactive git call against `root`; the
    completed process, or None when git itself could not be run.

    Same subprocess discipline as every other spawn in this package —
    absolute argv[0], close_fds=False, no cwd= — and the same
    `GIT_TERMINAL_PROMPT=0` non-interactive env `git_upstream.py` uses,
    for the same reason: `remote` and `rev-parse HEAD` never need a
    credential, but a misconfigured helper asking for one anyway must fail
    instead of hang.
    """
    from fused_render.shell import git_tools  # one resolver — see app_git._git_bin
    git_bin = git_tools.git_bin()
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "",
          "SSH_ASKPASS": ""}
    try:
        return subprocess.run(
            [git_bin, "-C", root, *args], capture_output=True, timeout=timeout,
            env=env, close_fds=False, text=True, encoding="utf-8", errors="replace",
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _resolve_repo_root(root: str) -> str:
    """The real, containment-checked work-tree root for a `root` string that
    arrived from the page, or a `PublishError` naming exactly why not.

    Mirrors `templates/git/ops.py::_locate`'s bootstrap call: `rev-parse
    --show-toplevel` from `root` itself (not some ancestor — the page always
    names the folder it has open, never a file inside it, so there is no
    is-it-a-file branch to carry here), realpath'd so a repo reached through
    a symlink (or macOS's /var -> /private/var) still matches.
    """
    if not root or not os.path.isabs(root):
        raise PublishError("no repository folder was given")
    if not os.path.isdir(root):
        raise PublishError(f"{root} does not exist")
    res = _git_run(root, "rev-parse", "--show-toplevel")
    top = (res.stdout or "").strip() if res is not None and res.returncode == 0 else ""
    if not top:
        raise PublishError(f"{root} is not inside a git repository")
    return os.path.realpath(top)


def _has_commits(root: str) -> bool:
    """Whether `root` has a HEAD to push — `rev-parse HEAD` is the same
    "does a commit exist" test `templates/git/log.py::_head` and
    `git_upstream.py` both use; a fresh `git init` with nothing committed
    exits 128 with no HEAD to name."""
    res = _git_run(root, "rev-parse", "--verify", "-q", "HEAD")
    return res is not None and res.returncode == 0


def _has_remote(root: str) -> bool:
    """Whether `root` already has ANY remote — not "one called origin"; see
    `templates/git/ops.py::_refuse_existing_remote` for why `remote_add`
    (and, here, `gh repo create --remote origin`) refuses outright rather
    than overwriting one."""
    res = _git_run(root, "remote")
    return bool(res is not None and res.returncode == 0 and res.stdout.strip())


def _validate_repo_name(name: str) -> str:
    """The name as `gh repo create`'s positional argument, or a refusal.

    A LEADING DASH IS REFUSED IN PYTHON, not left to `gh` to reject: `gh
    repo create` has no `--` terminator before its name positional (the
    same reason `templates/git/ops.py::_repo_name` refuses one before a
    branch name ever reaches `check-ref-format`), so a name starting with
    `-` would be read as an option rather than an argument. Nothing else
    about the string is restricted here — github.com's own repo-name rules
    (alnum, `.`, `-`, `_`) are `gh`'s to enforce and report on, since its
    error already says exactly what is wrong with a name.
    """
    name = (name or "").strip()
    if not name:
        raise PublishError("a repository name is required")
    if name.startswith("-"):
        raise PublishError("a repository name may not start with a dash")
    return name


_publish_lock = threading.Lock()
_publish_state: dict = {"state": "idle", "detail": "", "error": None,
                        "started_at": None, "finished_at": None, "root": ""}


def _report_publish(snapshot: dict) -> None:
    """Mirror one record into the job registry. Never raises — same
    discipline as `_report_install`, and for the same reason."""
    try:
        state = snapshot["state"]
        jobs.upsert({
            "id": PUBLISH_JOB_ID,
            "title": "Publishing to GitHub",
            "kind": "task",
            "state": (jobs.RUNNING if state == "running"
                      else "error" if state == "error" else "done"),
            "detail": snapshot["detail"],
            "message": snapshot["error"] or "",
            "origin": "GitHub",
        # This row's destination is the repository it publishes, not a page
        # — `_resolve_repo_root`'s own containment-checked, realpath'd root,
        # set once at claim time (below), never the raw string a page
        # happened to send. Canonical form: a page is compared against the
        # canonical spelling everywhere else it is stored or read.
        }, page=canonical_fs_path(snapshot.get("root") or ""), server=True)
    except Exception:  # noqa: BLE001 - reporting must never break the publish
        logger.debug("could not report the gh publish job")


def _set_publish(**fields) -> None:
    """Update the record and mirror it into the job registry. Never raises."""
    with _publish_lock:
        _publish_state.update(fields)
        snapshot = dict(_publish_state)
    _report_publish(snapshot)


def publish_status() -> dict:
    """The full record, `root` included. `error` is `gh`'s own words — a name
    collision and an org permission refusal are different, actionable
    problems, and a generic message would erase the difference.

    This is exactly what `GET /api/github/publish` answers with, `root`
    included: this is a local-first app, `GET /api/jobs` already hands every
    page the same repo root back as `page` on the published job's own row
    (`_report_publish` below), and `error` routinely carries `gh`'s stderr,
    which itself names the path — so withholding `root` from this one route
    while every other route on this origin already answers with filesystem
    paths protects nothing.
    """
    with _publish_lock:
        return dict(_publish_state)


def publish_running() -> bool:
    with _publish_lock:
        return _publish_state["state"] == "running"


def _spawn_gh_repo_create(cmd: list):
    """The one subprocess spawn `_run_publish` makes. Broken out to its own
    function rather than calling `subprocess.run` inline so a test can fake
    exactly this spawn (`monkeypatch.setattr(github_setup,
    "_spawn_gh_repo_create", ...)`) without ALSO faking the `git`
    pre-flight checks: `_has_commits`/`_has_remote` spawn through
    `_git_run`, a different function, so the two can never be confused for
    each other the way patching the shared `subprocess.run` name would
    confuse them."""
    # posix-spawn-exempt: cmd is an argv list assembled by the one caller,
    # `_run_publish`, as `[path, "repo", "create", name, "--source", root,
    # "--remote", "origin", "--push", _VISIBILITY_FLAGS[visibility]]` — a
    # literal list of strings, never a shell string, and it is `path`
    # (resolved from `github_setup.resolve()`) rather than a bare `"gh"`, so
    # it carries a directory and cannot fork. `SUBPROCESS_KWARGS` above
    # supplies `close_fds=False` unconditionally, and no `cwd=` is passed
    # anywhere in this module — `--source root` tells `gh` where to work
    # instead. The static sweep cannot see through this function boundary to
    # the caller's literal, which is the whole reason this indirection
    # exists (see the docstring above); this comment is the manual check
    # that boundary asks for.
    return subprocess.run(
        cmd, capture_output=True, timeout=_PUBLISH_TIMEOUT_S, **SUBPROCESS_KWARGS,
    )


def _run_publish(path: str, root: str, name: str, visibility: str,
                 app_dir: str | None = None) -> None:
    """The worker body: one `gh repo create --source --push`, its stderr
    kept verbatim on failure. Never raises out of the thread — every exit
    is a `_set_publish` call, same discipline as `_run_install`. `app_dir`
    is the folder the page has open (the app, which may be a subfolder of
    the repository `root`); its experts are packed before the push."""
    cmd = [path, "repo", "create", name, "--source", root, "--remote", "origin",
          "--push", _VISIBILITY_FLAGS[visibility]]
    _pack_experts(root, app_dir or root)
    try:
        res = _spawn_gh_repo_create(cmd)
    except subprocess.TimeoutExpired:
        _set_publish(state="error", finished_at=time.time(),
                     error="publishing did not finish in time")
        return
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        _set_publish(state="error", finished_at=time.time(),
                     error=f"could not run gh: {exc}")
        return
    if res.returncode != 0:
        # VERBATIM. "gh repo create failed" would throw away exactly the
        # part — a name already taken, no permission to create in an org —
        # that tells the user what to try next.
        message = (res.stderr or res.stdout or "").strip() or (
            f"gh repo create exited with status {res.returncode}")
        # The Share sheet's button: only when gh is KNOWN signed out
        # (`access_fix` never guesses from this stderr).
        _set_publish(state="error", finished_at=time.time(), error=message,
                     fix=access_fix())
        return
    url = ""
    for line in (res.stdout or "").splitlines():
        line = line.strip()
        if line:
            url = line  # the repo URL is the command's last line of output
    _after_publish(root)
    _set_publish(state="done", finished_at=time.time(), detail=url, error=None)


def _pack_experts(root: str, app_dir: str) -> None:
    """The app's own experts (experts/owned.py) packed into the APP folder
    `app_dir` and committed in the repository `root` before the first push
    (`ownsync.pack_experts`): the repository is what a GitHub link installs,
    so the packed files must be in its commits, not beside them. Never
    raises into the publish."""
    try:
        from fused_render.contrib import ownsync

        ownsync.pack_experts(root, app_dir=app_dir)
    except Exception:  # noqa: BLE001 - an expert must never fail a publish
        logger.exception("could not pack the experts of %s before publishing", root)


def _after_publish(root: str) -> None:
    """The repository now has a GitHub `origin`: rebind the contribution
    loop's record for the folder (docs/CONTRIB_LOOP.md §19.2) BEFORE the
    record says `done`, so the page's next read already sees the app on
    GitHub. Both doors land here — the Community tab's publish-github and
    the Git panel's own Publish to GitHub. Never raises into the publish:
    the repo is created and pushed whatever this does (`_kick` retries on
    the next sync)."""
    try:
        from fused_render.contrib import classify

        classify.rebind(root)
    except Exception:  # noqa: BLE001 - a rebind must never fail a publish
        logger.exception("could not rebind the contrib record of %s after publishing", root)


def publish_start(root: str, name: str, visibility: str) -> dict:
    """Kick off `gh repo create --source --push`, and return the opening
    record — or raise `PublishError` before anything is spawned.

    EVERY REFUSAL BELOW RUNS BEFORE THE SLOT IS CLAIMED: one with no commits, or one that already has a remote is a
    refusal about the REPOSITORY, not about whether a publish happens to be
    running right now, so none of them should have to wait behind — or be
    confused with — the single-flight check.

    Refuses rather than queues, like `install_start`/`github_login.start`:
    two `gh repo create` calls racing each other (whether for the same
    repository or two different ones) is not a race worth surviving, and
    the honest answer to "publish again while a publish is running" is that
    one already is.
    """
    from fused_render import fixes
    from fused_render.shell import git_tools

    path, _source = resolve()
    if not path or not executable(path):
        raise PublishError("there is no GitHub CLI on this machine to publish with",
                           fix=fixes.GITHUB)
    # Before `_resolve_repo_root`: on a Mac without the Command Line Tools its
    # `rev-parse` runs the xcode-select shim, fails, and the refusal read
    # "<root> is not inside a git repository" — true of no repository, and
    # the real cause (no git) was nowhere on screen.
    try:
        git_tools.require()
    except git_tools.GitMissing as exc:
        raise PublishError(str(exc), fix=fixes.GIT) from None

    real_root = _resolve_repo_root(root)
    # The folder the page has open is the app; the repository may be an
    # ancestor of it. Its experts are packed there (`_pack_experts`).
    app_dir = os.path.realpath(root)
    if visibility not in _VISIBILITY_FLAGS:
        raise PublishError("a repository visibility (private or public) is required")
    repo_name = _validate_repo_name(name)
    if not _has_commits(real_root):
        raise PublishError(
            "this repository has no commits yet — make the first commit "
            "before publishing")
    if _has_remote(real_root):
        raise PublishError("this repository already has a remote")

    # THE ACTUAL GUARD, in one critical section — same reasoning as
    # `install_start`: FastAPI runs POSTs on a threadpool, so two concurrent
    # requests could both pass an early, unlocked check before either claims
    # the slot.
    with _publish_lock:
        if _publish_state["state"] == "running":
            raise PublishError("a GitHub publish is already running")
        _publish_state.update(
            state="running", detail=f"Creating {repo_name}…", error=None,
            fix=None, started_at=time.time(), finished_at=None, root=real_root)
        claimed = dict(_publish_state)
    _report_publish(claimed)  # mirrored to the job registry outside the lock

    # A CATCH-ALL AROUND THE WHOLE BODY. The slot is claimed now, so any
    # escape from `_run_publish` that did not publish a terminal state would
    # leave the record `running` forever and refuse every later publish.
    def _guarded() -> None:
        try:
            _run_publish(path, real_root, repo_name, visibility, app_dir=app_dir)
        except BaseException as exc:  # noqa: BLE001 - a stuck record is worse
            logger.exception("the gh publish worker died")
            _set_publish(state="error", finished_at=time.time(),
                         error=f"the publish stopped unexpectedly: {exc}")

    threading.Thread(target=_guarded, daemon=True, name="gh-publish").start()
    return claimed


def publish_reset() -> None:
    """Test seam — the record is module state and suites share a module."""
    with _publish_lock:
        _publish_state.update({"state": "idle", "detail": "", "error": None, "fix": None,
                               "started_at": None, "finished_at": None,
                               "root": ""})
