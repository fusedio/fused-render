"""Native screen, microphone and still capture — the `fused.capture` bridge.

**Platform-neutral half.** This module owns everything that is not per-OS: ids,
output paths, the session registry, the job row a recording appears as in the
download manager, and the watchdog thread that ticks it. A backend owns the
frames and the file, and is asked for a short list — `probe`, `start_screen`,
`start_audio`, `stop`, `screenshot`, plus the optional `refuse` and `failure` —
so a platform is a module, not a second design (the same seam
`fused_render/supervisor/_backend.py` uses).

**Three backends, and two of them are not fully native.** `_darwin.py` records with
ScreenCaptureKit and AVFoundation. `_windows.py` (a GDI `BitBlt`) and `_linux.py`
(the desktop portal) take the STILL natively and hand screen RECORDING to `_sink.py`, which receives
already-encoded chunks from the page's own `MediaRecorder` over a WebSocket and
appends them to the file. That split is not a shortcut: Chromium already does
exactly what a native recorder would, through the same portal, hardware-encoded
(see `_linux.py`). On macOS the browser cannot capture system audio at all,
which is why that platform is the native one.

**What the design buys, on every platform.** The output is a FILE whose path is
known before the first frame exists, so `fused.ai.transcribe({path})` is the next
line rather than a blob round-trip through JS; a recording is a job row, so the
download manager can show and stop it; and one API answers on both platforms
with no `via` field for a page to branch on.

**"Unavailable" always carries a REASON.** Wrong OS, an OS too old
(`SCRecordingOutput` is macOS 15+, `SCScreenshotManager` 14+, against
`LSMinimumSystemVersion` 11.0), a missing permission, a browser without
`MediaRecorder`. `sources()` answers all of it without ever showing a prompt —
the prompt belongs to the first real capture, not to a page asking what is
possible (the same rule the GPU probe follows, SPEC §40).
"""

from __future__ import annotations

import atexit
import logging
import math
import os
import platform
import sys
import threading
import time
import uuid

from fused_render import _platform, jobs, recording_pill
from fused_render.capture import _pause

logger = logging.getLogger(__name__)

#: Job ids are server-owned (`jobs.OWNER_SERVER`): the work is this process's,
#: so the manager's ✕ can really stop it — and a page cannot forge a "done" for
#: a recording that is still running.
JOB_PREFIX = jobs.SERVER_ID_PREFIX + "capture:"

#: A recording nobody stops must still end. The page that started it can be
#: closed, and then the only shell-side control is the ✕, which DISCARDS — so
#: the cap is the one ending that keeps the file. Hitting it is a stop.
DEFAULT_MAX_SECONDS = 30 * 60
MAX_MAX_SECONDS = 4 * 60 * 60

#: How often the watchdog ticks the job row and re-reads `cancel_requested`.
TICK_S = 1.5

AUDIO_MODES = ("mic", "system", "both")

#: A recording left paused this long is stopped (and kept). The cap does not
#: count paused time, so without this a forgotten pause would hold a recording
#: open forever; the longest recording is `MAX_MAX_SECONDS`, so that is the
#: longest a pause is allowed to last too.
PAUSE_MAX_S = MAX_MAX_SECONDS


class CaptureError(ValueError):
    """A bad request — a typo, a mode that does not exist, an unusable rect."""


class Unsupported(RuntimeError):
    """This machine cannot capture, and the message says why."""


# --------------------------------------------------------------- the backend


def _backend():
    """The one live backend, or `Unsupported` naming what is missing.

    Dispatch on `sys.platform` like the supervisor's `_backend`: exactly one
    backend can ever be live in a process, so this is a module lookup and not an
    interface class standing in front of a single implementation.

    Beyond the four calls, a backend may add four optional hooks —
    `ext(mode, spec)` for the container it is about to write,
    `refuse(mode, spec)` for what it cannot honour, `failure(handle)` for a
    recording it has already lost, and `locate(rect, dpr)` for mapping a
    browser-measured screen rect onto one of its displays (`shot_region`). Everything platform-specific, INCLUDING the
    prose of a refusal, belongs there: a sentence naming System Settings is
    wrong on Linux, and this module cannot be the place it is written.
    """
    if _platform.IS_WINDOWS:
        from fused_render.capture import _windows

        return _windows
    if sys.platform.startswith("linux"):
        from fused_render.capture import _linux

        return _linux
    if sys.platform != "darwin":
        raise Unsupported(
            f"native capture has no backend for {sys.platform}")
    try:
        from fused_render.capture import _darwin
    except ModuleNotFoundError as e:
        # pyobjc itself is absent: an install without the `[desktop]` extra.
        raise Unsupported(
            f"native capture needs pyobjc — pip install 'fused-render[desktop]' ({e})") from e
    except ImportError as e:
        # `Unsupported`, not the raw ImportError: the backend imports its Apple
        # frameworks at module top, and `ScreenCaptureKit.framework` does not
        # exist before macOS 12.3 — against `LSMinimumSystemVersion` 11.0, so
        # this is a machine inside the supported range, not only a broken
        # build. Both read the same from here, and both must answer like a
        # machine that cannot capture: an ImportError reaching a route is a
        # 500, and CP-8 promises a 409 naming the reason.
        raise Unsupported(
            "native capture could not load its macOS frameworks on macOS "
            f"{platform.mac_ver()[0] or '?'} — ScreenCaptureKit arrives in "
            f"macOS 12.3 and recording needs 15 ({e})") from e

    return _darwin


