"""macOS's camera / microphone gate for browser tabs (D1750,
fused_render/browser_media_access.py). AVFoundation is stood in: no test
ever reads or asks the real TCC."""
import types

import pytest

from fused_render import browser_media_access as bma


@pytest.fixture
def avf(monkeypatch):
    state = types.SimpleNamespace(status={"vide": 3, "soun": 3}, asked=[], grant=True)

    class AVCaptureDevice:
        @staticmethod
        def authorizationStatusForMediaType_(media):
            return state.status[media]

        @staticmethod
        def requestAccessForMediaType_completionHandler_(media, handler):
            state.asked.append(media)
            handler(state.grant)

    monkeypatch.setattr(bma, "_avf", lambda: types.SimpleNamespace(AVCaptureDevice=AVCaptureDevice))
    monkeypatch.setattr(bma, "_main", lambda fn, *a: fn(*a))
    return state


def _ensure(kinds):
    got = []
    bma.ensure(kinds, lambda ok, kind: got.append((ok, kind)))
    return got


def test_status_never_asks(avf):
    for value, word in ((0, "ask"), (1, "denied"), (2, "denied"), (3, "granted")):
        avf.status["vide"] = value
        assert bma.status("camera") == word
    assert bma.status("screen") == "granted"          # not a kind macOS gates here
    assert avf.asked == []


def test_granted_kinds_pass_without_a_question(avf):
    assert _ensure(["microphone", "camera", "screen"]) == [(True, None)]
    assert avf.asked == []


def test_an_undecided_kind_is_asked_once_and_its_answer_counts(avf):
    avf.status["vide"] = 0
    assert _ensure(["microphone", "camera"]) == [(True, None)]
    assert avf.asked == ["vide"]
    avf.grant = False
    assert _ensure(["camera"]) == [(False, "camera")]


def test_a_refused_kind_is_named_and_nothing_is_asked(avf):
    avf.status["soun"] = 2
    avf.status["vide"] = 0
    assert _ensure(["microphone", "camera"]) == [(False, "microphone")]
    assert avf.asked == []


def test_a_broken_avfoundation_never_strands_the_request(monkeypatch):
    monkeypatch.setattr(bma, "status", lambda kind: "ask")

    def boom(kind, answer):
        raise RuntimeError("no")
    monkeypatch.setattr(bma, "_request", boom)
    assert _ensure(["camera"]) == [(False, "camera")]
