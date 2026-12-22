"""The Chromium (CEF) engine for the macOS app windows.

The desktop app's windows are `WKWebView`s (`mac_window.py`). With the
``chromium_windows_enabled`` preference on (the default), a NEW app window is
hosted by Chromium instead — the same NSWindow, main menu, Dock icon and
shortcuts, only the view inside changes. The dock, launcher, pinned popover
and recording pill stay on WebKit regardless.

The engine ships inside the DMG (D1415): `scripts/build_dmg.sh` builds it
from `native/` (CMake + the CEF binary distribution the manifest pins) and
seats it at `<App>.app/Contents/Frameworks/FusedChromium/`, with its
`engine.json` at `Contents/Resources/chromium-engine.json`. The one other
source is the engine store (D1762, `engines` / `engine_fetch`, off by
default): the engine the manifest picks for this macOS version, fetched once
into `<base home>/chromium/engines/` when the app carries none that suits
the Mac; `current()` says which is in use. A host outside the bundle (a dev checkout) points
``FUSED_RENDER_CHROMIUM_ENGINE_DIR`` at a `native/build.sh` output and gets
the same thing.

Layout:
* this module (OS-neutral, stdlib only): where the engine is, whether it is
  there, and the one rule for which engine a new window gets — unit-tested
  on every OS;
* `mac.py` (macOS only, PyObjC): loads the framework and makes the views
  `mac_window.py` puts in its windows;
* `native/`: the ObjC++ framework source and its build script.
"""
from __future__ import annotations

import json
import logging
import os
import platform
import re
import sys

logger = logging.getLogger(__name__)

#: What the engine is built against: `cef_version` and the CDN's SHA-1 of
#: the CEF tarball per arch (`native/build.sh` verifies its download against
#: it). The app's own version is the engine's version.
MANIFEST_PATH = os.path.join(os.path.dirname(__file__), "manifest.json")

#: Written by the build script beside the framework; `status` reads it so a
#: tree built for another arch or CEF is never dlopen'd.
ENGINE_INFO = "engine.json"

#: Wrapper framework bundle name inside the engine dir.
FRAMEWORK_NAME = "FusedChromium.framework"

#: Where build_dmg.sh seats the engine inside the app bundle. A plain
#: subdirectory of Contents/Frameworks holding the two frameworks and the
#: five helpers — `native/build.sh`'s own output layout, which is what
#: `FRChromiumEngine` opens. Strict codesign accepts nested bundles in such a
#: subdirectory but NOT plain files beside them (Developer ID sealing of the
#: app failed on a marker file: "code object is not signed at all",
#: 2026-10-22), so `engine.json` lives at `BUNDLED_INFO` instead.
BUNDLED_SUBDIR = os.path.join("Contents", "Frameworks", "FusedChromium")
BUNDLED_INFO = os.path.join("Contents", "Resources", "chromium-engine.json")

# `status()["state"]` is one of these.
UNSUPPORTED = "unsupported"    # not macOS
MISSING = "missing"            # macOS, but this host carries no engine
READY = "ready"                # on disk and describes this arch + CEF


def _read_manifest() -> dict:
    with open(MANIFEST_PATH, encoding="utf-8") as f:
        return json.load(f)


def cef_version() -> str:
    return str(_read_manifest()["cef_version"])


def host_arch(machine: str | None = None) -> str:
    """``arm64`` or ``x86_64`` for this machine (the manifest's keys)."""
    m = (machine if machine is not None else platform.machine()).lower()
    if m in ("arm64", "aarch64"):
        return "arm64"
    if m in ("x86_64", "amd64"):
        return "x86_64"
    return m


def platform_supported(system: str | None = None) -> bool:
    """Only macOS hosts the engine: Linux windows are WebKitGTK from the
    distro (D1314), iOS allows WebKit alone, Windows has no native windows."""
    return (system or sys.platform) == "darwin"


