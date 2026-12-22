"""Claude listens to a browser tab's call (SPEC §58 BT-26, D1764).

One switch per browser tab, "Listen", off by default. While it is on, what
the tab plays (the other people on a call: "Others") and the person's
microphone ("You") are transcribed ON THIS MAC, and the chat reads the text
with `browser_transcript` without a card per call. Turning it on from the
chat (`browser_listen`) always asks on the approval card; the person can
flip it in the tab's bar at any time. Claude only listens and shows things:
nothing here speaks into the call or posts in it.

PRIVACY (hard rules; SPEC BT-26 repeats them):
  * audio never leaves the Mac, is never written to disk raw, never logged;
    it lives in memory only on its way to the recogniser;
  * transcript text reaches the model only through `transcript()` (the
    `browser_transcript` tool) while that tab's switch is on;
  * the switch is per tab, held in memory: it never persists across
    restarts, and goes off when the tab closes, leaves the site it was turned
    on for, or the person turns it off;
  * nothing records while the `browser_listen_enabled` preference (or
    Browser tabs) is off: either going off ends every tab's listening at
    once (`stop_if_disabled`, called by the preference write and by a
    watchdog that re-reads the preferences every second), the recogniser
    killed rather than finalized, and the transcript refused.
The person owns the transcript: final lines are appended to
`<workspace>/browser/<Profile>/calls/<date>-<site>.md`.

THE PIECES:
  * Tab audio (`TabSource`): the engine's own audio callback (CEF's
    CefAudioHandler) MUTES the page's playback while it captures, and the
    page stays muted until it next goes quiet (measured on CEF 139, D1764),
    so it cannot be used during a call. Instead a script in an ISOLATED
    world of the page (the page cannot see or reach it) mixes every
    <audio>/<video> that plays a MediaStream (WebRTC call audio) or a file
    into one 16 kHz mono stream kept in a short in-memory queue, which this
    module pulls over DevTools a few times a second. Playback is untouched.
  * Microphone (`MicSource`): AVAudioEngine in this process; macOS's own
    microphone permission (the app already asks it for pages, D1750).
  * Recogniser (`AppleRecognizer`): Apple's on-device SpeechAnalyzer through
    the app's `fused-apple-ai listen` helper (stdin = PCM, stdout = text).
  Each is a factory in `FACTORIES`, so tests swap in stubs.

Later steps hang off `subscribe` (live segments: the call's suggestion pills,
`browser_live_pills`, D1765) and `tell_others_on_call` (the notice to the
others on the call: NOT BUILT).

THE SHARED SCREEN CHANGING (D1766, SPEC BT-28): the same isolated-world
script samples the page's largest playing <video> (the shared screen or the
main speaker) every SAMPLE_S into a 32x18 grayscale canvas that never enters
the page, and hands the 576 bytes over with the audio. `ScreenWatch` decides:
a big change that then settles (a slide change) is one "[screen changed
HH:MM:SS]" line in the transcript, which the chat reads with
`browser_transcript` and can follow with `browser_screenshot`. No picture is
ever sent to the model by this. A video whose frames are cross-origin
(tainted) is skipped, with one log line. Nothing runs while listening is off.
"""
from __future__ import annotations

import base64
import difflib
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
from collections import deque

logger = logging.getLogger(__name__)

PREF = "browser_listen_enabled"
#: The live PCM format between the sources and the recogniser.
RATE = 16000
#: How often the tab's queue is pulled.
PULL_S = 0.25
#: Final segments kept in memory per tab (the file keeps them all).
MAX_SEGMENTS = 2000
#: What one `browser_transcript` answer carries at most.
MAX_ANSWER_CHARS = 12000
#: A "You" line this close (seconds) to an "Others" line with nearly the same
#: words is the speakers heard by the microphone, not the person: dropped.
ECHO_WINDOW_S = 4.0
ECHO_RATIO = 0.8
WHO_TAB, WHO_MIC = "Others", "You"

OFF, STARTING, LISTENING, ERROR = "off", "starting", "listening", "error"

OFF_NOTE = ("Listening is off for this tab. Ask the person to turn on Listen in the "
            "tab's bar, or call browser_listen with on: true (they approve it).")
NOT_ENABLED = "Call listening is off (Settings → Listen to calls in browser tabs)."
NO_TAB = "No browser tab to listen to: open the call in a browser tab first."
NO_PAGE = "The browser tab shows no page to listen to."

_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]")


