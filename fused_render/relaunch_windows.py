"""The native windows an in-app restart carries over to its successor.

`fused-render://relaunch` quits this process and a detached shell `open`s the
bundle again with `fused-render://launch`, which by design opens NO window
(D128 — it was made for a browser tab that survives the restart). With native
windows on, every window is closed on the way out, so the successor boots with
nothing on screen and the user has to click the app again.

So the dying instance writes down what was open (`write_snapshot`, BEFORE the
windows are closed) and the successor reads it once it is serving
(`take_snapshot`) and opens the same things again. Pure and platform-neutral —
no AppKit, no app.py import — so the string handling is testable on every CI
lane; the AppKit half lives in mac_window.py / app.py.

The file stores a PATH + QUERY, never an origin: the successor may bind a
different port than this process did.
"""
from __future__ import annotations

import json
import logging
import os
import time
from urllib.parse import urlsplit

from fused_render import _platform

logger = logging.getLogger("fused_render")

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def targets_from_urls(urls, port: int) -> list[str]:
    """Origin-free ``/path?query#fragment`` for each of OUR pages in ``urls``,
    in order. Anything else (about:blank, an external page, another local
    server) is not ours to reopen and is dropped."""
    out: list[str] = []
    for url in urls:
        if not isinstance(url, str):
            continue
        try:
            parts = urlsplit(url)
            host, url_port = parts.hostname, parts.port
        except ValueError:
            continue
        if parts.scheme != "http" or host not in _LOOPBACK_HOSTS or url_port != port:
            continue
        target = parts.path or "/"
        if parts.query:
            target += "?" + parts.query
        if parts.fragment:
            target += "#" + parts.fragment
        out.append(target)
    return out


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def write_snapshot(path: str, targets: list[str], *, pid: int | None = None,
                   now: float | None = None) -> bool:
    """Record ``targets`` for the successor. An empty list records nothing and
    clears any earlier file, so a restart from a browser tab (or with native
    windows off) leaves the successor's behaviour exactly as it was. Never
    raises; True only if a file was written."""
    if not targets:
        _remove(path)
        return False
    payload = {
        "pid": os.getpid() if pid is None else pid,
        "at": time.time() if now is None else now,
        "windows": list(targets),
    }
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        _platform.replace(tmp, path)
    except OSError:
        logger.warning("could not record the open windows for the successor",
                       exc_info=True)
        _remove(tmp)
        return False
    return True


def discard_snapshot(path: str) -> None:
    _remove(path)


# What a restored window shows from the instant it opens until the new server
# answers. Static and self-contained (no script, no request): the server it
# would fetch from is exactly what is not up yet. Colours are the shell's own
# tokens (`--bg` in frontend/src/styles/tokens.css; mac_window.TITLEBAR_BG), so
# the window chrome and the page read as one surface, and it follows the OS
# light/dark like the titlebar does.
RESTARTING_HTML = (
    "<!doctype html><html><head><meta charset=utf-8>"
    "<meta name=color-scheme content='dark light'>"
    "<title>Restarting\u2026</title><style>"
    "html,body{height:100%;margin:0}"
    "body{display:flex;align-items:center;justify-content:center;"
    "background:#131417;color:#9aa0aa;"
    "font:15px -apple-system,BlinkMacSystemFont,sans-serif}"
    "@media (prefers-color-scheme:light){body{background:#fff;color:#5b6270}}"
    ".d{width:14px;height:14px;margin-right:12px;border-radius:50%;"
    "border:2px solid currentColor;border-top-color:transparent;"
    "animation:s 1s linear infinite}"
    "@keyframes s{to{transform:rotate(360deg)}}"
    "</style></head><body><div class=d></div>Restarting\u2026</body></html>"
)