def sources() -> dict:
    """What this machine can capture, and what it is waiting for. Never prompts.

    One method rather than a `capabilities()` beside a `devices()`: the answer to
    "can I" and the answer to "of what" are read together by every caller, and a
    payload that carries both cannot describe a machine whose permission and
    device list disagree. `available` is about the OS and the build; `granted` is
    about TCC and moves without this process restarting, which is why they are
    separate booleans rather than one.
    """
    try:
        with _native():
            return _backend().probe()
    except Unsupported as e:
        return _unavailable(str(e))
    except Exception as e:                       # noqa: BLE001 - see below
        # A PROBE MAY NOT RAISE. Every other caller here is allowed to fail a
        # request, but this one is read while a page is drawing a record button
        # — `available: false` with a reason is an answer it can render, and a
        # 500 is not. The named `Unsupported` above covers what this module
        # predicts; this covers what it does not (a framework call refusing on
        # a machine nobody tested), because the promise CP-8 makes is about the
        # SHAPE, and a promise with an unenumerated hole in it is not one.
        logger.warning("probing native capture failed", exc_info=True)
        return _unavailable(
            "native capture could not be probed on this machine — "
            f"{e.__class__.__name__}: {e}".rstrip(" -:"))


def _unavailable(reason: str) -> dict:
    """`sources()` for a machine that cannot capture — the same shape, always.

    Shape-identical to the real probe, every key included: a page that reads
    `sources().screenshot.available` must not throw on the platform where the
    answer is "no".
    """
    return {
        "video": {"available": False, "granted": False, "reason": reason},
        "audio": {"available": False, "granted": False, "reason": reason},
        "systemAudio": {"available": False, "reason": reason},
        "screenshot": {"available": False, "granted": False, "reason": reason},
        "displays": [],
        "microphones": [],
    }


# --------------------------------------------------------------- the registry


class _Session:
    """One live capture: the backend's handle, its job row, its watchdog."""

    def __init__(self, cid: str, mode: str, path: str, handle, spec: dict,
                 page: str = ""):
        self.id = cid
        self.mode = mode
        self.path = path
        self.handle = handle
        self.spec = spec
        self.started_at = time.time()
        self.max_seconds = spec["maxSeconds"]
        self.state = "recording"
        # Where clicking this row goes in Notifications (SPEC-actionable-
        # notifications.md): the page that started the capture, from the
        # `X-Fused-Page` header on the `start` POST — the same channel and
        # the same spoof-proofing `routers/jobs.py` already uses for a
        # page-owned job's own `page` field.
        self.page = page
        # Pause/resume (audio recordings, where the backend has the hooks): the
        # clock excludes paused time from `seconds` and from the cap.
        self.pauses = _pause.PauseClock()
        self.can_pause = False
        # Serialises `_set_paused`: check, backend call and clock update.
        self.pause_lock = threading.Lock()

    def elapsed(self) -> float:
        """Recorded seconds — wall time minus time spent paused."""
        return self.pauses.elapsed(self.started_at)

    @property
    def job(self) -> str:
        return JOB_PREFIX + self.id

    def public(self) -> dict:
        record = {
            "id": self.id,
            "mode": self.mode,
            "path": self.path,
            "state": self.state,
            "seconds": round(max(0.0, self.elapsed()), 2),
            "maxSeconds": self.max_seconds,
            "jobId": self.job,
            "audio": self.spec.get("audio") or False,
            "paused": self.pauses.paused,
            "canPause": self.can_pause,
        }
        return record

    def opening(self) -> dict:
        """`public()` plus what only the STARTING caller may be told.

        A backend whose recording is FED rather than captured needs the page to
        open a socket, and the token that authorises it. **Both are on the start
        reply and nowhere else** — deliberately not on `public()`, because
        `active()` feeds the unguarded `GET /api/capture`, and putting the token
        there would hand every live recording's bearer credential to anything
        that can make a GET, which is the whole guard given away. It would also
        be the `via` field CP-8 forbids: a page reading `list()` could branch on
        `transport`. `runtime.js` consumes both here and drops them before the
        handle exists; nothing needs them again, since `attach()` re-adopts a
        recording's CONTROLS and never its encoder.
        """
        record = self.public()
        transport = getattr(self.handle, "transport", None)
        if transport:
            record["transport"] = transport
            record["streamToken"] = getattr(self.handle, "token", None)
        return record


_lock = threading.Lock()
_sessions: dict[str, _Session] = {}