def bundled_dir() -> str | None:
    """Where an engine that came WITH this host is: ``FUSED_RENDER_CHROMIUM_
    ENGINE_DIR`` (a dev checkout at a `native/build.sh` output), else the app
    bundle's `BUNDLED_SUBDIR` (py2app's anatomy, `app.bundle_path`:
    `sys.executable` is `<App>.app/Contents/MacOS/python`), else None."""
    override = os.environ.get("FUSED_RENDER_CHROMIUM_ENGINE_DIR")
    if override:
        return override
    if getattr(sys, "frozen", None) != "macosx_app":
        return None
    contents = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
    return os.path.join(os.path.dirname(contents), BUNDLED_SUBDIR)


def bundled_min_macos() -> str | None:
    """The oldest macOS the bundled engine loads on (the manifest's
    ``min_macos``, CEF's deployment target), or None when the manifest says
    nothing (no gate: the framework's load decides)."""
    v = _read_manifest().get("min_macos")
    return str(v) if v else None


def _usable(d: str | None, cef: str, arch: str | None) -> str | None:
    """Why the engine at ``d`` cannot be used for ``cef`` / ``arch``; None
    when it can."""
    if not d or not os.path.isdir(os.path.join(d, FRAMEWORK_NAME)):
        return "engine not on disk"
    try:
        check_engine_info(info_path(d), arch, cef)
    except ValueError as exc:
        return str(exc)
    return None


def current(arch: str | None = None, mac_version: str | None = None) -> dict:
    """The engine this process would load, and where it comes from (D1762):

    * ``override`` — ``FUSED_RENDER_CHROMIUM_ENGINE_DIR``, always;
    * ``bundled`` — the app's own copy, when it is there and suits this Mac
      (the manifest's ``min_macos``); it wins;
    * ``store`` — the engine store's copy of the manifest entry chosen for
      this Mac (`engines.choose_engine`), with the download preference on;
    * otherwise the bundled path as before (`is_ready` then says no), with
      ``reason`` when the bundled engine is there but too new for this Mac.

    ``{"path", "cef_version", "source"[, "reason"]}``; reads only small files."""
    from fused_render.chromium import engines

    override = os.environ.get("FUSED_RENDER_CHROMIUM_ENGINE_DIR")
    if override:
        return {"path": override, "cef_version": cef_version(), "source": "override"}
    b = bundled_dir()
    version = engines.mac_version() if mac_version is None else mac_version
    floor = bundled_min_macos()
    os_ok = engines.suits_macos({"min_macos": floor}, version)
    if b and os_ok and _usable(b, cef_version(), arch) is None:
        return {"path": b, "cef_version": cef_version(), "source": "bundled"}
    store = engines.store_engine()
    if store is not None:
        d, entry = store
        if _usable(d, entry["cef_version"], arch) is None:
            return {"path": d, "cef_version": entry["cef_version"], "source": "store"}
    out = {"path": b, "cef_version": cef_version(), "source": "bundled" if b else None}
    if b and not os_ok:
        out["reason"] = f"needs macOS {floor}"
    return out


def engine_dir() -> str | None:
    """Where this process's engine is (`current`): the dev override, the app
    bundle's copy, or the engine store's (D1762); None for a host without
    any."""
    return current()["path"]


def framework_path() -> str | None:
    d = engine_dir()
    return os.path.join(d, FRAMEWORK_NAME) if d else None


def profile_dir() -> str:
    """Chromium's profile (cookies, local storage): ``<base home>/chromium/
    profile`` — the base (unnested) home, so every branch install shares it
    the way they share the WKWebView store."""
    from fused_render.shell.storage import base_home_dir

    return os.path.join(base_home_dir(), "chromium", "profile")


#: A browser profile's id (D1741 / SPEC BT-15): it becomes a path part, so
#: it is checked everywhere one enters.
PROFILE_ID_RE = re.compile(r"bp_[0-9a-f]{12}")
#: A profile's engine store is ``<profile_dir()>/<PROFILE_STORE_PREFIX><id>``.
PROFILE_STORE_PREFIX = "tab-"


def valid_profile_id(profile_id) -> bool:
    return isinstance(profile_id, str) and bool(PROFILE_ID_RE.fullmatch(profile_id))


def profile_engine_dir(profile_id: str) -> str:
    """Where browser profile ``profile_id`` keeps its cookies and site data:
    ``<profile_dir()>/tab-<id>``, a DIRECT child of the engine's
    root_cache_path (CEF refuses a store anywhere else) and never inside the
    workspace. ValueError for anything but a valid id."""
    if not valid_profile_id(profile_id):
        raise ValueError(f"not a browser profile id: {profile_id!r}")
    return os.path.join(profile_dir(), PROFILE_STORE_PREFIX + profile_id)


