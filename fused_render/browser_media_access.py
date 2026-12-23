"""macOS's own gate on the camera and the microphone, for browser tabs (D1750).

A web page's getUserMedia passes two gates: the reader's yes in the app
(`browser_views.BrowserViews.request_permissions`), then macOS (TCC). The
engine's capture runs in a helper process, which cannot ask macOS itself
the way a browser's main process does; so, after the reader's yes, THIS
process asks — once, with the app's NSCameraUsageDescription /
NSMicrophoneUsageDescription — before the page gets the device. A kind
macOS already refused is reported, never silently failed: the caller tells
the reader where to turn it on.

Status reads never raise a system dialog; only `ensure` for a kind macOS
has not decided yet does, and that is the one question macOS asks."""
from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

#: AVMediaTypeVideo / AVMediaTypeAudio, by kind.
MEDIA_TYPES = {"camera": "vide", "microphone": "soun"}
#: What a kind is called in System Settings → Privacy & Security.
SETTINGS_NAMES = {"camera": "Camera", "microphone": "Microphone"}
#: The System Settings pane of each kind.
SETTINGS_URLS = {
    "camera": "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
    "microphone": "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
}

# AVAuthorizationStatus
_NOT_DETERMINED, _RESTRICTED, _DENIED, _AUTHORIZED = 0, 1, 2, 3


def _avf():
    import AVFoundation

    return AVFoundation


def status(kind: str) -> str:
    """"granted", "denied" (refused or restricted), "ask" (not decided), or
    "granted" for a kind macOS does not gate. Never shows anything."""
    media = MEDIA_TYPES.get(kind)
    if media is None:
        return "granted"
    try:
        value = int(_avf().AVCaptureDevice.authorizationStatusForMediaType_(media))
    except Exception:  # noqa: BLE001 — no AVFoundation: the engine finds out itself
        logger.warning("browser: could not read the %s permission", kind, exc_info=True)
        return "granted"
    if value == _AUTHORIZED:
        return "granted"
    if value == _NOT_DETERMINED:
        return "ask"
    return "denied"


def _request(kind: str, answer) -> None:
    """macOS's own question for ``kind``; ``answer(granted)`` on any thread."""
    _avf().AVCaptureDevice.requestAccessForMediaType_completionHandler_(
        MEDIA_TYPES[kind], lambda granted: answer(bool(granted)))


def _main(fn, *args) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callAfter(fn, *args)


def ensure(kinds, done) -> None:
    """Every gated kind of ``kinds`` granted by macOS, asking for the ones
    not decided yet, one after another. ``done(ok, refused_kind)`` once, on
    the main thread: (True, None), or (False, the first kind macOS refused)."""
    todo = [k for k in kinds if k in MEDIA_TYPES]

    def step(i: int) -> None:
        if i >= len(todo):
            done(True, None)
            return
        kind = todo[i]
        st = status(kind)
        if st == "granted":
            step(i + 1)
        elif st == "denied":
            logger.info("browser: macOS refuses the %s to this app", kind)
            done(False, kind)
        else:
            def answered(granted: bool) -> None:
                logger.info("browser: macOS %s the %s", "granted" if granted else "refused", kind)
                _main(step, i + 1) if granted else _main(done, False, kind)
            try:
                _request(kind, answered)
            except Exception:  # noqa: BLE001 — never strands the page's request
                logger.warning("browser: could not ask macOS for the %s", kind, exc_info=True)
                done(False, kind)

    step(0)
