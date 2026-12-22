"""Voice signatures for Listen (D1790, SPEC BT-33): on-device, numpy only,
saved only while `browser_listen_voices_enabled` is on, never audio.

Synthetic voices stand in for people: harmonics of a wandering pitch shaped
by a voice's own formants, syllable-paced. (Measured on macOS voices too:
see the module docstring.)"""
import json
import os

import numpy as np
import pytest

from fused_render import browser_voices as bv

A = [(700, 90), (1200, 110), (2600, 160)]
B = [(320, 60), (2300, 120), (3100, 170)]


def voice(f0, formants, secs, seed):
    n = int(16000 * secs)
    t = np.arange(n) / 16000
    f = f0 * (1 + 0.06 * np.sin(2 * np.pi * 0.7 * t + seed))
    ph = np.cumsum(2 * np.pi * f / 16000)
    sig = np.zeros(n)
    for k in range(1, 40):
        fk = k * f
        amp = sum(1 / (1 + ((fk - fc) / bw) ** 2) for fc, bw in formants) / k ** 0.5
        sig += amp * np.sin(k * ph)
    env = 0.35 + 0.65 * (0.5 * (1 + np.sin(2 * np.pi * 3.5 * t + seed)))
    sig = sig * env + 0.002 * np.random.default_rng(seed).standard_normal(n)
    return (0.3 * sig / np.abs(sig).max() * 32767).astype("<i2").tobytes()


@pytest.fixture
def voices_on(monkeypatch):
    state = {"on": True}
    monkeypatch.setattr(bv, "enabled", lambda: state["on"])
    return state


def test_the_same_voice_matches_and_another_does_not():
    a1, _ = bv.embed(voice(110, A, 5, 1))
    a2, _ = bv.embed(voice(118, A, 4, 2))
    b1, _ = bv.embed(voice(210, B, 4, 3))
    assert len(a1) == bv.DIMS
    assert bv.cosine(a1, a2) >= bv.MATCH > bv.cosine(a1, b1)
    assert bv.embed(b"\x00" * 64000) == (None, 0.0)          # silence is no voice
    assert bv.embed(voice(110, A, 0.5, 4))[0] is None        # too short to tell


def test_enrolment_needs_20_s_and_saves_only_with_the_preference(tmp_path, voices_on):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "meet.google.com")
    assert not v.enrol("Ada", voice(110, A, 8, 1)) and not os.path.exists(path)
    assert v.enrol("Ada", voice(112, A, 16, 2))
    data = json.load(open(path))
    row = data["voices"]["Ada"]
    assert set(row) == {"vector", "seconds", "first", "last", "site"} and len(row["vector"]) == bv.DIMS
    assert row["site"] == "meet.google.com" and row["seconds"] >= 20
    assert "pcm" not in open(path).read() and os.path.getsize(path) < 4000     # never audio
    v.close()
    voices_on["on"] = False
    off = bv.Voices(str(tmp_path / "other" / bv.FILE), "x")
    assert off.enrol("Bo", voice(210, B, 24, 3)) and not os.path.exists(str(tmp_path / "other"))
    assert off.match(voice(212, B, 3, 4))[0] == "Bo"         # this call still knows them, in memory
    assert bv.Voices(path, "x").known() == 0                 # off: the saved file is not even read


def test_a_saved_voice_names_a_line_in_a_later_call_else_speaker_n(tmp_path, voices_on):
    path = str(tmp_path / "calls" / bv.FILE)
    first = bv.Voices(path, "meet.google.com")
    first.enrol("Ada", voice(110, A, 24, 1))
    first.close()
    later = bv.Voices(path, "zoom.us")
    assert later.known() == 1
    name, score = later.match(voice(116, A, 3, 9))
    assert name == "Ada" and score >= bv.MATCH
    assert later.match(voice(210, B, 3, 5))[0] == "Speaker 1"
    assert later.match(voice(214, B, 3, 6))[0] == "Speaker 1"    # the same stranger again
    # the person names a stranger in the file's aliases
    data = json.load(open(path))
    data["aliases"] = {"Speaker 1": "Bo Li"}
    json.dump(data, open(path, "w"))
    again = bv.Voices(path, "zoom.us")
    again.match(voice(210, B, 3, 5))
    assert again.match(voice(212, B, 3, 7))[0] == "Bo Li"


def test_forget_all_and_a_profiles_clear_data_remove_the_file(tmp_path, voices_on, monkeypatch):
    calls = tmp_path / "P" / "calls"
    path = str(calls / bv.FILE)
    v = bv.Voices(path, "meet.google.com")
    v.enrol("Ada", voice(110, A, 24, 1))
    assert v.known() == 1
    monkeypatch.setattr(bv, "_profile_calls_dirs", lambda: [str(calls), str(tmp_path / "none")])
    assert bv.forget_all() == 1 and not os.path.exists(path) and v.known() == 0   # the open call forgot too
    v.enrol("Ada", voice(110, A, 24, 1))
    assert bv.forget_profile(str(tmp_path / "P")) and not os.path.exists(path)
    v.close()


def test_a_broken_file_reads_as_empty_and_junk_rows_are_dropped(tmp_path):
    p = tmp_path / bv.FILE
    p.write_text("{nope")
    assert bv.load(str(p))["voices"] == {}
    p.write_text(json.dumps({"voices": {"\u202eAda": {"vector": [0.1] * bv.DIMS}, "Bad": {"vector": [1, 2]}, "": {}},
                             "aliases": {"Speaker 1": "Bo", "x": 3}}))
    got = bv.load(str(p))
    assert list(got["voices"]) == ["Ada"] and got["aliases"] == {"Speaker 1": "Bo"}