def profile_store(profile_id) -> str | None:
    """The engine store a browser tab of profile ``profile_id`` uses: an
    absolute folder, or None for the global store (the app's own). ``None``
    in = the default profile.

    The profiles module (`fused_render.shell.browser_profiles.engine_store`)
    decides when it is there — it knows the default profile and whether the
    feature is on. Without it: an id has its own store, None the global
    one. An invalid id is a ValueError: it never reaches a path,
    and a tab that asked for one gets no view rather than another store."""
    if profile_id is not None and not valid_profile_id(profile_id):
        raise ValueError(f"not a browser profile id: {profile_id!r}")
    try:
        from fused_render.shell import browser_profiles
    except ImportError:
        browser_profiles = None
    resolve = getattr(browser_profiles, "engine_store", None)
    if resolve is not None:
        store = resolve(profile_id)
        return os.path.abspath(store) if store else None
    return profile_engine_dir(profile_id) if profile_id is not None else None


def info_path(d: str) -> str:
    """The `engine.json` describing the engine at ``d``: inside it (a build
    output) or, for the app bundle's copy, `BUNDLED_INFO` two levels up."""
    inside = os.path.join(d, ENGINE_INFO)
    if os.path.isfile(inside):
        return inside
    contents = os.path.dirname(os.path.dirname(d))
    return os.path.join(os.path.dirname(contents), BUNDLED_INFO)


def check_engine_info(path: str, arch: str | None = None, cef: str | None = None) -> dict:
    """`engine.json` must name this arch and the manifest's CEF: the build
    script writes it, so a tree from another build is caught before load."""
    try:
        with open(path, encoding="utf-8") as f:
            info = json.load(f)
    except (OSError, ValueError) as exc:
        raise ValueError(f"engine has no readable {ENGINE_INFO}: {exc}") from exc
    for key, want in (("cef_version", cef or cef_version()), ("arch", arch or host_arch())):
        if str(info.get(key)) != want:
            raise ValueError(f"engine {key} is {info.get(key)!r}, this build wants {want!r}")
    return info


def is_ready(arch: str | None = None) -> bool:
    c = current(arch)
    if c.get("reason"):
        return False
    why = _usable(c["path"], c["cef_version"], arch)
    if why is None:
        return True
    if c["path"] and why != "engine not on disk":
        logger.warning("chromium engine at %s unusable: %s", c["path"], why)
    return False


def status(arch: str | None = None, system: str | None = None,
           mac_version: str | None = None) -> dict:
    """What the Preferences row shows and what `mac_window` consults. Pure
    reads. A bundled engine too new for this Mac, with no engine for it in
    the store, is `UNSUPPORTED` with a ``reason`` (D1762); an engine from the
    store says ``source: "store"``."""
    if not platform_supported(system):
        return {"state": UNSUPPORTED, "cef_version": None, "path": None}
    c = current(arch, mac_version)
    if c.get("reason"):
        from fused_render.chromium import engines

        if not (engines.enabled() and engines.downloadable(engines.chosen(mac_version, arch))):
            return {"state": UNSUPPORTED, "cef_version": None, "path": None, "reason": c["reason"]}
        return {"state": MISSING, "cef_version": None, "path": None}
    d = c["path"]
    ready = _usable(d, c["cef_version"], arch) is None
    out = {"state": READY if ready else MISSING,
           "cef_version": c["cef_version"] if ready else None,
           "path": d}
    if ready and c["source"] == "store":
        out["source"] = "store"
    return out


def engine_for_new_window(pref_enabled: bool, state: str, loadable: bool) -> str:
    """Which engine the NEXT app window gets: ``"chromium"`` only when the
    preference is on, the engine is on disk AND the framework loaded into
    this process (`mac.available()`); anything short of that is
    ``"webkit"`` — never a blank window. Pure, so the rule is tested on
    every OS."""
    if pref_enabled and state == READY and loadable:
        return "chromium"
    return "webkit"
