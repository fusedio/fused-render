"""THE SHARED SCREEN CHANGING (SPEC §58 BT-28, D1783), for `browser_listen`.

While a tab listens, a small script in an ISOLATED world of the page
(`SCREEN_JS`; the page cannot see it — apart from the call-audio hook, which
must run in the main world, D1786) samples the largest playing <video> (the
shared screen or the main speaker) every SAMPLE_S into a 32x18 grayscale
canvas that never enters the page. `Sampler.step` pulls the 576 bytes over
DevTools with each audio pull; `ScreenWatch` turns a big change that settles
into one marker. No picture is ever sent to the model by this.
"""
from __future__ import annotations

import base64

#: How often the page samples its largest video (seconds; SCREEN_JS's interval).
SAMPLE_S = 2.0
FRAME_BYTES = 32 * 18

#: Runs in an ISOLATED world of the page (`Page.createIsolatedWorld`): the
#: page's scripts cannot see it. The largest playing <video>, 32x18 gray,
#: every SAMPLE_S; a video found cross-origin once is never drawn again (a
#: draw costs tens of ms on a decoded frame).
SCREEN_JS = r"""(() => {
  const K = "__fusedScreen";
  if (window[K]) return true;
  let cv = null, g2 = null, frame = null, frameNew = false, tainted = false, cost = 0, samples = 0;
  const skip = new WeakSet();
  function sample() {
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
    take() { const out = {frame: frameNew && frame ? b64(frame) : "", tainted, cost, samples}; frameNew = false; return out; },
    stop() { clearInterval(frameTimer); cv = null; g2 = null; frame = null; delete window[K]; return true; },
  };
  return true;
})()""".replace("SAMPLE_MS", str(int(SAMPLE_S * 1000)))
SCREEN_TAKE_JS = "window.__fusedScreen ? window.__fusedScreen.take() : null"
SCREEN_STOP_JS = "window.__fusedScreen ? window.__fusedScreen.stop() : true"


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



class Sampler:
    """The screen script of one view: its isolated world, made once per
    document, and its last sample. Any thread (DevTools calls)."""

    def __init__(self, owner, vid: str):
        self.owner, self.vid = owner, vid
        self.ctx = None

    def _dev(self, method: str, params: dict) -> dict:
        return self.owner.devtools(self.vid, method, params, timeout=5.0)

    def step(self) -> dict | None:
        """`{frame: bytes, tainted, cost, samples}`, or None (a new document:
        the world is made again next time)."""
        try:
            if self.ctx is None:
                tree = self._dev("Page.getFrameTree", {})
                frame = ((tree.get("frameTree") or {}).get("frame") or {}).get("id")
                world = self._dev("Page.createIsolatedWorld", {"frameId": frame, "worldName": "fused-screen"})
                self.ctx = world.get("executionContextId")
                self._dev("Runtime.evaluate", {"expression": SCREEN_JS, "contextId": self.ctx, "returnByValue": True})
            got = self._dev("Runtime.evaluate", {"expression": SCREEN_TAKE_JS, "contextId": self.ctx,
                                                 "returnByValue": True})
            value = (got.get("result") or {}).get("value")
            if not isinstance(value, dict) or "exceptionDetails" in got:
                self.ctx = None
                return None
            raw = value.get("frame") or ""
            value["frame"] = base64.b64decode(raw) if raw else b""
            return value
        except Exception:  # noqa: BLE001 — the audio goes on without it
            self.ctx = None
            return None

    def stop(self) -> None:
        if self.ctx is None:
            return
        try:
            self._dev("Runtime.evaluate", {"expression": SCREEN_STOP_JS, "contextId": self.ctx})
        except Exception:  # noqa: BLE001 — the page may be gone already
            pass
        self.ctx = None


# ---- ONE PICTURE OF THE SHARED SCREEN (D1798, `browser_call_screen`) -------------------

#: The picture's widest side, in image pixels.
PICTURE_MAX_SIDE = 1280
#: Run in an ISOLATED world: the box of the largest playing <video> (the
#: shared screen or the main speaker) in page CSS pixels, or null.
MAIN_VIDEO_JS = r"""(() => {
  let best = null, area = 0;
  for (const v of document.querySelectorAll("video")) {
    if (v.paused || v.readyState < 2 || !v.videoWidth) continue;
    const r = v.getBoundingClientRect(), a = r.width * r.height;
    if (a > area) { area = a; best = r; }
  }
  if (!best || area < 14400) return null;
  const x = Math.max(0, best.left), y = Math.max(0, best.top);
  const w = Math.min(innerWidth, best.right) - x, h = Math.min(innerHeight, best.bottom) - y;
  if (w < 120 || h < 90) return null;
  return {x: x + scrollX, y: y + scrollY, w, h};
})()"""


class Refused(Exception):
    """No picture: a private field could not be kept out of it."""


def capture_main_video(dev, max_side: int = PICTURE_MAX_SIDE, shrink=None):
    """ONE picture of the page's largest playing video, cropped to it, as
    ``(jpeg bytes, width, height)``, or None (no such video). ``dev(method,
    params) -> dict`` is one DevTools call on the tab (`owner.devtools`).

    The agent screenshot's blackout rules (`browser_drive._screenshot`,
    D1745) hold here too: a private field inside a closed shadow root that
    holds anything refuses the picture (here: any such field at all, it is
    never read); every other private field holding a value is covered by an
    opaque box first, and a field that could not be covered refuses it. The
    covers come off right after. Downscaled to ``max_side`` as JPEG
    (`browser_drive.shrink_jpeg`)."""
    import base64

    from fused_render import browser_drive as drive

    shrink = shrink or drive.shrink_jpeg
    tree = dev("Page.getFrameTree", {})
    frame = ((tree.get("frameTree") or {}).get("frame") or {}).get("id")
    world = dev("Page.createIsolatedWorld", {"frameId": frame, "worldName": "fused-screen-shot"})
    got = dev("Runtime.evaluate", {"expression": MAIN_VIDEO_JS, "contextId": world.get("executionContextId"),
                                   "returnByValue": True})
    box = (got.get("result") or {}).get("value")
    if not isinstance(box, dict) or not all(isinstance(box.get(k), (int, float)) for k in ("x", "y", "w", "h")):
        return None
    root = dev("DOM.getDocument", {"depth": -1, "pierce": True}).get("root") or {}
    if drive.closed_private_fields(root):
        raise Refused("a private field the page keeps out of reach")
    masked = (dev("Runtime.evaluate", {"expression": drive._MASK_JS, "returnByValue": True})
              .get("result") or {}).get("value") or {}
    try:
        if int(masked.get("held") or 0) != int(masked.get("covered") or 0):
            raise Refused("a private field could not be covered")
        shot = dev("Page.captureScreenshot", {"format": "png", "clip": {
            "x": float(box["x"]), "y": float(box["y"]), "width": float(box["w"]), "height": float(box["h"]),
            "scale": 1}})
    finally:
        try:
            dev("Runtime.evaluate", {"expression": drive._UNMASK_JS})
        except Exception:  # noqa: BLE001 — another document by now: the covers went with it
            pass
    png = base64.b64decode(shot.get("data") or "")
    if not png:
        return None
    return shrink(png, max_side)
