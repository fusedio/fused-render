"""What a browser-tab host can do (D1810, SPEC BT-36): the pure answer per
host, the hello that carries it, and the recogniser asked off the caller's
thread."""
import subprocess
import sys
import threading

import pytest

from fused_render import browser_caps as bc
from fused_render import browser_listen
from fused_render import browser_policy as bp

ALL = dict.fromkeys(bc.CAPS, True)
NONE = dict.fromkeys(bc.CAPS, False)


def test_the_names_are_the_contract():
    assert bc.CAPS == ("drive", "listen", "perm", "media", "share")


def test_the_chromium_host_does_everything_a_recogniser_allows():
    assert bc.host_caps(bc.CHROMIUM, drive=True, recogniser=True) == ALL
    # An older Mac: only the listening goes.
    assert bc.host_caps(bc.CHROMIUM, drive=True, recogniser=False) == {**ALL, "listen": False}
    assert bc.host_caps(bc.CHROMIUM, drive=False, recogniser=True) == {**ALL, "drive": False}


def test_the_webkitgtk_host_never_drives_listens_or_answers_permissions():
    # Whatever the machine could do: the host has no way to.
    assert bc.host_caps(bc.WEBKITGTK, drive=True, recogniser=True) == {
        **NONE, "media": True, "share": True}
    assert bc.host_caps(bc.WEBKITGTK, drive=False, recogniser=False, media=False, share=False) == NONE


def test_an_unknown_host_can_do_nothing():
    assert bc.host_caps("other", drive=True, recogniser=True) == NONE


def test_hello_carries_every_key_and_no_caps_is_all_false():
    assert bp.hello_event(True)["caps"] == NONE
    assert bp.hello_event(True, True, ALL)["caps"] == ALL
    assert bp.hello_event(True, caps={"listen": "yes", "media": True, "fly": True})["caps"] == {
        **NONE, "media": True}


def test_importing_it_pulls_in_no_listening_code():
    """The Linux window host's own process imports this."""
    code = ("import sys, fused_render.browser_caps, fused_render.browser_policy;"
            "sys.exit(any(m in sys.modules for m in"
            " ('fused_render.browser_listen', 'fused_render.browser_drive', 'numpy', 'fastapi')))")
    assert subprocess.run([sys.executable, "-c", code], timeout=60).returncode == 0


@pytest.fixture
def fresh(monkeypatch):
    monkeypatch.setattr(bc, "_known", False)
    monkeypatch.setattr(bc, "_asking", None)


def _rec(problem):
    return type("Rec", (), {"problem": staticmethod(problem)})


def test_the_recogniser_is_asked_on_a_thread_and_the_last_word_kept(monkeypatch, fresh):
    gate, seen, answers = threading.Event(), [], []

    def slow():
        seen.append(threading.current_thread())
        assert gate.wait(30)

    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(slow))
    told = threading.Event()
    # Not known yet: said "no" at once, never waited for.
    assert bc.recogniser_runs(then=lambda now: (answers.append(now), told.set())) is False
    gate.set()
    assert told.wait(30) and answers == [True]
    assert seen and seen[0] is not threading.current_thread()
    # It stopped working (its model removed): the last word, then the new one.
    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(lambda: "gone"))
    assert bc.recogniser_runs(wait_s=30) is False


def test_a_probe_that_raises_cannot_listen(monkeypatch, fresh):
    def boom():
        raise RuntimeError("no")

    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(boom))
    assert bc.recogniser_runs(wait_s=30) is False
    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(lambda: None))
    assert bc.recogniser_runs(wait_s=30) is True
