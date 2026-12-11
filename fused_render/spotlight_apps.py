"""Fused apps in macOS Spotlight: one small launcher bundle per installed app.

Every app folder inside ``~/Fused/app`` (``appfile.install_dir()``) gets a
bundle in ``~/Applications/Fused Apps/<Title>.app``. Spotlight indexes
``~/Applications`` as applications, so ⌘Space ranks an app by its title like
any other application; Launchpad, the Dock (drag one in) and launchers such as
Raycast or Alfred pick the same bundles up. ONLY ``~/Fused/app`` (owner,
2026-12-03): linked folders, apps elsewhere in the workspace, bots and canvases
get no bundle.

A bundle is three files::

    <Title>.app/Contents/Info.plist     LSUIElement (no Dock bounce), our keys
    <Title>.app/Contents/MacOS/launch   /bin/sh: open -b <our bundle id> <folder>
    <Title>.app/Contents/Resources/app.icns   the app's icon on a white tile

The script hands the app FOLDER to this app through LaunchServices, which
launches it when it is not running and delivers the folder to
``application:openFiles:``; app.py routes a folder that ``app_folder_for``
accepts to the app's own window instead of the explorer. No URL scheme payload
is involved, so nothing new is reachable from a web page (the ``open`` deep
links all end on an install page, PR #1680). Shell scripts need no code
signature (only Mach-O does on Apple Silicon) and a locally written file
carries no quarantine flag, so Gatekeeper never asks.

``reconcile`` is the one writer and is idempotent: it lists the apps, writes a
bundle that is missing or whose inputs changed (``FusedRenderShimHash``),
removes one whose app is gone or renamed, and never touches a bundle that lacks
``FusedRenderAppPath`` (anything a person put in the folder). A worker thread
runs it at startup and then every ``POLL_S`` — apps appear in ``~/Fused/app``
from installs, Claude sessions and bots, and listing them costs ~10 ms, so a
poll beats hooking every writer. ``kick`` runs it now (the preference switch).

Only the packaged RELEASE app runs it (``available``): a branch build's bundle
id carries a suffix and a dev server is not a bundle, and two writers would
fight over one folder. ``FUSED_RENDER_SPOTLIGHT_APPS=1`` forces it on for a dev
run or a branch build (a branch build's launchers open that build; a dev
server's open the installed release app). The preference
``spotlight_apps_enabled`` (an Experimental flag, default off) turned off
removes every bundle.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading

from fused_render import _platform
from fused_render import _flavor

logger = logging.getLogger(__name__)

FOLDER_NAME = "Fused Apps"
# Our keys in a bundle's Info.plist: the app folder it opens, and the hash of
# every input it was written from (a change rewrites it).
PATH_KEY = "FusedRenderAppPath"
HASH_KEY = "FusedRenderShimHash"
# Bumped when the bundle layout changes, so every bundle is rewritten once.
SHIM_VERSION = 1
POLL_S = 30.0

_LSREGISTER = ("/System/Library/Frameworks/CoreServices.framework/Frameworks/"
               "LaunchServices.framework/Support/lsregister")

_lock = threading.Lock()
_wake = threading.Event()
_thread: threading.Thread | None = None


def shims_dir() -> str:
    return os.path.join(os.path.expanduser("~/Applications"), FOLDER_NAME)


def apps_root() -> str:
    from fused_render.appfile import install_dir

    return install_dir()


def target_bundle_id() -> str:
    """The bundle id a launcher opens: the release app's. Under the env
    override in a branch build (``io.fused.render.<branch>``), that build's
    own id, so the branch can be tried end to end before it ships."""
    release = _flavor.bundle_id()
    if os.environ.get("FUSED_RENDER_SPOTLIGHT_APPS") == "1":
        running_id = _running_bundle_id()
        if running_id and running_id.startswith(release + "."):
            return running_id
    return release


def _running_bundle_id() -> str | None:
    try:
        from Foundation import NSBundle

        bid = NSBundle.mainBundle().bundleIdentifier()
        return str(bid) if bid else None
    except Exception:  # noqa: BLE001
        return None


def available() -> bool:
    """Whether THIS process may own the bundles: the packaged release app on
    macOS, or a dev run with the env override."""
    if sys.platform != "darwin":
        return False
    if os.environ.get("FUSED_RENDER_SPOTLIGHT_APPS") == "1":
        return True
    return _running_bundle_id() == target_bundle_id()


def enabled() -> bool:
    from fused_render.shell.prefs import spotlight_apps_enabled

    return spotlight_apps_enabled()


def running() -> bool:
    return _thread is not None and _thread.is_alive()


def _inside(path: str, root: str) -> bool:
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path != root and path.startswith(root.rstrip(os.sep) + os.sep)


def app_folder_for(path: str) -> str | None:
    """`path` as an app folder inside ``~/Fused/app`` (realpath), else None.
    What app.py's open-files handler asks before opening the app."""
    try:
        from fused_render.app_listing import app_entry

        if not os.path.isdir(path) or not _inside(path, apps_root()):
            return None
        return os.path.realpath(path) if app_entry(path) else None
    except OSError:
        return None


