"""The second recogniser of "Claude listens" (D1811, SPEC §58 BT-37), for
machines Apple's SpeechAnalyzer does not run on: macOS 12 and later on either
chip, Linux and Windows. Same contract as `browser_listen.AppleRecognizer`,
and `browser_listen` picks between the two.

The engine is sherpa-onnx with a small streaming model, on the CPU, in the
environment of `ai/runners/sherpa_listen/`, whose `worker.py` this starts: one
process per channel, PCM in, text out. Environment (~83 MB) and model (71 MB,
Spanish 156 MB) are fetched the first time a tab listens, into the same places
as every other runner's; each step is a line under the tab's "Starting…".

PRIVACY (the rules of `browser_listen`): sound is held in memory only, at most
`BACKLOG_S` of it, and goes nowhere but the worker's stdin. Nothing of it, nor
a word of text, is written or logged here; the worker's stderr is discarded.
No process lives, and nothing is fetched, unless a tab is listening: `kill`
ends the worker, the download or the install at once, `close` within
`CLOSE_S`, a clean server exit all of them (`shutdown`). Two installs are not
ours to end, `_ours`: one another running app process started, and this app's
Python when something else here asked for it. A server killed outright leaves
its install running, as every runner's does; it ends by itself, or the next
Listen joins it and from then on owns it.
"""
from __future__ import annotations

import json
import logging
import os
import platform
import struct
import subprocess
import sys
import threading
import time
from collections import deque

logger = logging.getLogger(__name__)

RATE = 16000
#: Sound waiting for the worker (it is starting, or the first download runs,
#: or the machine is slow): older than this is dropped, its time kept.
BACKLOG_S = 30.0
#: The worker's frame header (`sherpa_listen/worker.py` FRAME): the first
#: sample's place in this recogniser's clock, then the byte count.
FRAME = struct.Struct("<qI")
#: After `close` the worker has this long to say its last words (less than
#: `browser_listen.FLUSH_S`, which waits for them), then it is killed.
CLOSE_S = 5.0
MIN_MACOS_MAJOR = 12
LANGUAGE_NAMES = {"en": "English", "de": "German", "es": "Spanish", "fr": "French"}

INSTALLING = "Installing the speech engine (once)…"
NO_INSTALL = ("The speech engine could not be installed on this computer. "
              "Check the internet connection.")
NO_MODEL = "The speech model could not be downloaded. Check the internet connection."


class _Stopped(Exception):
    """Listening ended while the engine was still being set up."""


class _Failed(Exception):
    """Setting up failed; the message is the tab's line."""


def folder() -> str:
    from fused_render.ai import registry

    return os.path.join(registry.RUNNERS_DIR, "sherpa_listen")


def problem() -> str | None:
    """Why this recogniser cannot run here, or None. PURE: platform facts and
    file checks, no process, network or write, any thread (asked before every
    start, and by the tab host's capabilities on every hello).

    `registry.local_ai_disabled` (no local AI on Intel Macs) is not asked: it
    is about wheels that dried up (torch), and this engine's exist there."""
    machine = platform.machine().lower()
    if machine not in ("arm64", "aarch64", "x86_64", "amd64"):
        return "Transcribing calls is not supported on this computer's processor."
    if sys.platform == "darwin":
        from fused_render.ai.apple import host

        major = host._macos_major()
        if major is not None and major < MIN_MACOS_MAJOR:
            return "Transcribing on this Mac needs macOS %d or newer." % MIN_MACOS_MAJOR
    elif sys.platform != "win32" and not sys.platform.startswith("linux"):
        return "Transcribing calls is not supported on this system."
    from fused_render import envinstall

    if envinstall.uv_bin() is None and not os.path.isdir(envinstall.venv_dir_for(folder())):
        return "The speech engine cannot be installed: this copy of the app has no installer (uv)."
    return None


def _system_language() -> str:
    """The person's language as the system says it ("en-GB", "de_DE"), or ""."""
    try:
        if sys.platform == "darwin":
            # An app opened from Finder has no LANG.
            from Foundation import NSLocale

            return str(NSLocale.preferredLanguages()[0])
        if sys.platform == "win32":
            import ctypes
            import locale

            return locale.windows_locale.get(ctypes.windll.kernel32.GetUserDefaultUILanguage(), "")
    except Exception:  # noqa: BLE001 — unknown is the default
        return ""
    return next((v for v in map(os.environ.get, ("LC_ALL", "LC_MESSAGES", "LANG")) if v), "")


