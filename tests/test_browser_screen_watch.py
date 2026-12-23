"""The screen-changed marker (D1783, SPEC BT-28): one marker per slide change
from synthetic 32x18 frames, none while still or moving, the marker as a
"Screen" line in the transcript and the file, and the page script's sampler
living in its own isolated world (`browser_screen`), apart from the
main-world audio hook.
"""
from fused_render import browser_listen as bl
from fused_render import browser_live_pills as lp


# ---- the shared screen changing (D1783) -------------------------------------------------


def _slide(v: int) -> bytes:
    return bytes([v]) * bl.FRAME_BYTES


def _noisy(v: int, k: int) -> bytes:
    return bytes((v + ((i * 7 + k) % 5)) % 256 for i in range(bl.FRAME_BYTES))


def test_one_marker_per_slide_change_none_while_still():
    w = bl.ScreenWatch()
    frames = [_slide(30)] * 5 + [_slide(200)] * 5 + [_slide(90)] * 4
    marks = [w.feed(f, float(i)) for i, f in enumerate(frames)]
    assert [i for i, m in enumerate(marks) if m is not None] == [6, 11]


def test_a_moving_picture_that_never_settles_gives_no_marker():
    w = bl.ScreenWatch()
    marks = [w.feed(_slide(40 if i % 2 else 160), float(i)) for i in range(20)]
    assert all(m is None for m in marks)


def test_small_noise_and_slow_drift_give_no_marker():
    w = bl.ScreenWatch()
    marks = [w.feed(_noisy(100 + i, i), float(i)) for i in range(40)]
    assert all(m is None for m in marks)


def test_a_flicker_back_to_the_same_slide_is_no_change():
    w = bl.ScreenWatch()
    frames = [_slide(50)] * 3 + [_slide(220)] + [_slide(50)] * 3
    assert all(w.feed(f, float(i)) is None for i, f in enumerate(frames))


class _Owner:
    enabled = True

    def __init__(self):
        self._views = {"w1": type("E", (), {"profile": None})()}

    def view_state(self, vid):
        return {"url": "https://meet.google.com/abc-defg-hij"} if vid in self._views else None

    def has_view(self, vid):
        return vid in self._views

    def _emit(self, event):
        return True


class _Rec:
    def __init__(self, on_segment, on_state):
        self.on_state = on_state

    @staticmethod
    def problem():
        return None

    def start(self):
        self.on_state("ready", None)

    def write(self, pcm):
        pass

    def close(self):
        pass


class _Src:
    made: list = []

    def __init__(self, *args):
        self.on_frame = None
        _Src.made.append(self)

    def start(self):
        pass

    def stop(self):
        pass


def test_a_slide_change_is_a_screen_line_in_the_transcript_and_file(monkeypatch, tmp_path):
    _Src.made.clear()
    monkeypatch.setattr(bl, "FACTORIES", {"recognizer": _Rec, "tab": _Src, "mic": _Src})
    monkeypatch.setattr(bl, "enabled", lambda: True)
    monkeypatch.setattr(bl.Session, "_file_path", lambda self: str(tmp_path / "call.md"))
    monkeypatch.setattr(lp, "ensure", lambda: None)
    bl._SESSIONS.clear()
    owner = _Owner()
    try:
        bl.start(owner, "w1")
        assert bl.tab_listening("w1")
        tab = _Src.made[0]
        assert tab.on_frame is not None
        for i, v in enumerate([30, 30, 30, 200, 200, 200]):
            tab.on_frame(_slide(v), {"samples": i + 1, "cost": 0.1 * (i + 1), "tainted": False})
        got = bl.transcript(owner, "w1")
        screen = [ln for ln in got["lines"] if ln["who"] == "Screen"]
        assert len(screen) == 1 and screen[0]["text"].startswith("[screen changed ")
        assert "_screen changed_" in (tmp_path / "call.md").read_text()
        snap = bl.session_of(owner, "w1").snapshot()["screen"]
        assert snap["markers"] == 1 and snap["samples"] == 6
        # A tainted video: no frame, logged once, no marker.
        tab.on_frame(b"", {"samples": 7, "cost": 0.7, "tainted": True})
        assert bl.session_of(owner, "w1").snapshot()["screen"]["tainted"] is True
    finally:
        bl.stop(owner, "w1")
        bl._SESSIONS.clear()
    assert not bl.tab_listening("w1")


