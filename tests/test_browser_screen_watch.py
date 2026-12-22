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