def language(locale: str | None = None) -> str:
    """The model's language: the asked locale's, else the system's, else
    English (also for a language there is no small model for)."""
    code = (locale or _system_language()).replace("_", "-").split("-")[0].lower()
    return code if code in LANGUAGE_NAMES else "en"


def _env() -> dict:
    env = dict(os.environ)
    # The packaged app exports PYTHONHOME; a venv's python dies on it
    # (`ai/supervisor.py` _child_env).
    for name in ("PYTHONHOME", "PYTHONPATH", "PYTHONEXECUTABLE", "PYTHONSTARTUP"):
        env.pop(name, None)
    env["HF_HUB_DISABLE_TELEMETRY"] = "1"
    return env


def _command(python: str, command: str, lang: str) -> list:
    return [python, "-u", os.path.join(folder(), "worker.py"), command, json.dumps({"language": lang})]


def _popen(args: list) -> subprocess.Popen:
    kwargs: dict = {}
    if sys.platform == "darwin":
        kwargs["close_fds"] = False   # posix_spawn, never fork (`ai/supervisor.py` _spawn_kwargs)
    elif sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=_env(), **kwargs)


def _frames(proc):
    for raw in proc.stdout:
        try:
            f = json.loads(raw)
        except ValueError:
            continue
        if isinstance(f, dict):
            yield f


#: One recogniser sets the engine up at a time; the other channel waits, then
#: finds it done (or takes over when the first one was stopped).
_SETUP = threading.Lock()
#: The setup's current line, shown by whoever waits for it too.
_setup_line: str | None = None
#: The install this module must end when nobody listens any more (its key), and
#: the recognisers alive: what `shutdown` ends. `_STARTING` is held from the
#: decision to install until the key is known.
_installing: str | None = None
_STARTING = threading.Lock()
_LIVE: set = set()


def shutdown() -> None:
    """The server is going (`ai/supervisor.py` unload_all): every worker, and
    the install. `envinstall` runs installs detached, for a page's own must
    outlive the page; a runner's is cancelled on a clean exit, by the
    supervisor for its runners and here for this one."""
    for rec in list(_LIVE):
        rec.kill()
    # An install being started this moment is waited for, then ended; a killed
    # recogniser starts no other.
    held = _STARTING.acquire(timeout=6)
    key = _installing
    if held:
        _STARTING.release()
    if key:
        from fused_render import envinstall

        _cancel_install(envinstall, key)


def _ours(envinstall, key: str, claimed: bool) -> bool:
    """Is the install ``key`` ours to end? Ours: one we started, one whose
    server is gone, and any of this engine's own environment in this process
    (nobody else wants it). Not ours: what another live process runs, or this
    app's Python, which something else here may be waiting for."""
    if claimed:
        return True
    try:
        pid = int((envinstall._claim_token(key) or b"").split()[0])
    except (IndexError, ValueError):
        return False
    if pid == os.getpid():
        return key != envinstall.PYTHON_BOOTSTRAP_KEY
    return not envinstall._pid_alive(pid)


def _cancel_install(envinstall, key: str) -> None:
    # False while it is still being spawned: ask again.
    for _try in range(20):
        if envinstall.cancel(key) or (envinstall.progress(key) or {}).get("done"):
            return
        time.sleep(0.1)