def has_snapshot(path: str, *, max_age_s: float, now: float | None = None) -> bool:
    """Would `take_snapshot` reopen anything? Reads without consuming: a
    launch asks this to know it is a relaunch before the snapshot is taken
    (the session restore then stands aside, SPEC §56 WS-57)."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.loads(f.read())
        at = float(data["at"])
        windows = data["windows"]
    except (OSError, ValueError, TypeError, KeyError):
        return False
    now = time.time() if now is None else now
    return isinstance(windows, list) and bool(windows) and 0 <= now - at <= max_age_s


def take_snapshot(path: str, *, max_age_s: float, now: float | None = None,
                  on_age=None) -> list[str]:
    """Consume the snapshot: the file is deleted BEFORE it is parsed, so it is
    one-shot whatever it holds (a crash while reopening must not replay it on
    every later launch). Returns the targets to reopen, or [] when there is
    no file, it is older than ``max_age_s``, or it is unreadable.

    ``on_age`` (optional) is called with the snapshot's age in seconds — the
    time since the predecessor's press — for the relaunch timing log."""
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read()
    except OSError:
        return []
    _remove(path)
    try:
        data = json.loads(raw)
        at = float(data["at"])
        windows = data["windows"]
    except (ValueError, TypeError, KeyError):
        logger.info("ignoring an unreadable window snapshot")
        return []
    now = time.time() if now is None else now
    if not isinstance(windows, list) or not (0 <= now - at <= max_age_s):
        logger.info("ignoring a stale window snapshot (%.0fs old)", now - at)
        return []
    # A path, not a URL: the caller prepends its own origin, so anything that
    # could re-point it ("//host", "http://…") is dropped.
    if on_age is not None:
        on_age(now - at)
    return [w for w in windows
            if isinstance(w, str) and w.startswith("/") and not w.startswith("//")]


# ---- "Continue where you left off": the last session's windows -------------
#
# SPEC §56 WS-57 (D1593). Unlike the relaunch snapshot above, the session file
# is SAVED AS YOU GO — on every host window's URL change (debounced) and on
# every window close, not only at quit — so a crash, a force-quit or a SIGKILL
# still brings the last windows back. It is never consumed: the next launch
# reads it and the next save overwrites it. And it is never written EMPTY:
# closing the last window (or quitting with none open) leaves the last
# window's strip in it, so the next launch brings that window back rather
# than nothing.


def session_targets(open_targets: list[str], closed_target: str | None = None) -> list[str] | None:
    """What the session file should hold after a change: the host windows
    still open (``open_targets``, in order), else — none left — the window
    that just closed (``closed_target``), else None: leave the file as it is
    (a non-host window closed with no host open, or nothing changed)."""
    if open_targets:
        return list(open_targets)
    if closed_target:
        return [closed_target]
    return None


def write_session(path: str, targets: list[str] | None, *, now: float | None = None,
                  frames: list | None = None) -> bool:
    """Record ``targets`` as the session, atomically (temp file + rename, so a
    crash mid-write leaves the old file whole). ``frames``, when given, is
    each window's frame ``[x, y, w, h]`` (screen points, AppKit's bottom-left
    origin; None for one not known), in ``targets``' order: the restore puts
    each window back at its size and place (`clean_frame`). An empty list or
    None writes NOTHING and leaves the file as it is. Never raises; True if
    written."""
    if not targets:
        return False
    payload: dict = {"at": time.time() if now is None else now, "windows": list(targets)}
    if frames is not None:
        fr = [clean_frame(f) for f in list(frames)[:len(targets)]]
        fr += [None] * (len(targets) - len(fr))
        if any(f is not None for f in fr):
            payload["frames"] = fr
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        _platform.replace(tmp, path)
    except OSError:
        logger.warning("could not record the session's windows", exc_info=True)
        _remove(tmp)
        return False
    return True


def clean_frame(raw) -> list[float] | None:
    """``raw`` as a frame ``[x, y, w, h]`` of finite numbers with a positive
    size, else None."""
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    out = []
    for v in raw:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return None
        try:
            v = float(v)
        except OverflowError:  # an int too big for a float (10**400)
            return None
        if v != v or v in (float("inf"), float("-inf")):
            return None
        out.append(round(v, 1))
    return out if out[2] > 0 and out[3] > 0 else None


def read_session_windows(path: str) -> list[tuple[str, list[float] | None]]:
    """The session's windows as ``(path, frame)`` pairs, oldest-used first —
    WITHOUT consuming the file (the next save overwrites it). [] when there is
    no file or it is unreadable (garbage, a wrong shape): the launch then
    opens Home. Only origin-free paths come back (see `take_snapshot`); a
    frame that is missing or malformed is None (the window is placed as any
    new one)."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.loads(f.read())
        windows = data["windows"]
    except (OSError, ValueError, TypeError, KeyError):
        return []
    if not isinstance(windows, list):
        return []
    frames = data.get("frames") if isinstance(data, dict) else None
    if not isinstance(frames, list):
        frames = []
    out = []
    for i, w in enumerate(windows):
        if isinstance(w, str) and w.startswith("/") and not w.startswith("//") and "\\" not in w:
            out.append((w, clean_frame(frames[i]) if i < len(frames) else None))
    return out


def read_session(path: str) -> list[str]:
    """The session's window paths (`read_session_windows` without frames)."""
    return [w for w, _ in read_session_windows(path)]