def installed_apps() -> list[dict]:
    """The apps that get a bundle: listed apps whose folder is inside
    ``~/Fused/app``, minus hidden ones."""
    from fused_render import app_hidden, app_listing

    root = apps_root()
    rows = app_listing.workspace_apps(root)
    rows = app_hidden.drop_hidden(rows)
    return [r for r in rows if r.get("entry") and _inside(r["path"], root)]


# ---- names -------------------------------------------------------------------

_BAD_CHARS = re.compile(r"[/:\x00-\x1f]")


def _clean(name: str) -> str:
    name = _BAD_CHARS.sub(" ", name or "").strip().strip(".")
    name = re.sub(r"\s+", " ", name)
    return name[:80].strip() or "Fused App"


def plan(apps: list[dict], reserved=()) -> dict[str, dict]:
    """``{app path: spec}`` with a unique bundle file name per app. A title two
    apps share gets the folder name added, then a number. ``reserved``: names
    (without ``.app``) already used by bundles that are not ours."""
    specs: dict[str, dict] = {}
    taken: set[str] = {n.lower() for n in reserved}
    for a in sorted(apps, key=lambda r: r["path"]):
        title = _clean(a.get("title") or a.get("name") or os.path.basename(a["path"]))
        candidates = [title, _clean(f"{title} ({os.path.basename(a['path'])})")]
        candidates += [f"{candidates[1]} {n}" for n in range(2, 100)]
        file_name = next(c for c in candidates if c.lower() not in taken)
        taken.add(file_name.lower())
        spec = {
            "title": title,
            "file": file_name + ".app",
            "path": a["path"],
            "icon": a.get("icon"),
            "icon_mtime": a.get("icon_mtime"),
            "target": target_bundle_id(),
            "v": SHIM_VERSION,
        }
        spec["hash"] = hashlib.sha256(
            json.dumps(spec, sort_keys=True, default=str).encode()).hexdigest()[:16]
        specs[a["path"]] = spec
    return specs


# ---- one bundle ----------------------------------------------------------------

def _script(spec: dict) -> str:
    app, target = shlex.quote(spec["path"]), shlex.quote(spec["target"])
    return (
        "#!/bin/sh\n"
        "# Written by Fused Render; rewritten whenever the app changes.\n"
        f"APP={app}\n"
        'if [ -d "$APP" ]; then\n'
        f'  exec /usr/bin/open -b {target} "$APP"\n'
        "fi\n"
        f"exec /usr/bin/open -b {target}\n"
    )


def _plist(spec: dict, has_icon: bool) -> dict:
    digest = hashlib.sha256(spec["path"].encode()).hexdigest()[:12]
    info = {
        "CFBundleIdentifier": f"{spec['target']}.app.{digest}",
        "CFBundleName": spec["title"][:15],
        "CFBundleDisplayName": spec["title"],
        "CFBundleExecutable": "launch",
        "CFBundlePackageType": "APPL",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleShortVersionString": "1.0",
        "CFBundleVersion": "1",
        "LSUIElement": True,
        "LSApplicationCategoryType": "public.app-category.productivity",
        PATH_KEY: spec["path"],
        HASH_KEY: spec["hash"],
    }
    if has_icon:
        info["CFBundleIconFile"] = "app.icns"
    return info


def _render_tile(src: str | None, px: int):
    """A ``px``-square PNG (NSData): ``src`` centred on a white macOS-grid tile,
    or None when AppKit cannot load the image."""
    from AppKit import (
        NSBezierPath,
        NSBitmapImageFileTypePNG,
        NSBitmapImageRep,
        NSColor,
        NSCompositingOperationSourceOver,
        NSDeviceRGBColorSpace,
        NSGraphicsContext,
        NSImage,
        NSMakeRect,
        NSZeroRect,
    )

    image = NSImage.alloc().initWithContentsOfFile_(src) if src else None
    if image is None:
        return None
    rep = NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(  # noqa: E501
        None, px, px, 8, 4, True, False, NSDeviceRGBColorSpace, 0, 0)
    ctx = NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep)
    NSGraphicsContext.saveGraphicsState()
    try:
        NSGraphicsContext.setCurrentContext_(ctx)
        # Apple's icon grid: an 824/1024 tile with a ~22% corner radius.
        margin = px * 100 / 1024
        side = px - 2 * margin
        tile = NSBezierPath.bezierPathWithRoundedRect_xRadius_yRadius_(
            NSMakeRect(margin, margin, side, side), side * 0.225, side * 0.225)
        NSColor.whiteColor().setFill()
        tile.fill()
        NSColor.colorWithWhite_alpha_(0.0, 0.12).setStroke()
        tile.setLineWidth_(max(1.0, px / 512))
        tile.stroke()
        glyph = side * 0.62
        offset = (px - glyph) / 2
        image.drawInRect_fromRect_operation_fraction_(
            NSMakeRect(offset, offset, glyph, glyph), NSZeroRect,
            NSCompositingOperationSourceOver, 1.0)
        ctx.flushGraphics()
    finally:
        NSGraphicsContext.restoreGraphicsState()
    return rep.representationUsingType_properties_(NSBitmapImageFileTypePNG, {})


def _write_icns(src: str | None, dest: str) -> bool:
    """The app's icon as ``dest`` (.icns), or this app's own icon when the app
    has none or it cannot be drawn. False when neither is possible."""
    try:
        if src and os.path.isfile(src):
            with tempfile.TemporaryDirectory() as tmp:
                iconset = os.path.join(tmp, "app.iconset")
                os.mkdir(iconset)
                import objc

                for base in (16, 32, 128, 256, 512):
                    for scale in (1, 2):
                        # The sync thread has no autorelease pool of its own:
                        # without one per tile every bitmap leaks (~400 MB per
                        # full pass over 71 apps, measured).
                        with objc.autorelease_pool():
                            data = _render_tile(src, base * scale)
                            if data is None:
                                raise ValueError(f"cannot load {src}")
                            suffix = "" if scale == 1 else "@2x"
                            data.writeToFile_atomically_(
                                os.path.join(iconset, f"icon_{base}x{base}{suffix}.png"), True)
                subprocess.run(["/usr/bin/iconutil", "-c", "icns", iconset, "-o", dest],
                               check=True, capture_output=True, timeout=30)
                return True
    except Exception:  # noqa: BLE001 — fall back to our own icon
        logger.debug("app icon render failed for %s", src, exc_info=True)
    own = _own_icns()
    if own:
        shutil.copyfile(own, dest)
        return True
    return False


def _own_icns() -> str | None:
    """The icon of the app the launchers open (found through LaunchServices,
    so a dev run gets the installed app's), else this process's own."""
    import objc

    with objc.autorelease_pool():
        return _own_icns_unpooled()


def _own_icns_unpooled() -> str | None:
    try:
        from AppKit import NSWorkspace
        from Foundation import NSBundle

        url = NSWorkspace.sharedWorkspace().URLForApplicationWithBundleIdentifier_(
            target_bundle_id())
        bundle = NSBundle.bundleWithURL_(url) if url is not None else None
        bundle = bundle or NSBundle.mainBundle()
        name = bundle.objectForInfoDictionaryKey_("CFBundleIconFile")
        if not name:
            return None
        name = str(name)
        path = os.path.join(str(bundle.resourcePath()),
                            name if name.endswith(".icns") else name + ".icns")
        return path if os.path.isfile(path) else None
    except Exception:  # noqa: BLE001
        return None


def _lsregister(*args: str) -> None:
    try:
        subprocess.run([_LSREGISTER, *args], capture_output=True, timeout=30, check=False)
    except Exception:  # noqa: BLE001 — Spotlight still finds it from FSEvents
        logger.debug("lsregister %s failed", args, exc_info=True)


def write_bundle(spec: dict, folder: str) -> str:
    """Write one launcher bundle into ``folder`` and return its path. Built
    under a dot-name (Spotlight skips it) and renamed into place."""
    dest = os.path.join(folder, spec["file"])
    tmp = tempfile.mkdtemp(prefix=".building-", suffix=".app", dir=folder)
    try:
        contents = os.path.join(tmp, "Contents")
        os.makedirs(os.path.join(contents, "MacOS"))
        os.makedirs(os.path.join(contents, "Resources"))
        has_icon = _write_icns(spec.get("icon"),
                               os.path.join(contents, "Resources", "app.icns"))
        with open(os.path.join(contents, "Info.plist"), "wb") as f:
            plistlib.dump(_plist(spec, has_icon), f)
        launch = os.path.join(contents, "MacOS", "launch")
        with open(launch, "w", encoding="utf-8") as f:
            f.write(_script(spec))
        os.chmod(launch, 0o755)
        os.chmod(tmp, 0o755)
        if os.path.lexists(dest):  # our own older bundle under this name
            _remove(dest)
        _platform.rename(tmp, dest)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    _lsregister("-f", dest)
    return dest


def _remove(bundle: str) -> None:
    _lsregister("-u", bundle)
    shutil.rmtree(bundle, ignore_errors=True)


def _scan(folder: str) -> tuple[dict[str, tuple[str, str]], set[str]]:
    """``({app path: (bundle path, hash)}, foreign names)``: every bundle we
    wrote, and the names of everything else in the folder (never touched,
    never written over)."""
    out: dict[str, tuple[str, str]] = {}
    foreign: set[str] = set()
    try:
        names = os.listdir(folder)
    except OSError:
        return out, foreign
    for name in names:
        bundle = os.path.join(folder, name)
        if name.startswith(".building-"):
            shutil.rmtree(bundle, ignore_errors=True)  # a write that died midway
            continue
        stem = name.removesuffix(".app")
        try:
            with open(os.path.join(bundle, "Contents", "Info.plist"), "rb") as f:
                info = plistlib.load(f)
        except (OSError, plistlib.InvalidFileException, ValueError):
            info = {}
        path = info.get(PATH_KEY) if name.endswith(".app") else None
        if not isinstance(path, str):
            foreign.add(stem)  # not ours: never touched
            continue
        if path in out:  # a duplicate for one app: keep one
            _remove(bundle)
            continue
        out[path] = (bundle, str(info.get(HASH_KEY) or ""))
    return out, foreign


# ---- the sync ----------------------------------------------------------------

def reconcile() -> dict:
    """Make ``~/Applications/Fused Apps`` match ``~/Fused/app``. Returns counts."""
    with _lock:
        folder = shims_dir()
        have, foreign = _scan(folder)
        if not enabled():
            for bundle, _ in have.values():
                _remove(bundle)
            try:
                os.rmdir(folder)  # only when nothing else is in it
            except OSError:
                pass
            return {"written": 0, "removed": len(have), "kept": 0}
        want = plan(installed_apps(), reserved=foreign)
        removed = written = 0
        for path, (bundle, digest) in have.items():
            spec = want.get(path)
            if spec is None or os.path.basename(bundle) != spec["file"]:
                _remove(bundle)
                removed += 1
        os.makedirs(folder, exist_ok=True)
        for path, spec in want.items():
            current = have.get(path)
            if (current and current[1] == spec["hash"]
                    and os.path.basename(current[0]) == spec["file"]):
                continue
            try:
                write_bundle(spec, folder)
                written += 1
            except Exception:  # noqa: BLE001 — one bad app never stops the rest
                logger.warning("could not write the Spotlight launcher for %s", path,
                               exc_info=True)
        if written or removed:
            logger.info("spotlight launchers: %d written, %d removed, %d apps",
                        written, removed, len(want))
        return {"written": written, "removed": removed, "kept": len(want) - written}


def _loop() -> None:
    while True:
        try:
            reconcile()
        except Exception:  # noqa: BLE001 — the loop outlives any one bad pass
            logger.warning("spotlight launcher sync failed", exc_info=True)
        _wake.wait(POLL_S)
        _wake.clear()


def start() -> bool:
    """Start the sync thread once, when this process owns the bundles."""
    global _thread
    if running() or not available():
        return running()
    _thread = threading.Thread(target=_loop, daemon=True, name="fused-spotlight-apps")
    _thread.start()
    return True


def kick() -> None:
    """Sync now rather than at the next poll (the preference switch)."""
    _wake.set()