class LocalRecognizer:
    """`browser_listen.AppleRecognizer`'s contract on sherpa-onnx:
    ``on_segment(start_s, end_s, text, final)`` and ``on_state(state,
    detail)`` ("ready" | "installing" | "error" | "done"). Times are in the
    clock of what `write` was given, whatever had to be dropped."""

    problem = staticmethod(problem)

    def __init__(self, on_segment, on_state, locale: str | None = None):
        self._on_segment, self._on_state = on_segment, on_state
        self._lang = language(locale)
        self._cond = threading.Condition()
        self._waiting: deque = deque()   # (position, pcm)
        self._bytes = 0
        self._position = 0
        self._ended = False    # `close`: no more sound
        self._killed = False   # `kill`: stop now
        self._proc: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None

    # -- the contract
    def start(self) -> None:
        _LIVE.add(self)
        self._thread = threading.Thread(target=self._run, name="listen-stt", daemon=True)
        self._thread.start()

    def write(self, pcm: bytes) -> None:
        """Never blocks: a thread of its own feeds the worker."""
        with self._cond:
            at, self._position = self._position, self._position + len(pcm) // 2
            if self._ended or self._killed or not pcm:
                return
            self._waiting.append((at, pcm))
            self._bytes += len(pcm)
            while self._bytes > BACKLOG_S * 2 * RATE and len(self._waiting) > 1:
                self._bytes -= len(self._waiting.popleft()[1])
            self._cond.notify_all()

    def close(self) -> None:
        """End of sound: sound the worker does not have yet is dropped now, and
        it says its last words within `CLOSE_S` or is killed (`_guard`). Still
        being set up, there is nothing to finish: the setup ends."""
        with self._cond:
            self._ended = True
            self._waiting.clear()
            self._bytes = 0
            self._cond.notify_all()

    def wait(self, timeout: float) -> None:
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(max(0.0, timeout))

    def kill(self) -> None:
        """Stop now, finalizing nothing."""
        with self._cond:
            self._killed = True
            self._waiting.clear()
            self._bytes = 0
            proc = self._proc
            self._cond.notify_all()
        self._end(proc)

    # -- running
    @staticmethod
    def _end(proc) -> None:
        if proc is not None:
            try:
                proc.kill()
            except OSError:
                pass

    def _own(self, proc) -> None:
        """``proc`` is what `kill` must end; at once when it already came."""
        with self._cond:
            self._proc = proc
            killed = self._killed
            self._cond.notify_all()
        if killed:
            self._end(proc)

    def _run(self) -> None:
        try:
            python = self._set_up()
            self._listen(python)
        except _Stopped:
            pass
        except _Failed as e:
            if not self._killed:
                self._on_state("error", str(e))
        except Exception:  # noqa: BLE001 — a broken start is a line in the tab
            logger.exception("listen: the local speech engine failed")
            if not self._killed:
                self._on_state("error", "The speech engine could not start.")
        finally:
            _LIVE.discard(self)
            with self._cond:
                self._ended = True
                self._waiting.clear()
                self._bytes = 0
                self._cond.notify_all()   # the feeding and guarding threads end too

    def _check(self) -> None:
        with self._cond:
            if self._killed or self._ended:
                raise _Stopped

    def _say(self, line: str) -> None:
        global _setup_line
        _setup_line = line
        self._on_state("installing", line)

    def _set_up(self) -> str:
        """The environment's python, with the model on disk."""
        global _setup_line
        from fused_render import envinstall

        shown = None
        while not _SETUP.acquire(timeout=0.25):
            self._check()
            line = _setup_line
            if line and line != shown:
                shown = line
                self._on_state("installing", line)
        try:
            self._check()
            if not envinstall.is_installed(folder()):
                self._install(envinstall)
            python = envinstall.venv_python_for(folder())
            if not self._have_model():
                self._fetch(python)
            return python
        finally:
            _setup_line = None
            _SETUP.release()

    def _install(self, envinstall) -> None:
        global _installing
        from fused_render.ai import supervisor

        supervisor._refuse_if_quitting()
        self._say(INSTALLING)
        # Rounds: on a machine without the app's Python the first install is
        # that Python (`ai/supervisor.py` _ensure_venv).
        for _ in range(3):
            with _STARTING:
                self._check()
                began = envinstall.start(folder(), report_job=False)
                key = began.get("key") or envinstall.venv_key_for(folder())
                _installing = key if _ours(envinstall, key, bool(began.get("claimed"))) else None
            try:
                while True:
                    self._check()
                    record = envinstall.progress(key) or {}
                    if record.get("done"):
                        if record.get("error"):
                            logger.warning("listen: the speech engine did not install: %s", record["error"])
                            raise _Failed(NO_INSTALL)
                        break
                    time.sleep(0.25)
            except _Stopped:
                if _installing:
                    _cancel_install(envinstall, key)
                raise
            finally:
                _installing = None
            if envinstall.is_installed(folder()):
                return
        raise _Failed(NO_INSTALL)

    def _have_model(self) -> bool:
        """Is the pinned model complete in the Hub cache? A look at the disk;
        in doubt False, and the worker's own fetch decides."""
        from fused_render.ai import hub_cache
        from fused_render.ai.runners import formats

        repo, commit, _size = formats.LISTEN_MODELS[self._lang]
        snap = os.path.join(hub_cache.hub_cache_dir(), "models--" + repo.replace("/", "--"), "snapshots", commit)
        return all(os.path.isfile(os.path.join(snap, name)) for name in formats.LISTEN_FILES)

    def _fetch(self, python: str) -> None:
        from fused_render.ai.runners import formats

        name, size = LANGUAGE_NAMES[self._lang], round(formats.LISTEN_MODELS[self._lang][2] / 1e6)

        def say(percent: int) -> None:
            # Short: the bar shows 260 px of it (`.browser-listen-detail`).
            self._say("%s speech model: %d%% of %d MB" % (name, percent, size))

        say(0)
        proc = _popen(_command(python, "fetch", self._lang))
        self._own(proc)
        # `close` ends a download at once: nothing of a call waits on it.
        threading.Thread(target=self._guard, args=(proc, 0), name="listen-stt-guard", daemon=True).start()
        shown, done = 0, {}
        for f in _frames(proc):
            if f.get("type") == "done":
                done = f
            elif f.get("type") == "assets" and int(f.get("percent") or 0) >= shown + 10:
                # Steps of ten: each line is also read out by a screen reader.
                shown = int(f["percent"]) // 10 * 10
                say(shown)
        proc.wait()
        self._own(None)
        self._check()
        if not done.get("ok"):
            err = done.get("error") or {}
            logger.warning("listen: the speech model did not download: %s %s", err.get("type"), err.get("message"))
            raise _Failed(str(err["message"]) if err.get("type") == "InsufficientDiskSpace" else NO_MODEL)

    def _guard(self, proc, grace: float) -> None:
        """``proc`` ends at most ``grace`` seconds after `close`, whatever it
        is doing, and nothing it says after that is taken."""
        with self._cond:
            while self._proc is proc and not (self._ended or self._killed):
                self._cond.wait()
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            if grace:
                logger.info("listen: the speech engine did not finish in time")
                self.kill()
            self._end(proc)

    def _listen(self, python: str) -> None:
        # From here `close` lets the worker finish: it has sound to finish.
        proc = _popen(_command(python, "listen", self._lang))
        self._own(proc)
        threading.Thread(target=self._guard, args=(proc, CLOSE_S), name="listen-stt-guard", daemon=True).start()
        threading.Thread(target=self._feed, args=(proc,), name="listen-stt-feed", daemon=True).start()
        last = None
        for f in _frames(proc):
            kind = f.get("type")
            if self._killed:
                continue
            if kind == "segment":
                self._on_segment(float(f.get("start") or 0), float(f.get("end") or 0),
                                 str(f.get("text") or ""), bool(f.get("final")))
            elif kind == "ready":
                self._on_state("ready", None)
            elif kind == "done":
                last = f
        code = proc.wait()
        self._own(None)
        if self._killed:
            return
        if last is None:
            self._on_state("error", "The speech engine quit unexpectedly (code %d)." % code)
        elif last.get("ok"):
            self._on_state("done", None)
        else:
            err = last.get("error") or {}
            # The type alone: the message of a worker that heard sound is not trusted to a log.
            logger.warning("listen: the speech engine failed: %s", err.get("type"))
            self._on_state("error", "The speech engine failed: %s." % str(err.get("type") or "unknown"))

    def _feed(self, proc) -> None:
        """The waiting sound into the worker, off every caller's thread."""
        try:
            while True:
                with self._cond:
                    while not self._waiting and not self._ended and not self._killed:
                        self._cond.wait()
                    if self._killed or not self._waiting:
                        break
                    at, pcm = self._waiting.popleft()
                    self._bytes -= len(pcm)
                proc.stdin.write(FRAME.pack(at, len(pcm)) + pcm)
                proc.stdin.flush()
        except (OSError, ValueError):
            pass   # the worker has gone: the reader says why
        finally:
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass
