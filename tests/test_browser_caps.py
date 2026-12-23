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
    monkeypatch.setattr(bc, "_known", None)
    monkeypatch.setattr(bc, "_asking", False)
    monkeypatch.setattr(bc, "_waiting", [])


def _rec(problem):
    return type("Rec", (), {"problem": staticmethod(problem)})


def _answer(monkeypatch, problem):
    """The probe's answer, waited for."""
    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(problem))
    told, got = threading.Event(), []
    assert bc.recogniser_runs(then=lambda now: (got.append(now), told.set())) is None
    assert told.wait(30)
    return got[0]


def test_the_recogniser_is_asked_on_a_thread_and_nobody_waits(monkeypatch, fresh):
    gate, seen, answers = threading.Event(), [], []

    def slow():
        seen.append(threading.current_thread())
        assert gate.wait(30)

    monkeypatch.setitem(browser_listen.FACTORIES, "recognizer", _rec(slow))
    told = threading.Event()
    assert bc.recogniser_runs(then=lambda now: (answers.append(now), told.set())) is None
    assert bc.recogniser_runs() is None     # still asking: not a second probe
    gate.set()
    assert told.wait(30) and answers == [True]
    assert len(seen) == 1 and seen[0] is not threading.current_thread()
    assert bc.recogniser_runs(then=answers.append) is True and answers == [True]


def test_a_refusal_is_kept_and_never_asked_again(monkeypatch, fresh):
    """In a checkout asking can compile the helper: once per process."""
    asked = []
    assert _answer(monkeypatch, lambda: asked.append(1) or "the build failed") is False
    assert [bc.recogniser_runs() for _ in range(5)] == [False] * 5 and asked == [1]


def test_a_probe_that_raises_is_a_warned_no(monkeypatch, fresh, caplog):
    def boom():
        raise RuntimeError("no")

    with caplog.at_level("WARNING", logger=bc.__name__):
        assert _answer(monkeypatch, boom) is False
    assert any(r.levelname == "WARNING" and r.exc_info for r in caplog.records)
    assert bc.recogniser_runs() is False


# ---- the server's own word (/api/config) ------------------------------------------

@pytest.fixture
def machine(monkeypatch):
    """This server's app, as (Browser on, Linux windows, Mac engine)."""
    from fused_render.shell import prefs

    asked = []

    def be(on=True, linux=False, mac=False, drive=None, rec=True):
        monkeypatch.setattr(prefs, "browser_enabled", lambda: on)
        monkeypatch.setattr(prefs, "browser_tabs_on_linux", lambda: linux)
        monkeypatch.setattr(prefs, "chromium_engine_in_use", lambda: mac)
        monkeypatch.setattr("fused_render.browser_drive.available", lambda: drive)
        monkeypatch.setattr(bc, "recogniser_runs", lambda then=None: asked.append(1) or rec)
        return asked

    return be


def test_the_mac_apps_server_says_what_its_engine_can(machine):
    machine(mac=True)
    assert bc.server_caps() == ALL and bc.server_listens() is True
    machine(mac=True, rec=False)
    assert bc.server_caps() == {**ALL, "listen": False} and bc.server_listens() is False
    machine(mac=True, rec=None)         # not known yet
    assert bc.server_caps() == {**ALL, "listen": False} and bc.server_listens() is None
    machine(mac=True, drive="not in the app")
    assert bc.server_caps()["drive"] is False


def test_linux_a_plain_serve_and_browser_off_can_do_nothing_and_probe_nothing(machine, monkeypatch):
    from fused_render.bots import browser as bots_browser

    monkeypatch.setattr(bots_browser, "found_chrome", lambda: None)   # else a plain serve is a host (D1812)
    for facts in ({"linux": True}, {}, {"on": False, "mac": True}, {"on": False, "linux": True}):
        asked = machine(**facts)
        assert bc.server_caps() == NONE and bc.server_listens() is False and asked == []


def test_config_carries_the_servers_caps(machine):
    from fused_render.server.routers.config import api_config

    machine(mac=True)
    assert api_config(start_dir="/tmp", token=None)["browser_caps"] == ALL
    machine(on=False, mac=True)
    assert api_config(start_dir="/tmp", token=None)["browser_caps"] == NONE


def test_warm_asks_only_with_browser_on_and_the_engine_there(machine, monkeypatch):
    from fused_render import chromium

    monkeypatch.setattr(chromium, "status", lambda: {"state": chromium.READY})
    asked = machine(on=False)
    bc.warm()
    assert asked == []
    machine()
    bc.warm()
    assert asked == [1]
    monkeypatch.setattr(chromium, "status", lambda: {"state": chromium.MISSING})
    bc.warm()
    assert asked == [1]