def enabled() -> bool:
    """The preference (`browser_listen_enabled`, default off) with Browser
    tabs on. Read each time; switching either off ends every session
    (`stop_if_disabled`)."""
    try:
        from fused_render.shell import prefs

        return bool(prefs.browser_tabs_enabled() and prefs.browser_listen_enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def _clean(text) -> str:
    return _CTRL.sub("", str(text or "")).strip()[:2000]


def tell_others_on_call(session: "Session") -> None:
    """WHERE A NOTICE TO THE OTHERS ON THE CALL WOULD GO (owner's call, not
    built, D1764): called once when listening starts. Today it does nothing;
    Claude never posts in a call's chat or speaks into it."""
    return None


# ---- the in-page capture ---------------------------------------------------------------

#: Runs in an isolated world of the page (`Page.createIsolatedWorld`): the
#: page's own scripts cannot see `__fusedListen` or fake what it hands back.
#: Every <audio>/<video> playing a MediaStream with audio (WebRTC call audio)
#: or a file (`captureStream()`, which leaves its playback alone) is mixed
#: into one 16 kHz mono stream; ~20 s are kept at most, in memory.
CAPTURE_JS = r"""(() => {
  const K = "__fusedListen";
  if (window[K]) return window[K].state();
  const MAX_CHUNKS = 80;
  let ctx = null, proc = null, chunks = [], seen = new Map(), dropped = 0, stopped = false;
  function ensure() {
    if (ctx) return;
    ctx = new AudioContext({sampleRate: 16000});
    proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => {
      if (stopped) return;
      const x = e.inputBuffer.getChannelData(0), out = new Int16Array(x.length);
      for (let i = 0; i < x.length; i++) { const v = Math.max(-1, Math.min(1, x[i])); out[i] = v < 0 ? v * 32768 : v * 32767; }
      chunks.push(out);
      if (chunks.length > MAX_CHUNKS) { chunks.shift(); dropped++; }
    };
    proc.connect(ctx.createMediaStreamDestination());  // a sink that opens no device
  }
  function streamOf(el) {
    const s = el.srcObject;
    if (s instanceof MediaStream) return s.getAudioTracks().length ? s : null;
    if (!el.currentSrc || el.paused || el.muted) return null;
    try { const c = el.captureStream ? el.captureStream() : null; return c && c.getAudioTracks().length ? c : null; } catch (_) { return null; }
  }
  function scan() {
    if (stopped) return;
    for (const el of document.querySelectorAll("audio,video")) {
      const prev = seen.get(el);
      if (prev && prev.src === (el.srcObject || el.currentSrc)) continue;
      const s = streamOf(el);
      if (!s) continue;
      if (prev) try { prev.node.disconnect(); } catch (_) {}
      ensure();
      const node = ctx.createMediaStreamSource(s);
      node.connect(proc);
      seen.set(el, {src: el.srcObject || el.currentSrc, node});
    }
    for (const [el, v] of seen) if (!el.isConnected) { try { v.node.disconnect(); } catch (_) {} seen.delete(el); }
    if (ctx && ctx.state === "suspended") ctx.resume();
  }
  const timer = setInterval(scan, 1000);
  scan();
  // THE SHARED SCREEN (D1766): the largest playing <video>, 32x18 gray.
  // A video found cross-origin once is never drawn again (a draw costs
  // tens of ms on a decoded frame): `skip`.
  let cv = null, g2 = null, frame = null, frameNew = false, tainted = false, cost = 0, samples = 0;
  const skip = new WeakSet();
  function sample() {
    if (stopped) return;
    const t0 = performance.now();
    let best = null, area = 0, skipped = false;
    for (const v of document.querySelectorAll("video")) {
      if (v.paused || v.readyState < 2 || !v.videoWidth) continue;
      if (skip.has(v)) { skipped = true; continue; }
      const r = v.getBoundingClientRect(), a = r.width * r.height;
      if (a > area) { area = a; best = v; }
    }
    if (!best || area < 14400) tainted = skipped && !best;
    if (best && area >= 14400) {
      if (!cv) { cv = document.createElement("canvas"); cv.width = 32; cv.height = 18; g2 = cv.getContext("2d", {willReadFrequently: true}); }
      try {
        g2.drawImage(best, 0, 0, 32, 18);
        const d = g2.getImageData(0, 0, 32, 18).data, out = new Uint8Array(576);
        for (let i = 0; i < 576; i++) out[i] = (d[4 * i] * 77 + d[4 * i + 1] * 150 + d[4 * i + 2] * 29) >> 8;
        frame = out; frameNew = true; tainted = false;
      } catch (_) { tainted = true; frame = null; skip.add(best); }
    }
    cost += performance.now() - t0; samples++;
  }
  const frameTimer = setInterval(sample, SAMPLE_MS);
  function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  window[K] = {
    state() { return {sources: seen.size, ctx: ctx ? ctx.state : null}; },
    take() {
      const screen = {frame: frameNew && frame ? b64(frame) : "", tainted, cost, samples};
      frameNew = false;
      if (!chunks.length) return {pcm: "", sources: seen.size, dropped, screen};
      const n = chunks.reduce((a, c) => a + c.length, 0), all = new Int16Array(n);
      let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
      chunks = [];
      return {pcm: b64(new Uint8Array(all.buffer)), sources: seen.size, dropped, screen};
    },
    stop() { stopped = true; clearInterval(timer); clearInterval(frameTimer); for (const [, v] of seen) try { v.node.disconnect(); } catch (_) {}
             seen.clear(); chunks = []; if (ctx) ctx.close(); ctx = null; delete window[K]; return true; },
  };
  return window[K].state();
})()""".replace("SAMPLE_MS", "2000")
TAKE_JS = "window.__fusedListen ? window.__fusedListen.take() : null"
STOP_JS = "window.__fusedListen ? window.__fusedListen.stop() : true"


class TabSource:
    """What the tab plays, pulled from its isolated world (module docstring).
    ``feed(pcm16)`` gets 16 kHz mono signed 16-bit PCM on this source's
    thread; ``left(why)`` once when the page left the site or went away."""

    def __init__(self, owner, vid: str, site: str, feed, left):
        self.owner, self.vid, self.site = owner, vid, site
        self._feed, self._left = feed, left
        self._stop = threading.Event()
        self._ctx = None
        #: `on_frame(frame_bytes, info)` for each new screen sample (D1766);
        #: set by the session.
        self.on_frame = None
        self._thread = threading.Thread(target=self._run, name="listen-tab", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _call(self, method: str, params: dict) -> dict:
        return self.owner.devtools(self.vid, method, params, timeout=5.0)

    def _inject(self) -> bool:
        from fused_render import browser_policy as bp
        from fused_render.shell import browser_sites

        state = _main(lambda: self.owner.view_state(self.vid))
        if state is None:
            self._left("closed")
            return False
        url = state.get("url") or ""
        if not bp.is_web_url(url) or browser_sites.site_key(url) != self.site:
            self._left("moved")  # another site: the switch was for this one
            return False
        tree = self._call("Page.getFrameTree", {})
        frame = ((tree.get("frameTree") or {}).get("frame") or {}).get("id")
        world = self._call("Page.createIsolatedWorld", {"frameId": frame, "worldName": "fused-listen"})
        self._ctx = world.get("executionContextId")
        self._call("Runtime.evaluate", {"expression": CAPTURE_JS, "contextId": self._ctx,
                                        "returnByValue": True})
        return True

    def _run(self) -> None:
        misses = 0
        while not self._stop.is_set():
            try:
                if self._ctx is None and not self._inject():
                    return
                got = self._call("Runtime.evaluate", {"expression": TAKE_JS, "contextId": self._ctx,
                                                      "returnByValue": True})
                value = (got.get("result") or {}).get("value")
                if value is None or "exceptionDetails" in got:
                    self._ctx = None  # a new document: inject again
                else:
                    misses = 0
                    pcm = value.get("pcm") or ""
                    if pcm:
                        self._feed(base64.b64decode(pcm))
                    screen = value.get("screen")
                    if isinstance(screen, dict) and self.on_frame is not None:
                        raw = screen.get("frame") or ""
                        self.on_frame(base64.b64decode(raw) if raw else b"", screen)
            except RuntimeError as exc:
                # The world went with a navigation ("Cannot find context"), or
                # the tab is gone (`has_view` decides at the next inject).
                self._ctx = None
                misses += 1
                if misses > 20:
                    logger.info("listen: tab capture gave up (%s)", type(exc).__name__)
                    self._left("error")
                    return
            except Exception:  # noqa: BLE001 — never kill the app's thread pool
                logger.debug("listen: tab capture step failed", exc_info=True)
                self._ctx = None
                misses += 1
            self._stop.wait(PULL_S)
        if self._ctx is not None:
            try:
                self._call("Runtime.evaluate", {"expression": STOP_JS, "contextId": self._ctx})
            except Exception:  # noqa: BLE001 — the page may be gone already
                pass


def _main(fn):
    from fused_render import browser_views

    return browser_views.run_on_main(fn, 5.0)


class MicSource:
    """The person's microphone through AVAudioEngine, converted to 16 kHz
    mono 16-bit. Needs macOS's microphone permission (asked by `Session`
    first, `browser_media_access`); never started in tests."""

    def __init__(self, feed):
        self._feed = feed
        self._engine = None

    def start(self) -> None:
        import AVFoundation as av

        engine = av.AVAudioEngine.alloc().init()
        node = engine.inputNode()
        source = node.outputFormatForBus_(0)
        target = av.AVAudioFormat.alloc().initWithCommonFormat_sampleRate_channels_interleaved_(
            av.AVAudioPCMFormatInt16, float(RATE), 1, True)
        converter = av.AVAudioConverter.alloc().initFromFormat_toFormat_(source, target)
        if converter is None:
            raise RuntimeError("the microphone's format cannot be converted")

        def tap(buffer, when):
            pcm = convert_buffer(converter, buffer, source, target)
            if pcm:
                self._feed(pcm)

        node.installTapOnBus_bufferSize_format_block_(0, 4096, source, tap)
        ok, err = engine.startAndReturnError_(None)
        if not ok:
            node.removeTapOnBus_(0)
            raise RuntimeError("the microphone did not start")
        self._engine = engine

    def stop(self) -> None:
        engine, self._engine = self._engine, None
        if engine is not None:
            try:
                engine.inputNode().removeTapOnBus_(0)
                engine.stop()
            except Exception:  # noqa: BLE001
                logger.debug("listen: microphone stop failed", exc_info=True)


def convert_buffer(converter, buffer, source, target) -> bytes:
    """One AVAudioPCMBuffer in ``source`` format as 16 kHz mono 16-bit bytes
    (``target``), through ``converter``. Separate so a test can feed a
    synthetic buffer (no microphone)."""
    import AVFoundation as av

    frames = int(buffer.frameLength())
    if frames <= 0:
        return b""
    ratio = target.sampleRate() / source.sampleRate()
    out = av.AVAudioPCMBuffer.alloc().initWithPCMFormat_frameCapacity_(target, int(frames * ratio) + 32)
    fed = [False]

    def give(count, status):
        if fed[0]:
            return None, av.AVAudioConverterInputStatus_NoDataNow
        fed[0] = True
        return buffer, av.AVAudioConverterInputStatus_HaveData

    status, err = converter.convertToBuffer_error_withInputFromBlock_(out, None, give)
    n = int(out.frameLength())
    if n <= 0 or status == av.AVAudioConverterOutputStatus_Error:
        return b""
    return bytes(out.int16ChannelData()[0].as_buffer(n))


# ---- the recogniser ---------------------------------------------------------------------


def why_stopped(kind: str | None, message: str | None = None, returncode: int | None = None) -> str:
    """The reason the speech engine stopped, as one plain line for the tab's
    "Can't listen" line: from the helper's last word (`done`'s error type and
    message), else from how its process ended."""
    message = _clean(message)[:160] if message else ""
    if kind == "model_loading":
        return "Apple's speech model is still downloading for this Mac; try again in a few minutes."
    if kind == "unavailable":
        return (message[0].upper() + message[1:] + ".") if message else \
            "Apple's speech model is not supported on this Mac or macOS version."
    if kind == "bad_request" and message:
        return message[0].upper() + message[1:] + "."
    if kind:
        return "The speech engine failed: %s." % message if message else "The speech engine failed."
    if returncode is not None and returncode < 0:
        # Killed by a signal with no last word: macOS ends a process that
        # touches a privacy-protected service it was refused.
        return ("macOS stopped the speech engine: allow Speech Recognition and the Microphone "
                "for Fused Render in System Settings → Privacy & Security.")
    if returncode:
        return "The speech engine quit unexpectedly (code %d)." % returncode
    return "The speech engine stopped."


class AppleRecognizer:
    """Apple's on-device SpeechAnalyzer through `fused-apple-ai listen`
    (ai/apple/helper/main.swift): PCM in on stdin, NDJSON text out. Calls
    ``on_segment(start_s, end_s, text, final)`` and ``on_state(state,
    detail)`` ("ready" | "installing" | "error" | "done") from its reader
    thread. Text only ever comes back; nothing is stored here."""

    def __init__(self, on_segment, on_state, locale: str | None = None):
        self._on_segment, self._on_state, self._locale = on_segment, on_state, locale
        self._proc: subprocess.Popen | None = None
        self._lock = threading.Lock()
        self._killed = False

    @staticmethod
    def problem() -> str | None:
        """Why Apple's recogniser cannot run here, or None."""
        from fused_render.ai.apple import host

        why = host.platform_problem()
        if why:
            return "Transcribing on this Mac needs macOS 26 on Apple silicon."
        problems: list = []
        if host.helper_path(problems) is None:
            return "The speech engine is missing from this copy of the app."
        return None

    def start(self) -> None:
        from fused_render.ai.apple import host

        request = json.dumps({"locale": self._locale} if self._locale else {})
        self._proc = subprocess.Popen([host._binary(), "listen", request], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        threading.Thread(target=self._read, name="listen-stt", daemon=True).start()

    def _read(self) -> None:
        proc = self._proc
        ended = False
        for raw in proc.stdout:
            try:
                f = json.loads(raw)
            except ValueError:
                continue
            kind = f.get("type")
            if kind == "segment":
                self._on_segment(float(f.get("start") or 0), float(f.get("end") or 0),
                                 str(f.get("text") or ""), bool(f.get("final")))
            elif kind == "ready":
                self._on_state("ready", None)
            elif kind == "assets":
                self._on_state("installing", None)
            elif kind == "done":
                ended = True
                err = f.get("error") if isinstance(f.get("error"), dict) else {}
                if f.get("ok"):
                    self._on_state("done", None)
                else:
                    self._on_state("error", why_stopped(str(err.get("type") or "ai_error"), err.get("message")))
        code = proc.wait()
        if not ended and not self._killed:
            # Killed or crashed with no last word (macOS refusing a
            # permission kills the process): the session must not sit on
            # "Listening" hearing nothing, and says why it can tell.
            self._on_state("error", why_stopped(None, None, code))

    def write(self, pcm: bytes) -> None:
        with self._lock:
            proc = self._proc
            if proc is None or proc.stdin is None:
                return
            try:
                proc.stdin.write(pcm)
                proc.stdin.flush()
            except (BrokenPipeError, ValueError, OSError):
                self._proc = None

    def close(self) -> None:
        """End of audio: the helper finalizes what it heard, then exits."""
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.stdin.close()
        except OSError:
            pass

        def reap():
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.terminate()

        threading.Thread(target=reap, name="listen-stt-reap", daemon=True).start()

    def kill(self) -> None:
        """Stop now, finalizing nothing (the preference went off)."""
        self._killed = True
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.kill()
        except OSError:
            pass


#: Swapped by tests (a stub recogniser, a wav-fed microphone).
FACTORIES = {"recognizer": AppleRecognizer, "tab": TabSource, "mic": MicSource}


# ---- the shared screen changing (D1766) -------------------------------------------------

#: How often the page samples its largest video (seconds; CAPTURE_JS's SAMPLE_MS).
SAMPLE_S = 2.0
FRAME_BYTES = 32 * 18


def frame_diff(a: bytes, b: bytes) -> float:
    """Mean absolute difference (0-255) of two 32x18 grayscale frames."""
    if len(a) != len(b) or not a:
        return 255.0
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


class ScreenWatch:
    """A slide change, from tiny frames: a big step (>= HIGH) starts a
    change; the first quiet step after it (<= LOW) is the change settled,
    and when the settled frame differs a lot from the one before the change
    it is ONE marker. A still screen gives none; a moving one (a camera)
    never settles, so gives none either. A still screen drifting slowly is
    followed (its reference moves while quiet)."""

    HIGH = 14.0
    LOW = 3.0

    def __init__(self):
        self.ref: bytes | None = None
        self.prev: bytes | None = None
        self.moving = False

    def feed(self, frame: bytes, t: float) -> float | None:
        """The marker's time when this frame ends a change, else None."""
        if len(frame) != FRAME_BYTES:
            return None
        if self.prev is None:
            self.prev = self.ref = frame
            return None
        step = frame_diff(frame, self.prev)
        self.prev = frame
        if step >= self.HIGH:
            self.moving = True
            return None
        if step > self.LOW:
            return None
        if self.moving:
            self.moving = False
            changed = frame_diff(frame, self.ref) >= self.HIGH
            self.ref = frame
            return t if changed else None
        self.ref = frame
        return None


# ---- one tab's listening ----------------------------------------------------------------


class Session:
    """The switch of one browser tab while it is on (module docstring)."""

    def __init__(self, owner, vid: str, url: str, profile: str | None, by: str):
        from fused_render.shell import browser_sites

        self.owner, self.vid, self.url, self.profile, self.by = owner, vid, url, profile, by
        self.site = browser_sites.site_key(url) or "page"
        self.started = time.time()
        self.state, self.detail = STARTING, None
        self.segments: deque = deque(maxlen=MAX_SEGMENTS)
        self.partial: dict = {}
        self.next_id = 1
        self.file: str | None = None
        self._lock = threading.RLock()
        self._sources: list = []
        self._recs: dict = {}
        self._clock0: dict = {}
        self._closed = False
        self._screen = ScreenWatch()
        self.screen = {"samples": 0, "cost_ms": 0.0, "tainted": False, "markers": 0}
        #: Closed because listening is no longer allowed: not a word more
        #: is kept, not even the recognisers' last lines.
        self._hard = False

    # -- running
    def start(self) -> None:
        rec_cls = FACTORIES["recognizer"]
        why = rec_cls.problem() if hasattr(rec_cls, "problem") else None
        if why:
            self._set(ERROR, why)
            return
        self._open(WHO_TAB)
        tab = FACTORIES["tab"](self.owner, self.vid, self.site, lambda pcm: self._feed(WHO_TAB, pcm),
                               self._left)
        self._sources.append(tab)
        tab.on_frame = self._frame
        tab.start()
        tell_others_on_call(self)
        self._start_mic()

    def _open(self, who: str) -> None:
        rec = FACTORIES["recognizer"](
            lambda s, e, text, final: self._segment(who, s, e, text, final),
            lambda st, detail: self._rec_state(who, st, detail))
        self._recs[who] = rec
        self._clock0[who] = time.time()
        rec.start()

    def _start_mic(self) -> None:
        """The person's microphone, after macOS's own yes (asked once, by the
        app, when macOS has not decided; `browser_media_access`)."""
        from fused_render import browser_media_access as media

        def go() -> None:
            if self._closed:
                return
            try:
                self._open(WHO_MIC)
                mic = FACTORIES["mic"](lambda pcm: self._feed(WHO_MIC, pcm))
                mic.start()
                self._sources.append(mic)
            except Exception:  # noqa: BLE001 — the tab's side still listens
                logger.info("listen: the microphone did not start")
                self._note("Your microphone is not heard: it did not start.")

        if FACTORIES["mic"] is not MicSource:
            go()  # a test's microphone needs no permission
            return
        st = media.status("microphone")
        if st == "granted":
            go()
        elif st == "denied":
            self._note("Your microphone is not heard: allow it in System Settings → "
                       "Privacy & Security → Microphone.")
        else:
            self._set(STARTING, "Allow the microphone for Fused Render to include your voice.")
            media.ensure(["microphone"], lambda ok, refused: go() if ok else self._note(
                "Your microphone is not heard: allow it in System Settings → Privacy & Security → Microphone."))

    def _feed(self, who: str, pcm: bytes) -> None:
        rec = self._recs.get(who)
        if rec is not None and not self._closed:
            rec.write(pcm)

    def _left(self, why: str) -> None:
        stop(self.owner, self.vid, {"closed": "closed", "moved": "left the page"}.get(why, why))

    def _rec_state(self, who: str, st: str, detail) -> None:
        if self._closed:
            return
        if st == "ready" and self.state == STARTING:
            self._set(LISTENING, self.detail if self.detail and "microphone" in self.detail else None)
        elif st == "installing":
            self._set(STARTING, "Getting Apple's speech model for this Mac (once)…")
        elif st == "error":
            logger.info("listen: the recogniser failed for %s", who)
            if who == WHO_MIC and self.state == LISTENING:
                # The call's side still works: only your voice goes unheard.
                self._recs.pop(WHO_MIC, None)
                self._note("Your voice is not transcribed: %s" % (_clean(detail)[:160] if detail else
                                                                    "the speech engine stopped for the microphone."))
            else:
                why = _clean(detail)[:200] if detail else "The speech engine failed."
                self._set(ERROR, "%s Turn Listen off and on to retry." % why)

    def _note(self, line: str) -> None:
        with self._lock:
            self.detail = line
        self._tell()

    # -- the shared screen (D1766)
    def _frame(self, frame: bytes, info: dict) -> None:
        if self._closed:
            return
        tainted = bool(info.get("tainted"))
        if tainted and not self.screen["tainted"]:
            logger.info("listen: tab %s video frames are cross-origin; screen changes not watched", self.vid)
        self.screen.update(samples=int(info.get("samples") or 0),
                           cost_ms=round(float(info.get("cost") or 0), 2), tainted=tainted)
        if not frame:
            return
        at = self._screen.feed(frame, time.time())
        if at is not None:
            self.screen_changed(at)

    def screen_changed(self, t: float) -> None:
        """One "[screen changed HH:MM:SS]" line in the transcript."""
        stamp = time.strftime("%H:%M:%S", time.localtime(t))
        seg = {"t": round(t, 2), "who": "Screen", "text": "[screen changed %s]" % stamp,
               "final": True, "kind": "screen"}
        with self._lock:
            if self._closed:
                return
            seg["id"] = self.next_id
            self.next_id += 1
            self.segments.append(seg)
            self.screen["markers"] += 1
        self._write(seg)
        _publish({"type": "screen", "tab": self.key(), "site": self.site, "segment": dict(seg)})

    # -- segments
    def _segment(self, who: str, start_s: float, end_s: float, text: str, final: bool) -> None:
        text = _clean(text)
        if not text or self._hard or self._closed and not final:
            return
        t = self._clock0.get(who, self.started) + max(0.0, start_s)
        seg = {"t": round(t, 2), "who": who, "text": text, "final": final}
        with self._lock:
            if self.state == STARTING:
                self.state = LISTENING
            if not final:
                self.partial[who] = seg
            else:
                self.partial.pop(who, None)
                if who == WHO_MIC and self._echo(seg):
                    return
                seg["id"] = self.next_id
                self.next_id += 1
                self.segments.append(seg)
        if final:
            self._write(seg)
        _publish({"type": "segment", "tab": self.key(), "site": self.site, "segment": dict(seg)})

    def _echo(self, seg: dict) -> bool:
        for other in reversed(self.segments):
            if seg["t"] - other["t"] > ECHO_WINDOW_S * 3:
                break
            if (other["who"] == WHO_TAB and abs(other["t"] - seg["t"]) <= ECHO_WINDOW_S
                    and difflib.SequenceMatcher(None, other["text"].lower(), seg["text"].lower()).ratio() >= ECHO_RATIO):
                return True
        return False

    def _write(self, seg: dict) -> None:
        """One final line into the person's transcript file."""
        try:
            path = self.file or self._file_path()
            fresh = not os.path.exists(path)
            if fresh:
                os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as fh:
                if fresh:
                    fh.write("# Call on %s, %s\n\n" % (self.site, time.strftime("%Y-%m-%d %H:%M", time.localtime(self.started))))
                if seg.get("kind") == "screen":
                    fh.write("- %s _screen changed_\n" % time.strftime("%H:%M:%S", time.localtime(seg["t"])))
                else:
                    fh.write("- %s **%s:** %s\n" % (time.strftime("%H:%M:%S", time.localtime(seg["t"])),
                                                     seg["who"], seg["text"].replace("\n", " ")))
            self.file = path
        except OSError:
            logger.info("listen: the transcript file could not be written")

    def _file_path(self) -> str:
        from fused_render.shell import browser_profiles

        row = browser_profiles.resolve(self.profile) if browser_profiles.enabled() else None
        base = row["path"] if row and row.get("path") else browser_profiles.browser_dir()
        day = time.strftime("%Y-%m-%d", time.localtime(self.started))
        name = "%s-%s.md" % (day, re.sub(r"[^a-z0-9._-]+", "-", self.site.lower()).strip("-") or "page")
        return os.path.join(base, "calls", name)

    # -- state
    def key(self) -> str:
        return self.vid

    def _set(self, state: str, detail) -> None:
        with self._lock:
            if self._closed and state != OFF:
                return
            self.state, self.detail = state, detail
        logger.info("listen: tab %s %s", self.vid, state)
        self._tell()
        _publish({"type": "state", "tab": self.key(), "site": self.site, "state": state})

    def _tell(self) -> None:
        from fused_render import browser_policy as bp

        event = bp.listen_event(self.vid, self.state, self.detail, self.site)
        owner = self.owner
        try:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(lambda: owner.enabled and owner.has_view(self.vid) and owner._emit(event))
        except Exception:  # noqa: BLE001 — no AppKit (tests): nothing to tell
            pass

    def close(self, reason: str, hard: bool = False) -> None:
        """Off: the sources stop; the recognisers finalize their last lines
        into the file, or with ``hard`` (the preference went off) are killed
        and nothing more is kept."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._hard = hard
        for src in self._sources:
            try:
                src.stop()
            except Exception:  # noqa: BLE001
                logger.debug("listen: a source did not stop", exc_info=True)
        # Closing the recognisers' input makes them finalize: their last lines
        # still land in the file (the session is closed for everything else).
        for rec in self._recs.values():
            try:
                ((hard and getattr(rec, "kill", None)) or rec.close)()
            except Exception:  # noqa: BLE001
                logger.debug("listen: a recogniser did not close", exc_info=True)
        with self._lock:
            self.state, self.detail = OFF, None
            self.partial.clear()
        logger.info("listen: tab %s off (%s)", self.vid, reason)
        self._tell()
        _publish({"type": "state", "tab": self.key(), "site": self.site, "state": OFF})

    def snapshot(self) -> dict:
        with self._lock:
            return {"state": self.state, "detail": self.detail, "site": self.site,
                    "since": self.started, "lines": len(self.segments), "file": self.file,
                    "screen": dict(self.screen)}


# ---- the module's API -------------------------------------------------------------------

_SESSIONS: dict = {}  # (id(owner), vid) -> Session
_LOCK = threading.Lock()
_SUBSCRIBERS: list = []


def subscribe(fn):
    """``fn(event)`` for every live event, on the thread that made it:
    {"type": "segment", "tab", "site", "segment": {id?, t, who, text, final}}
    or {"type": "state", "tab", "site", "state"}. Returns the unsubscribe.
    For later steps (suggestion pills, D1764); the model never gets these."""
    _SUBSCRIBERS.append(fn)
    return lambda: _SUBSCRIBERS.remove(fn) if fn in _SUBSCRIBERS else None


def _publish(event: dict) -> None:
    for fn in list(_SUBSCRIBERS):
        try:
            fn(event)
        except Exception:  # noqa: BLE001 — a listener never breaks listening
            logger.debug("listen: a subscriber failed", exc_info=True)


def tab_listening(vid: str) -> bool:
    """Is view ``vid``'s switch on (starting or listening) in any window? The
    call pills' privacy gate (D1765)."""
    with _LOCK:
        sessions = [s for (_oid, v), s in _SESSIONS.items() if v == vid]
    return any(s.state in (STARTING, LISTENING) and not s._closed for s in sessions)


def session_of(owner, vid: str) -> Session | None:
    with _LOCK:
        return _SESSIONS.get((id(owner), vid))


def start(owner, vid: str, by: str = "person") -> dict:
    """Turn the switch on for view ``vid`` of window ``owner``. Main thread
    (the bar's switch) or a server thread (the chat's tool, through
    `run_on_main`). Returns the tab's state; a refusal is ``{"error"}``."""
    if not enabled():
        return {"error": NOT_ENABLED}
    from fused_render import browser_policy as bp

    state = owner.view_state(vid)
    if state is None:
        return {"error": NO_TAB}
    url = state.get("url") or ""
    if not bp.is_web_url(url):
        return {"error": NO_PAGE}
    with _LOCK:
        held = _SESSIONS.get((id(owner), vid))
        if held is not None:
            return held.snapshot()
        entry = owner._views.get(vid)
        session = Session(owner, vid, url, getattr(entry, "profile", None), by)
        _SESSIONS[(id(owner), vid)] = session
    _ensure_watch()
    session._set(STARTING, None)
    try:
        # The call's suggestion pills hear its lines from now on (D1765).
        from fused_render import browser_live_pills

        browser_live_pills.ensure()
    except Exception:  # noqa: BLE001 — no pills is fine, listening goes on
        logger.debug("listen: call pills not installed", exc_info=True)
    try:
        session.start()
    except Exception:  # noqa: BLE001 — a broken start is an error line, not a crash
        logger.exception("listen: start failed")
        session._set(ERROR, "Listening could not start.")
    return session.snapshot()


def stop(owner, vid: str, reason: str = "off") -> bool:
    """Turn the switch off (the person, the chat, the tab closing or leaving
    its site). Any thread."""
    with _LOCK:
        session = _SESSIONS.pop((id(owner), vid), None)
    if session is None:
        return False
    session.close(reason)
    return True


def stop_all(reason: str = "off", hard: bool = False) -> int:
    """Every tab's switch off, in every window. Any thread. Returns how many."""
    with _LOCK:
        sessions = list(_SESSIONS.values())
        _SESSIONS.clear()
    for session in sessions:
        try:
            session.close(reason, hard=hard)
        except Exception:  # noqa: BLE001 — the others still stop
            logger.debug("listen: a session did not close", exc_info=True)
    return len(sessions)


def stop_if_disabled() -> int:
    """The preference or Browser tabs is off: every session ends now, hard
    (SPEC BT-26: nothing records while it is off). Any thread."""
    if enabled():
        return 0
    return stop_all("preference off", hard=True)


#: How often the watchdog re-reads the preferences while a tab listens (a
#: write from another process, or one that missed the direct call).
WATCH_S = 1.0
_WATCH: dict = {"thread": None}


def _watch() -> None:
    while True:
        time.sleep(WATCH_S)
        with _LOCK:
            if not _SESSIONS:
                _WATCH["thread"] = None
                return
        try:
            stop_if_disabled()
            # …and the call's pills, when their own switch went off (D1765).
            live = sys.modules.get("fused_render.browser_live_pills")
            if live is not None:
                live.stop_if_disabled()
        except Exception:  # noqa: BLE001 — the watchdog never dies on one bad read
            logger.debug("listen: watchdog step failed", exc_info=True)


def _ensure_watch() -> None:
    with _LOCK:
        t = _WATCH["thread"]
        if t is not None and t.is_alive():
            return
        t = threading.Thread(target=_watch, name="listen-watch", daemon=True)
        _WATCH["thread"] = t
    t.start()


def view_closed(owner, vid: str) -> None:
    """The tab is closing (or its window): its switch goes off for good."""
    stop(owner, vid, "closed")


def transcript(owner, vid: str, since: int = 0) -> dict:
    """What the chat reads (`browser_transcript`): the final lines after id
    ``since`` and the words being heard now, while the switch is on. Off is a
    refusal: no text reaches the model then, nor while the preference or
    Browser tabs is off (which ends the session too)."""
    if stop_if_disabled() or not enabled():
        return {"error": NOT_ENABLED}
    session = session_of(owner, vid)
    if session is None or session.state == OFF:
        return {"error": OFF_NOTE}
    with session._lock:
        lines = [dict(s) for s in session.segments if s["id"] > since]
        partial = [dict(p) for p in session.partial.values()]
        state, detail = session.state, session.detail
    out_lines, size = [], 0
    for seg in reversed(lines):
        size += len(seg["text"]) + 24
        if size > MAX_ANSWER_CHARS:
            break
        out_lines.append(seg)
    out_lines.reverse()
    for seg in out_lines + partial:
        seg["time"] = time.strftime("%H:%M:%S", time.localtime(seg.pop("t")))
    out = {"listening": state == LISTENING, "state": state, "site": session.site,
           "lines": out_lines, "hearing_now": partial,
           "next_since": lines[-1]["id"] if lines else since}
    if len(out_lines) < len(lines):
        out["cut"] = "Older lines were left out; the person's transcript file has them all."
    if detail:
        out["note"] = detail
    return out


def listening_views(owner) -> list:
    """The view ids of window ``owner`` whose switch is on."""
    with _LOCK:
        return [vid for (oid, vid) in _SESSIONS if oid == id(owner)]


# ---- the chat's tools (`browser_listen`, `browser_transcript`) -------------------------


class Refused(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _candidate_tabs(main, chat: str) -> list:
    """The tabs a chat's listen call may mean, best first: the tab it is
    bound to or was started on (`browser_drive`'s rule, D1745), then the tab
    on screen."""
    from fused_render import browser_drive as drive

    out = []
    for find in (lambda: drive._bound_tab(main, chat, "read"), lambda: drive._chat_tab(main, chat),
                 lambda: drive._find_tab(main)):
        try:
            tab = find()
        except drive.Refused:
            tab = None
        if tab is not None and all((t.owner, t.vid) != (tab.owner, tab.vid) for t in out):
            out.append(tab)
    return out


def tool(body: dict, main=None) -> dict:
    """`{op: "on" | "off" | "transcript", since?, chat?}` from the chat's tools
    (route `POST /api/browser/listen`). Server thread. Raises Refused.
    `on` arrives here only after the person approved it on the card; the
    transcript is pre-allowed and refused unless the tab's switch is on."""
    body = body if isinstance(body, dict) else {}
    op = body.get("op")
    if op not in ("on", "off", "transcript"):
        raise Refused("op must be one of: on, off, transcript")
    if not enabled():
        raise Refused(NOT_ENABLED, 403)
    from fused_render import browser_drive as drive

    if main is None:
        why = drive.available()
        if why:
            raise Refused(why, 503)
        main = drive._engine_main()
    chat = body.get("chat")
    chat = chat if isinstance(chat, str) and drive._CHAT_RE.match(chat) else ""
    tabs = _candidate_tabs(main, chat)
    if op == "transcript":
        since = body.get("since")
        since = since if isinstance(since, int) and not isinstance(since, bool) and since >= 0 else 0
        for tab in tabs:
            if session_of(tab.owner, tab.vid) is not None:
                out = transcript(tab.owner, tab.vid, since)
                if "error" in out:
                    raise Refused(out["error"], 409)
                return out
        raise Refused(OFF_NOTE, 409)
    if not tabs:
        raise Refused(NO_TAB, 409)
    tab = tabs[0]
    if op == "off":
        main(lambda: stop(tab.owner, tab.vid, "off"))
        return {"listening": False, "state": OFF}
    out = main(lambda: start(tab.owner, tab.vid, by="chat"))
    if out.get("error"):
        raise Refused(out["error"], 409)
    drive._bind(chat, tab)
    return {"listening": out["state"] == LISTENING, **out,
            "note": ("The person sees that you are listening. Read what is said with "
                     "browser_transcript (pass next_since back as since).")}