def test_the_screen_script_lives_in_its_own_isolated_world_module():
    from fused_render import browser_screen

    js = browser_screen.SCREEN_JS
    assert "setInterval(sample, 2000)" in js and "clearInterval(frameTimer)" in js
    assert "getImageData(0, 0, 32, 18)" in js
    assert "appendChild" not in js                         # the canvas never enters the page
    assert "skip.add(best)" in js                          # a cross-origin video is drawn once, never again


class _DevOwner:
    def __init__(self, take):
        self.take, self.calls = take, []

    def devtools(self, vid, method, params, timeout=5.0):
        self.calls.append((method, params.get("contextId"), (params.get("expression") or "")[:30]))
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "F1"}}}
        if method == "Page.createIsolatedWorld":
            return {"executionContextId": 7}
        if "take()" in (params.get("expression") or ""):
            return {"result": {"value": dict(self.take)}}
        return {"result": {"value": True}}


def test_the_sampler_makes_its_world_once_and_hands_frames():
    import base64

    from fused_render import browser_screen

    owner = _DevOwner({"frame": base64.b64encode(_slide(9)).decode(), "tainted": False, "cost": 0.5, "samples": 3})
    s = browser_screen.Sampler(owner, "w1")
    a, b = s.step(), s.step()
    assert a["frame"] == _slide(9) and b["samples"] == 3
    assert [c[0] for c in owner.calls].count("Page.createIsolatedWorld") == 1
    assert all(c[1] == 7 for c in owner.calls if c[0] == "Runtime.evaluate")
    owner.take = None
    owner.devtools = lambda *a, **k: {"result": {"value": None}}
    assert s.step() is None and s.ctx is None       # a new document: the world goes


# ---- one picture of the shared screen (D1800) ------------------------------------------------


class _ShotDev:
    def __init__(self, box=None, masked=None, closed=False):
        import base64

        self.box, self.masked, self.closed, self.calls = box, masked or {"held": 0, "covered": 0}, closed, []
        self.png = base64.b64encode(b"\x89PNG fake").decode()

    def __call__(self, method, params):
        from fused_render import browser_drive as drive

        self.calls.append((method, params))
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "F1"}}}
        if method == "Page.createIsolatedWorld":
            return {"executionContextId": 9}
        if method == "DOM.getDocument":
            root = {"nodeName": "DIV", "shadowRoots": [{"shadowRootType": "closed", "children": [
                {"nodeName": "INPUT", "attributes": ["type", "password"], "backendNodeId": 4}]}]}
            return {"root": root if self.closed else {"nodeName": "BODY"}}
        if method == "Runtime.evaluate":
            expr = params["expression"]
            if params.get("contextId") == 9:
                return {"result": {"value": self.box}}
            if expr == drive._MASK_JS:
                return {"result": {"value": self.masked}}
            return {"result": {"value": True}}
        if method == "Page.captureScreenshot":
            return {"data": self.png}
        raise AssertionError(method)