# Serialises every call INTO the native backend. `_lock` above guards the
# registry only and is held for a dict op; this one is held for the whole
# backend call, which may block for seconds (`stop` waits for the muxer to
# finalise). Separate locks so a long stop never blocks `active()`.
#
# Why: the routes in server/routers/capture.py are sync `def`s, so Starlette
# runs each on its own threadpool thread, and the backends drive ObjC objects
# (ScreenCaptureKit, AVFoundation, CoreGraphics) from whichever thread the
# request landed on. The same shape killed the app through NSPasteboard
# (shell/pasteboard/__init__.py, same fix): two worker threads inside one
# non-thread-safe native call. SCK is documented callable off the main thread
# and the sessions share no objects today, so nothing has crashed here yet;
# a screenshot is milliseconds and a start is rare, so serialising costs
# nothing and closes the class.
#
# Endings are BOUNDED, not blocking. A first `start` or `screenshot` can sit
# inside the backend for up to `WAIT_S` (120 s) while the OS shows its Screen
# Recording / portal prompt. A `stop` — the user's, the `maxSeconds` cap, a
# death, `stop_all` on quit — must not wait behind that: a microphone would
# stay on past its cap and quit would hang past its drain. So an ending
# waits `STOP_LOCK_WAIT_S` for the lock and then proceeds WITHOUT it, which
# is exactly the pre-lock behaviour for that one pathological overlap, and
# strictly better than a hot mic or a wedged quit.
_native_lock = threading.Lock()
STOP_LOCK_WAIT_S = 5.0
#: The window still's whole server-side budget (D1472), lock wait included:
#: under the page's own abort (`NATIVE_SHOT_ABORT_MS`, 4 s, native-capture.ts)
#: so the lock is free again BEFORE the page falls back to the region still,
#: which waits on the same lock. A window road that cannot answer inside it
#: answers "no" and the region road runs, rather than both timing out.
WINDOW_BUDGET_S = 3.0
#: How long the window still waits for the native lock: a recording start
#: or a region still behind a Screen Recording prompt holds it for up to
#: `WAIT_S`, and the window road is the one that should give way.
WINDOW_LOCK_WAIT_S = 0.5


class _native:
    """`with _native():` serialises a backend call. `with _native(timeout):`
    waits at most that long and then runs unserialised (logged) — right for
    endings, which must not hang. `strict=True` is for non-endings (pause,
    resume): after the timeout it raises `CaptureError` instead of running
    unserialised."""

    def __init__(self, timeout: float | None = None, strict: bool = False):
        self.timeout = timeout
        self.strict = strict
        self.held = False

    def __enter__(self):
        if self.timeout is None:
            _native_lock.acquire()
            self.held = True
        else:
            self.held = _native_lock.acquire(timeout=self.timeout)
            if not self.held and self.strict:
                raise CaptureError(
                    "the recorder is busy — try again in a moment")
            if not self.held:
                logger.warning("capture: native lock busy for %.0fs; ending "
                               "the recording unserialised", self.timeout)
        return self

    def __exit__(self, *exc):
        if self.held:
            _native_lock.release()
        return False


def active() -> list[dict]:
    """Every live recording on this machine — the read side of `list()`.

    Live only: a finished recording is a file, and the page that wants it has
    the path from `stop()` (or from the job row's detail). Keeping the corpses
    here would be a second, worse copy of the download manager.
    """
    with _lock:
        return [s.public() for s in _sessions.values() if s.state == "recording"]


# ------------------------------------------------------------------ starting


def _out_dir() -> str:
    """Where recordings land: `<home>/recordings`.

    Beside `<home>/ai/transcripts` (`ai_runtime._transcripts_dir`) and for the
    same reason — the file outlives the tab that asked for it, so it cannot live
    anywhere tied to a page.
    """
    from fused_render.shell.storage import home_dir

    directory = os.path.join(home_dir(), "recordings")
    os.makedirs(directory, exist_ok=True)
    return directory


