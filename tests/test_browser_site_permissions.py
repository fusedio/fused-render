"""Remembered site permissions of browser tabs (D1750,
fused_render/shell/browser_site_permissions.py)."""
import json

import pytest

from fused_render.shell import browser_site_permissions as sp


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    return tmp_path


def test_a_yes_is_kept_per_profile_origin_and_kind():
    o = "https://meet.example.com:443"
    assert sp.allowed("bp_aaaaaaaaaaaa", o, "camera") is False
    sp.allow("bp_aaaaaaaaaaaa", o, ["camera", "microphone", "midi"])
    assert sp.allowed("bp_aaaaaaaaaaaa", o, "camera") and sp.allowed("bp_aaaaaaaaaaaa", o, "microphone")
    assert sp.allowed("bp_aaaaaaaaaaaa", o, "midi") is False                 # not a kind it keeps
    assert sp.allowed("bp_bbbbbbbbbbbb", o, "camera") is False               # another profile
    assert sp.allowed(None, o, "camera") is False                            # the global store
    assert sp.allowed("bp_aaaaaaaaaaaa", "", "camera") is False


def test_forgetting_a_profile_drops_only_its_answers():
    o = "https://meet.example.com:443"
    sp.allow("bp_aaaaaaaaaaaa", o, ["camera"])
    sp.allow(None, o, ["camera"])
    sp.forget_profile("bp_aaaaaaaaaaaa")
    assert sp.allowed("bp_aaaaaaaaaaaa", o, "camera") is False
    assert sp.allowed(None, o, "camera") is True


def test_an_unreadable_file_is_empty_and_rewritten(home):
    p = sp.path()
    import os

    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write("{not json")
    assert sp.allowed(None, "https://x.example:443", "camera") is False
    sp.allow(None, "https://x.example:443", ["camera"])
    assert json.load(open(p))["profiles"][""]["https://x.example:443"]["camera"] > 0


def test_the_oldest_sites_go_past_the_cap(monkeypatch):
    monkeypatch.setattr(sp, "MAX_ORIGINS", 2)
    clock = iter(range(100, 200))
    monkeypatch.setattr(sp.time, "time", lambda: next(clock))
    for name in ("a", "b", "c"):
        sp.allow(None, f"https://{name}.example:443", ["camera"])
    assert [sp.allowed(None, f"https://{n}.example:443", "camera") for n in "abc"] == [False, True, True]