def test_the_picture_is_cropped_to_the_main_video_with_the_screenshot_blackout_rules():
    import pytest

    from fused_render import browser_drive as drive
    from fused_render import browser_screen as bs

    shrunk = []
    dev = _ShotDev(box={"x": 10, "y": 20, "w": 800, "h": 450})
    got = bs.capture_main_video(dev, shrink=lambda png, side: shrunk.append((png, side)) or (b"jpg", 800, 450))
    assert got == (b"jpg", 800, 450) and shrunk == [(b"\x89PNG fake", 1280)]
    methods = [m for m, _ in dev.calls]
    shot = next(p for m, p in dev.calls if m == "Page.captureScreenshot")
    assert shot["clip"] == {"x": 10.0, "y": 20.0, "width": 800.0, "height": 450.0, "scale": 1}
    exprs = [p.get("expression") for m, p in dev.calls if m == "Runtime.evaluate"]
    assert exprs.index(drive._MASK_JS) < exprs.index(drive._UNMASK_JS)       # covered, then uncovered
    assert methods.index("DOM.getDocument") < methods.index("Page.captureScreenshot")
    # No playing video: no picture.
    assert bs.capture_main_video(_ShotDev(box=None), shrink=lambda *a: 1 / 0) is None
    # A private field that could not be covered: refused, the covers still come off.
    dev = _ShotDev(box={"x": 0, "y": 0, "w": 400, "h": 300}, masked={"held": 2, "covered": 1})
    with pytest.raises(bs.Refused):
        bs.capture_main_video(dev, shrink=lambda *a: 1 / 0)
    assert "Page.captureScreenshot" not in [m for m, _ in dev.calls]
    assert drive._UNMASK_JS in [p.get("expression") for m, p in dev.calls]
    # A private field in a closed shadow root: refused before any cover.
    dev = _ShotDev(box={"x": 0, "y": 0, "w": 400, "h": 300}, closed=True)
    with pytest.raises(bs.Refused):
        bs.capture_main_video(dev, shrink=lambda *a: 1 / 0)
    assert "Page.captureScreenshot" not in [m for m, _ in dev.calls]
    assert "querySelectorAll(\"video\")" in bs.MAIN_VIDEO_JS and "appendChild" not in bs.MAIN_VIDEO_JS


def test_the_meet_adapter_says_who_presents_and_the_screen_event_carries_the_layout(monkeypatch, tmp_path):
    js = bl.speaker_js("meet.google.com")
    assert "presentingNow()" in js and "presenting, now:" in js and "presAt >= 2000" in js
    import re as _re

    rx = _re.compile(bl.SPEAKER_SITES["meet.google.com"]["presenting_text"], _re.I)
    assert all(rx.match(s) for s in ("Sina is presenting", "You are presenting", "Sina (Presentation)"))
    assert not any(rx.match(s) for s in ("Present now", "Presentation mode settings and more"))

    _Src.made.clear()
    monkeypatch.setattr(bl, "FACTORIES", {"recognizer": _Rec, "tab": _Src, "mic": _Src})
    monkeypatch.setattr(bl, "enabled", lambda: True)
    monkeypatch.setattr(bl.Session, "_file_path", lambda self: str(tmp_path / "call.md"))
    monkeypatch.setattr(lp, "ensure", lambda: None)
    events = []
    unsub = bl.subscribe(events.append)
    bl._SESSIONS.clear()
    owner = _Owner()
    try:
        bl.start(owner, "w1")
        assert bl.layout("w1") == {"tiles": None, "presenting": None}
        assert bl.owner_of("w1") is owner
        bl.session_of(owner, "w1")._on_speakers({"tiles": 3, "presenting": True, "now": []})
        assert bl.layout("w1") == {"tiles": 3, "presenting": True}
        bl.session_of(owner, "w1").screen_changed(1_800_000_000.0)
        ev = next(e for e in events if e["type"] == "screen")
        assert ev["layout"] == {"tiles": 3, "presenting": True}
        assert bl.screen_line("w1", "Slide 'Q3' — $4.2M")
        lines = [ln for ln in bl.transcript(owner, "w1")["lines"] if ln.get("kind") == "screen-read"]
        assert lines[0]["who"] == "Screen" and lines[0]["text"] == "Slide 'Q3' — $4.2M"
        assert "**Screen:** Slide 'Q3' — $4.2M" in (tmp_path / "call.md").read_text()
        assert any(e["type"] == "screen-read" for e in events)
    finally:
        unsub()
        bl.stop(owner, "w1")
        bl._SESSIONS.clear()
    assert not bl.screen_line("w1", "Screen: after the call") and bl.owner_of("w1") is None