def clamp_frame(frame, screens) -> list[float] | None:
    """``frame`` ``[x, y, w, h]`` made to fit a visible screen: ``screens`` is
    each screen's visible frame, the same shape, the main screen first. On
    the screen it overlaps most (none: the main one) it is shrunk to that
    screen's size at most and moved inside it. None without a frame or a
    screen."""
    frame = clean_frame(frame)
    rects = [r for r in (clean_frame(s) for s in (screens or [])) if r is not None]
    if frame is None or not rects:
        return None
    x, y, w, h = frame

    def overlap(r):
        ox = min(x + w, r[0] + r[2]) - max(x, r[0])
        oy = min(y + h, r[1] + r[3]) - max(y, r[1])
        return max(0.0, ox) * max(0.0, oy)

    best = max(rects, key=overlap)
    if overlap(best) <= 0:
        best = rects[0]
    sx, sy, sw, sh = best
    w, h = min(w, sw), min(h, sh)
    x = min(max(x, sx), sx + sw - w)
    y = min(max(y, sy), sy + sh - h)
    return [x, y, w, h]


# ---- a restore that never survived (SPEC §56 WS-57) ---------------------------
#
# The session file is not consumed on read, so a tab that crashes the app at
# boot would crash every launch after. A marker counts the restores begun that
# never stood (written before a launch restores the session, removed once the
# session has stood a while or at quit). One death while restoring is no
# loop — a force-quit or a kill in the first seconds is far likelier — so the
# next launch restores again; only after MAX_FAILED_RESTORES in a row is a
# restore skipped, and the windows it would have opened go on the recently
# closed list instead (`park_skipped_session`), never lost.

#: Restores in a row that may die before the next launch skips one.
MAX_FAILED_RESTORES = 2


def failed_restores(path: str) -> int:
    """How many restores in a row began and never stood (the marker's count;
    0 without a marker). A marker from before the count (a pid alone) or one
    unreadable counts as one. Never raises."""
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read()
    except OSError:
        return 0
    try:
        n = json.loads(raw).get("failed")
    except (ValueError, AttributeError):
        return 1
    if isinstance(n, bool) or not isinstance(n, int) or n < 1:
        return 1
    return n


def should_skip_restore(failed: int) -> bool:
    """Skip this launch's restore? Only once MAX_FAILED_RESTORES restores in
    a row have died while restoring."""
    return failed >= MAX_FAILED_RESTORES


def mark_restoring(path: str, failed: int = 1) -> None:
    """A restore starts now; ``failed`` is how many restores in a row will
    have died if this one dies too (`failed_restores` + 1). Atomic. Never
    raises."""
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"failed": max(1, int(failed)), "pid": os.getpid()}, f)
        _platform.replace(tmp, path)
    except OSError:
        logger.debug("could not mark the session restore", exc_info=True)
        _remove(tmp)


def clear_restoring(path: str) -> None:
    """The restored session stood (or the app quit cleanly). Never raises."""
    _remove(path)


def park_skipped_session(paths: list[str], push_window) -> list[str]:
    """A skipped restore's windows go on the recently closed list, so File →
    Reopen Closed Window / ⌥⇧T bring them back: ``push_window(path)`` for
    each, oldest-used first, so the most recently used ends newest. The
    paths NOT kept (a failed write), in order — the caller keeps the session
    file until they are (app.py `_write_session`). Never raises."""
    left = []
    for path in paths:
        try:
            if push_window(path) is not None:
                continue
        except Exception:  # noqa: BLE001 — one window must not lose the rest
            logger.warning("could not keep a skipped session window", exc_info=True)
        left.append(path)
    return left


def queued_open_route(target: str, home_url: str, session_restored: bool) -> str:
    """Where an open queued before the server was ready goes once the launch
    has decided (app.py bootstrap): ``"skip"`` — a Dock click while booting
    asked for a window, and the session's are it; ``"tab"`` — the session was
    restored, so a document or link opens as a tab of the front restored
    window (a page already open there is switched to, never a second
    window), as it does on a running app; ``"window"`` — no session: a new
    window, as before."""
    if session_restored and target == home_url:
        return "skip"
    return "tab" if session_restored else "window"