def _resolve_out(path, base, default_ext: str) -> str:
    """The absolute file to write, from an optional caller `path`.

    A relative `path` resolves beside the CALLING PAGE (`base`), the rule
    `readFile`/`rawUrl`/`transcribe` already follow (RH-1) — "clip.mov" must not
    silently mean "beside wherever the server was launched from". No `path` at
    all lands in `_out_dir()` under a timestamped name.
    """
    if path is None or path == "":
        name = time.strftime("%Y-%m-%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
        return os.path.join(_out_dir(), name + default_ext)
    if not isinstance(path, str) or not path.strip():
        raise CaptureError("'path' must be a non-empty string when given")
    out = os.path.expanduser(path.strip())
    if not os.path.isabs(out):
        if not isinstance(base, str) or not os.path.isabs(base):
            raise CaptureError(
                "'path' must be absolute, or relative to a page named by 'base'")
        out = os.path.join(os.path.dirname(base), out)
    out = os.path.abspath(out)
    if os.path.isdir(out):
        raise CaptureError(f"'path' is a directory: {out}")
    parent = os.path.dirname(out)
    if not os.path.isdir(parent):
        raise CaptureError(f"no such directory: {parent}")
    return out


def _max_seconds(value) -> int:
    if value is None or value == "":
        return DEFAULT_MAX_SECONDS
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        raise CaptureError("'maxSeconds' must be a whole number of seconds")
    if isinstance(value, bool) or seconds <= 0 or seconds > MAX_MAX_SECONDS:
        raise CaptureError(
            f"'maxSeconds' must be between 1 and {MAX_MAX_SECONDS}")
    return seconds


def _audio_mode(value, *, required: bool, name: str = "audio") -> str | None:
    """`audio` on a screen recording: false/None, or one of AUDIO_MODES.

    Named values rather than a pair of booleans, and refused rather than
    coerced: "microphone" instead of "mic" would otherwise record silence and
    read as the app ignoring the request (the same posture AI-10 takes on
    `task`).
    """
    if value is None or value is False or value == "":
        if required:
            raise CaptureError("'source' must be " + _or_list(AUDIO_MODES))
        return None
    if value is True:
        return "mic"
    if value not in AUDIO_MODES:
        raise CaptureError(
            (f"'audio' must be false or {_or_list(AUDIO_MODES)}, not {value!r}"
             if name == "audio" else
             f"'{name}' must be {_or_list(AUDIO_MODES)}, not {value!r}"))
    return value


def _or_list(values) -> str:
    return ", ".join(repr(v) for v in values[:-1]) + f" or {values[-1]!r}"


def _rect(value):
    if value is None or value == "":
        return None
    if (not isinstance(value, (list, tuple)) or len(value) != 4
            or any(isinstance(n, bool) or not isinstance(n, (int, float))
                   for n in value)):
        raise CaptureError("'rect' must be [x, y, width, height] in points")
    x, y, w, h = (float(n) for n in value)
    # NaN / Infinity are JSON-legal to Python's parser and pass the type
    # check, then fail deep in the backend as a 500 (D1472 review).
    if not all(math.isfinite(n) for n in (x, y, w, h)):
        raise CaptureError("'rect' must be finite numbers")
    if w <= 0 or h <= 0:
        raise CaptureError("'rect' width and height must be positive")
    return (x, y, w, h)


def _ext(backend, mode: str, spec: dict) -> str:
    """The container the backend is about to write, for the default filename.

    Asked rather than assumed: a QuickTime movie is what one of the
    backends produces, and a default `.mov` holding WebM would be a file every
    other tool misreads. The fallback keeps a minimal backend (and the suite's
    stub) working without the hook.
    """
    hook = getattr(backend, "ext", None)
    if hook is None:
        return ".mov" if mode == "screen" else ".m4a"
    return hook(mode, spec)


def start(mode: str, body: dict, *, page: str = "") -> dict:
    """Begin a recording. Returns the record — path included — immediately.

    The path is decided HERE, before a single frame exists, which is what lets a
    caller wire up an `<audio>`/`<video>` (or queue a transcription) without a
    second lookup, and what lets a page that navigated away still find the file.
    Same shape as `/api/ai/transcribe`'s reply, for the same reason.
    """
    if mode not in ("screen", "audio"):
        raise CaptureError(f"mode must be 'screen' or 'audio', not {mode!r}")
    backend = _backend()

    cid = uuid.uuid4().hex[:12]
    # The id is in the spec because a backend may need to be FINDABLE by it
    # before this function returns: `_sink` registers the recording under this
    # id so the page's chunk socket has something to attach to.
    spec = {"maxSeconds": _max_seconds(body.get("maxSeconds")), "id": cid,
            # Which container the caller's encoder is about to produce. Only the
            # sink backends read it (a page states what `MediaRecorder` can do);
            # the native backend writes what it writes.
            "container": body.get("container")}
    if mode == "screen":
        spec["audio"] = _audio_mode(body.get("audio"), required=False)
        spec["display"] = body.get("display")
        spec["rect"] = _rect(body.get("rect"))
        # Raw, NOT `bool(... , True)`: a backend that cannot honour `cursor`
        # must be able to tell "the caller asked" from "the caller said
        # nothing", or every page passing the documented default would be
        # refused. Each backend applies its own default.
        spec["cursor"] = body.get("cursor")
        spec["device"] = body.get("device")
        out = _resolve_out(body.get("path"), body.get("base"),
                           _ext(backend, mode, spec))
    else:
        # `source` is the audio-only spelling of a screen recording's `audio`,
        # so it goes through the SAME validator and there is ONE message. The
        # first cut refused two of the three values the shared check names
        # a line after naming them — two sentences contradicting each other.
        spec["audio"] = _audio_mode(body.get("source", "mic"), required=False,
                                    name="source") or "mic"
        spec["device"] = body.get("device")
        out = _resolve_out(body.get("path"), body.get("base"),
                           _ext(backend, mode, spec))

    # REFUSED, not ignored (the AI-10/D319 posture) — and refused by the
    # BACKEND, because what cannot be honoured differs per platform and so does
    # the sentence that says where it can be. macOS cannot choose a microphone
    # for an audio-only recording; the sink platforms cannot honour `display`,
    # `rect` or `cursor`, because the browser's share picker owns all three.
    # Asked here, before an id exists, so a refusal is a 400 and not a session
    # half-created (`refuse` is optional: a backend that honours everything
    # simply does not define it).
    # The resolved file, so a backend can refuse a `path` whose extension
    # contradicts what it is about to write into it.
    spec["out"] = out
    refuse = getattr(backend, "refuse", None)
    if refuse is not None:
        why = refuse(mode, spec)
        if why:
            raise CaptureError(why)

    with _native():
        handle = (backend.start_screen(out, spec) if mode == "screen"
                  else backend.start_audio(out, spec))
    session = _Session(cid, mode, out, handle, spec, page=page)
    # Pausing is an optional backend capability, per handle: the macOS tap, mic
    # and audio-only ScreenCaptureKit routes have it; a screen recording and the
    # browser-fed Linux backend does not.
    can_pause = getattr(backend, "can_pause", None)
    session.can_pause = bool(
        getattr(backend, "pause", None) and getattr(backend, "resume", None)
        and (can_pause(handle) if can_pause else True))
    with _lock:
        _sessions[cid] = session

    # The floating pill (macOS audio recordings only; a no-op elsewhere). Shown
    # as soon as the session is registered, so it can never outlive one: every
    # ending below and in `stop`/`_tick`/`stop_all` hides it, and a start that
    # raises from here on hides it too.
    pill = mode == "audio"
    if pill:
        recording_pill.show(session)
    try:
        title = body.get("title") or (
            "Screen recording" if mode == "screen" else "Audio recording")
        # `origin="Capture"`: `fused.capture.*` is callable from any page's own
        # script, so no single hosting page names this row's source honestly —
        # "Capture" names the FEATURE that raised it instead, the same way
        # `benchmark.py`'s own row names itself "Benchmark" rather than whatever
        # page happened to start the run.
        _report(session, state=jobs.RUNNING, title=str(title)[:120],
                kind="task", unit="s", done=0, total=spec["maxSeconds"],
                cancellable=True,
                detail="Recording — ✕ discards it", origin="Capture")
        threading.Thread(target=_watch, args=(session,), daemon=True,
                         name=f"capture-{cid}").start()
    except BaseException:
        if pill:
            recording_pill.hide(cid)
        raise
    # `opening()`, not `public()`: this is the ONE reply allowed to carry the
    # stream token (see the method).
    return session.opening()


def _report(session: _Session, **fields) -> None:
    """One job tick, best-effort. Reporting must never break the recording.

    Catches EVERYTHING, which is what that sentence has to mean to be worth
    stating. The two named exceptions it used to catch are the expected ones,
    but both call sites are load-bearing in a way a row is not: raising out of
    the one in `start` registers a session whose watchdog thread was never
    spawned — a recording with no cap and no ✕ — and raising out of the one in
    `_watch` costs a tick (see the guard there).
    """
    try:
        jobs.upsert({"id": session.job, **fields}, page=session.page, server=True)
    except Exception:                            # noqa: BLE001 - a row, not the work
        logger.warning("reporting the capture job row failed for %s",
                       session.id, exc_info=True)


def _failure(session: _Session) -> str | None:
    """Has the backend already lost this recording? Best-effort by design.

    A backend without the hook simply never reports one — the watchdog's other
    two endings are unchanged, so a second platform is not obliged to implement
    this to be correct.
    """
    hook = getattr(_backend(), "failure", None)
    if hook is None:
        return None
    try:
        with _native(STOP_LOCK_WAIT_S):
            return hook(session.handle)
    except Exception:                            # noqa: BLE001 - a probe
        return None


def _cancel_requested(session: _Session) -> bool:
    """Has the manager's ✕ been pressed? Best-effort, like `_failure`.

    A registry this cannot read is not a cancel, and must not become one — nor
    take the watchdog down, which would strand the recording with no cap either
    (see `_watch`). So an unreadable store answers "no" and the next tick asks
    again.

    Calls `jobs.list_jobs()` with its default `mark_read=False`: this is our
    own cancel poll, not a client reading the corner, and marking a terminal
    row read here would start its retention clock from a poll nobody ever
    saw — see `list_jobs`'s own docstring.
    """
    try:
        records = jobs.list_jobs()
    except Exception:                            # noqa: BLE001 - a probe
        return False
    for record in records:
        if record["id"] == session.job:
            return bool(record.get("cancel_requested"))
    return False


def _watch(session: _Session) -> None:
    """Tick the row, and enforce the two endings the page never asked for.

    ✕ DISCARDS (the house meaning of cancel, and consistent with every other
    row); the cap STOPS AND KEEPS, because for a recording whose page is gone
    the cap is the only ending that does not destroy the content.

    **A tick that raises must not take the thread with it.** Once the page that
    started a recording is gone, this loop IS the only remaining control — both
    of them — so a dead watchdog is a microphone nothing can turn off, behind a
    row that ticks "Recording" forever. Every ending in `_tick` is still a real
    return; only an unexpected failure is swallowed, and the next tick retries.

    This guard alone is not enough, which is why `_tick` checks the cap FIRST:
    a probe that fails on EVERY tick (not just one) would otherwise sit in front
    of the cap forever and the guard would faithfully log it forever.
    """
    while True:
        time.sleep(TICK_S)
        with _lock:
            if _sessions.get(session.id) is not session:
                return          # stopped by its owner; that path reports.
        try:
            if _tick(session):
                return
        except Exception:                        # noqa: BLE001 - see above
            logger.warning("the capture watchdog tick failed for %s",
                           session.id, exc_info=True)


def _tick(session: _Session) -> bool:
    """One watchdog pass. True when this recording has ENDED and nothing is left.

    Split out of `_watch` so the loop has one place to guard: the endings are
    here, the "never die" is there.

    **The cap is checked first, before anything that can fail**, and that
    ordering is the guarantee rather than a preference. `DEFAULT_MAX_SECONDS`
    exists so that a recording nobody stops still ends — a hard promise about
    turning a microphone off — while the two probes under it are signals about
    a recording that is still running. A probe that fails on every tick (a
    backend hook raising, an unreadable job store) would, placed above the cap,
    strand the recording for as long as the process lives; `_watch`'s guard
    would log each failure and change nothing. Below it, the same failure costs
    a message.

    The cost of the order is two ties, both inside one tick and both falling
    the safe way. A recording that DIES in the tick it reaches its cap ends as
    "done" rather than "error" — the file was written up to the cap either way,
    so the row is the only difference. A ✕ pressed in that same tick is missed
    and the file is KEPT rather than discarded, which is the direction to miss
    in: the user can delete a recording they have, and cannot recover one this
    threw away.
    """
    elapsed = session.elapsed()          # paused time never reaches the cap
    if elapsed >= session.max_seconds:
        try:
            stop(session.id)
        except (CaptureError, Unsupported):
            pass
        return True
    if session.pauses.paused_for() >= PAUSE_MAX_S:
        try:
            stop(session.id)
        except (CaptureError, Unsupported):
            pass
        return True
    # A recording that has already failed must not tick "Recording" for the
    # rest of its cap: the user would narrate into a file nothing is writing.
    # Asked before the ✕, because it IS an ending.
    died = _failure(session)
    if died:
        with _lock:
            _sessions.pop(session.id, None)
        if session.mode == "audio":
            recording_pill.hide(session.id)
        session.state = "error"
        _report(session, state="error", message=died)
        try:
            with _native(STOP_LOCK_WAIT_S):
                _backend().stop(session.handle)
        except Exception:                        # noqa: BLE001 - already failed
            pass
        return True
    if _cancel_requested(session):
        try:
            stop(session.id, discard=True)
        except (CaptureError, Unsupported):
            pass
        return True
    _report(session, done=round(min(elapsed, session.max_seconds), 1))
    return False


# ------------------------------------------------------- pause, resume, state


def _live(cid: str) -> _Session:
    with _lock:
        session = _sessions.get(cid)
    if session is None:
        raise CaptureError(f"no such capture: {cid}")
    return session


def _set_paused(cid: str, paused: bool) -> dict:
    session = _live(cid)
    if not session.can_pause:
        if session.mode == "screen":
            raise Unsupported(
                "pausing is not supported for screen recordings — stop it "
                "and start a new one")
        raise Unsupported(
            "this recording cannot be paused on this machine (only audio "
            "recorded by the native app can)")
    # Held across check + backend call + clock update so a concurrent pause and
    # resume cannot both pass the check; `_native` alone proceeds lockless after
    # its timeout. `_report` stays outside: it only posts a detail string.
    with session.pause_lock:
        if session.pauses.paused == paused:
            return session.public()
        backend = _backend()
        with _native(STOP_LOCK_WAIT_S, strict=True):
            # `stop` pops the session BEFORE it takes the native lock, so a
            # re-check under the lock proves the recording is not finalised:
            # resuming a finished recorder would overwrite the take.
            with _lock:
                if _sessions.get(cid) is not session:
                    raise CaptureError(f"no such capture: {cid}")
            (backend.pause if paused else backend.resume)(session.handle)
        if paused:
            session.pauses.pause()
        else:
            session.pauses.resume()
    _report(session, detail=("Paused — ✕ discards it" if paused
                             else "Recording — ✕ discards it"))
    return session.public()


def pause(cid: str) -> dict:
    """Stop recording until `resume`. The file stays open; its length is only
    the time spent recording."""
    return _set_paused(cid, True)


def resume(cid: str) -> dict:
    return _set_paused(cid, False)


def level_of(session: _Session) -> float:
    """A 0..1 loudness for the recording pill's meter, 0.0 when unknown.

    NOT under `_native_lock`: the meter is polled ten times a second and must not
    queue behind a `stop` that is finalising a file."""
    try:
        hook = getattr(_backend(), "level", None)
        if hook is None:
            return 0.0
        return max(0.0, min(1.0, float(hook(session.handle))))
    except Exception:                            # noqa: BLE001 - a meter
        return 0.0


def state(cid: str) -> dict:
    """The small live reading the pill polls: time, paused, loudness."""
    session = _live(cid)
    level = level_of(session)                    # never raises: a meter cannot fail a poll
    return {"id": session.id, "state": session.state,
            "paused": session.pauses.paused,
            "seconds": round(max(0.0, session.elapsed()), 2),
            "maxSeconds": session.max_seconds, "level": level,
            "canPause": session.can_pause}


# ------------------------------------------------------------------ stopping


#: The last few finished recordings, by id — so an ending that arrives SECOND
#: gets the answer rather than a 404. Two real cases: a double-clicked stop
#: button, and a streamed recording whose socket closed a moment before the
#: page's own `stop()` request landed (that close is itself a valid ending, see
#: `_sink.detach`). Small and unbounded in neither direction: this is a reply
#: cache, not a second copy of the download manager, which already holds the
#: history.
FINISHED_KEEP = 32
_finished: dict[str, dict] = {}


def _remember(cid: str, result: dict) -> dict:
    _finished[cid] = result
    while len(_finished) > FINISHED_KEEP:
        _finished.pop(next(iter(_finished)), None)
    return result


def stop(cid: str, *, discard: bool = False) -> dict:
    """End a recording. `discard=True` deletes the file — that is cancel.

    Idempotent-ish by construction: the session is removed from the registry
    under the lock BEFORE the backend is touched, so a ✕ landing at the same
    moment as the page's own `stop()` cannot finalise the same file twice — and
    the loser of that race is answered from `_finished` instead of being told
    its own recording never existed.
    """
    with _lock:
        session = _sessions.pop(cid, None)
    if session is not None and session.mode == "audio":
        recording_pill.hide(cid)
    if session is None:
        already = _finished.get(cid)
        if already is None:
            raise CaptureError(f"no such capture: {cid}")
        # A CANCEL that arrives after some other ending still has to delete the
        # file. The case is real on the streamed backends: the page's socket can
        # close a moment before its cancel request lands, and that close is an
        # ending that KEEPS what arrived (`_sink.detach`). Answering with the
        # cached "stopped" record would leave the file the caller asked to
        # destroy sitting on disk, reported as deleted.
        if discard and already.get("path"):
            try:
                os.remove(already["path"])
            except OSError:
                pass
            already = dict(already, state="cancelled", path=None, url=None)
            _finished[cid] = already
        return already

    error = ""
    # Asked BEFORE the backend tears the recording down — the answer lives on the
    # handle. A WARNING and not an error: a recording that captured only silence
    # is still a valid file, and silence is also what an idle Mac sounds like
    # (the macOS tap backend's note explains why the two cannot be told apart).
    warning = None
    hook = getattr(_backend(), "warning", None)
    if hook is not None and not discard:
        try:
            warning = hook(session.handle) or None
        except Exception:                       # noqa: BLE001 - advice, never fatal
            warning = None
    try:
        with _native(STOP_LOCK_WAIT_S):
            _backend().stop(session.handle)
    except Exception as e:                      # noqa: BLE001 - reported, not raised
        error = f"{e.__class__.__name__}: {e}".strip().rstrip(":")

    if discard:
        try:
            os.remove(session.path)
        except OSError:
            pass
        session.state = "cancelled"
        _report(session, state="cancelled")
        result = session.public()
        result["path"] = None
        result["url"] = None
        return _remember(cid, result)

    session.state = "error" if error else "stopped"
    result = session.public()
    result.update(_describe(session.path))
    if error:
        if warning:
            # The backend's own failure ("captured no audio") hides the
            # actionable advice; lead with it.
            result["warning"] = warning
            error = f"{warning} ({error})"
        _report(session, state="error", message=error)
        result["error"] = error
    else:
        detail = os.path.basename(session.path)
        if warning:
            result["warning"] = warning
            detail = f"{detail} — {warning}"
        _report(session, state="done", detail=detail)
    return _remember(cid, result)


def _describe(path: str) -> dict:
    """The file, as a page needs it: where it is, how to fetch it, how big.

    `url` is the ready-made `/api/fs/raw` address rather than something the
    caller assembles, the same courtesy `fused.ai.image` pays (D-AI-9).
    """
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    ext = os.path.splitext(path)[1].lower()
    mime = {".mov": "video/quicktime", ".mp4": "video/mp4",
            ".webm": "video/webm", ".m4a": "audio/mp4", ".wav": "audio/wav",
            ".png": "image/png", ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg"}.get(ext, "application/octet-stream")
    return {"path": path, "url": "/api/fs/raw?path=" + _quote(path),
            "bytes": size, "mime": mime}


def _quote(path: str) -> str:
    from urllib.parse import quote

    return quote(path, safe="")


# ------------------------------------------------------------- the chunk feed


def attach_stream(cid: str, token: str | None):
    """Claim a streamed recording for one socket (`routers/capture.py`).

    Only the sink backends have this; on macOS the recording is native and there
    is nothing to attach, so asking is a `CaptureError` rather than a 500 — a
    page on the wrong platform gets a sentence, and one route serves both.
    """
    backend = _backend()
    hook = getattr(backend, "attach", None)
    if hook is None:
        raise CaptureError(
            "recordings on this platform are captured by the app itself, so "
            "there is no stream to attach")
    try:
        return hook(cid, token)
    except Exception as e:                       # noqa: BLE001 - one shape out
        raise CaptureError(str(e)) from e


def detach_stream(cid: str) -> None:
    """The socket closed. Best-effort, and never raises into a teardown."""
    try:
        hook = getattr(_backend(), "detach", None)
    except Unsupported:
        return
    if hook is None:
        return
    try:
        hook(cid)
    except Exception:                            # noqa: BLE001 - see above
        logger.warning("detaching the stream for %s failed", cid,
                       exc_info=True)


# --------------------------------------------------------------- the still


def screenshot(body: dict) -> dict:
    """One frame, now. No handle and no job row — it is milliseconds.

    It lives in this namespace rather than at the top level because it shares
    everything that is hard: the TCC grant, the display list, the rect, the
    output-path rule. A root-level `fused.screenshot()` would be a second door
    onto one permission model.
    """
    backend = _backend()
    out = _resolve_out(body.get("path"), body.get("base"), ".png")
    ext = os.path.splitext(out)[1].lower()
    if ext not in (".png", ".jpg", ".jpeg"):
        # There is no `format` option: the extension of the file being written
        # decides the container. A `format` beside a `path` is two ways to say
        # one thing, and they can disagree — "shot.jpg" holding PNG bytes is a
        # file every other tool misreads.
        raise CaptureError(
            f"a screenshot is written as .png, .jpg or .jpeg — not {ext or out!r}")
    spec = {
        "display": body.get("display"),
        "rect": _rect(body.get("rect")),
        # Raw, for the reason `start` records: the portal has no cursor option
        # at all, so `_linux` must be able to refuse an explicit `cursor` while
        # letting a caller who never mentioned one through.
        "cursor": body.get("cursor"),
        "jpeg": ext in (".jpg", ".jpeg"),
    }
    refuse = getattr(backend, "refuse", None)
    if refuse is not None:
        why = refuse("screenshot", spec)
        if why:
            raise CaptureError(why)
    with _native():
        shot = backend.screenshot(out, spec)
    result = _describe(out)
    result.update(shot)
    return result


def shot_region(body: dict) -> bytes:
    """One frame of a SCREEN REGION, as PNG bytes — no file left behind.

    The export path's capture (SPEC AF-11): the shell hands over the rect of an
    element as the BROWSER measures it — `window.screenX` + chrome + the
    element's box, in CSS pixels of the screen (DIPs) — plus the page's
    `devicePixelRatio`, and gets back the pixels under it. It is not on the
    `fused.capture` bridge because it answers a different question from
    `screenshot()`: not "write a still to a path" but "what does this box look
    like right now", where a file in `<home>/recordings` for every export
    would be litter the user never asked for. So the backend still writes a
    file — that is the one door it has — but into a temp path that is read and
    unlinked before this returns.

    Which display, and in which units, is the backend's knowledge (`locate`):
    macOS measures displays in points, which ARE DIPs, so `dpr` is unused there;
    Linux measures in physical pixels, so the rect is scaled. Each
    backend also REFUSES a rect that is not fully inside one display rather
    than clipping it — an export button on a half-off-screen window would
    otherwise bake a sliver into the artifact as its permanent thumbnail, and
    a valid PNG is something no later check can catch. Refusal is a
    `CaptureError`, which the caller turns into "export without a preview".
    """
    import tempfile

    rect = _rect(body.get("rect"))
    if rect is None:
        raise CaptureError("'rect' is required")
    try:
        dpr = float(body.get("dpr") or 1.0)
    except (TypeError, ValueError):
        raise CaptureError("'dpr' must be a number") from None
    if not (0.25 <= dpr <= 8):
        raise CaptureError(f"'dpr' is out of range: {dpr}")
    backend = _backend()
    locate = getattr(backend, "locate", None)
    if locate is not None:
        with _native():
            display, local = locate(rect, dpr)
    else:
        display, local = None, rect
    fd, out = tempfile.mkstemp(prefix="fused-shot-", suffix=".png")
    os.close(fd)
    try:
        spec = {"path": out, "rect": list(local)}
        # Only when a backend named one: Linux refuses the key outright.
        if display is not None:
            spec["display"] = display
        screenshot(spec)
        with open(out, "rb") as fh:
            return fh.read()
    finally:
        try:
            os.remove(out)
        except OSError:
            pass


def shot_window(body: dict) -> bytes:
    """The pixels of a browser-measured screen rect, read off THE WINDOW the
    page lives in rather than off the screen (D1472) — `{rect, window, dpr}`,
    PNG bytes back, the same contract as `shot_region` with one more box:
    `window` is the page's own window frame as the browser reports it
    (`screenX/Y`, `outerWidth/Height`, screen points), which is how the
    backend finds the window without an id the page cannot know.

    What it buys over `shot_region`: the window is drawn from its own backing
    store, so it may sit behind another app, on another Space or across two
    displays and the picture is still the page. Everything else is
    unchanged — the grant, the units, the refusal shape. A backend with no
    `shot_window` hook (Linux, a Mac below 14) is `Unsupported` (409): the
    page remembers and takes the region still instead. A rect not inside
    the window is a 400, as a rect off its display is for `shot_region`.
    """
    import tempfile

    rect = _rect(body.get("rect"))
    if rect is None:
        raise CaptureError("'rect' is required")
    try:
        window = _rect(body.get("window"))
    except CaptureError as e:
        raise CaptureError(str(e).replace("'rect'", "'window'")) from None
    if window is None:
        raise CaptureError("'window' is required")
    # `dpr` rides along for symmetry with `shot_region` and is not read: the
    # window still's scale comes from the image itself (`_darwin.crop_box`).
    # `title` — the page's `document.title` — tells two windows at one box
    # apart (`_darwin.pick_window`); optional, a page may have none.
    title = body.get("title")
    title = title.strip() if isinstance(title, str) else ""
    backend = _backend()
    hook = getattr(backend, "shot_window", None)
    if hook is None:
        raise Unsupported("this platform has no window still — the region still is the one to take")
    # One deadline for the whole road (`WINDOW_BUDGET_S`): the backend bounds
    # every wait by it, and the lock is waited for briefly and strictly — a
    # busy recorder is a 400, the page takes the region still.
    deadline = time.monotonic() + WINDOW_BUDGET_S
    fd, out = tempfile.mkstemp(prefix="fused-shot-", suffix=".png")
    os.close(fd)
    try:
        with _native(WINDOW_LOCK_WAIT_S, strict=True):
            hook(out, {"path": out, "rect": list(rect), "window": list(window),
                       "title": title, "deadline": deadline})
        with open(out, "rb") as fh:
            return fh.read()
    finally:
        try:
            os.remove(out)
        except OSError:
            pass


def open_settings() -> None:
    """Open the OS pane where Screen Recording is granted (SPEC §45).

    The fast canvas screenshot (`shot_region`) needs it; without it every
    picture is the embed's own slow draw, and the page that just paid for
    one wants to send the user to the right pane with one click rather than
    a paragraph of directions. The backend owns the door (`settings_url`): a
    deep link is a macOS thing, and a platform without one answers
    `Unsupported` rather than guessing.
    """
    backend = _backend()
    url = getattr(backend, "settings_url", None)
    if url is None:
        raise Unsupported("this platform has no Screen Recording settings pane to open")
    import subprocess

    done = subprocess.run(["open", url()], stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, check=False, timeout=10)
    code = getattr(done, "returncode", 0)
    if code:
        raise RuntimeError(f"`open` could not open the Screen Recording pane (exit {code})")


# ------------------------------------------------------------------ teardown


def stop_all() -> None:
    """Finalise every live recording — a truncated .mov has no moov atom.

    Called from THREE places, and the `atexit` registration below is the least
    important of them: the packaged app never reaches it. Every quit surface
    there ends in `os._exit` (SPEC DM-9 — reaching `__cxa_finalize` aborts on a
    native extension's destructor), which runs no `atexit` handler, so this is a
    rung in `app.quit_teardown`'s explicit ladder and an ASGI shutdown handler
    for the plain `fused-render` server. `atexit` stays as the backstop for an
    embedded interpreter that exits normally.
    """
    for cid in list(_sessions):
        try:
            stop(cid)
        except Exception:                        # noqa: BLE001 - exiting anyway
            pass
    recording_pill.hide_all()


atexit.register(stop_all)
