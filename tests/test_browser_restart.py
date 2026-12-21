"""Restart to finish turning on Browser tabs (D1749): the deep link and the
same-version relaunch it asks for, only while profiles wait for a restart."""
import os

import fused_render.app as app_mod
from fused_render import deeplink


def test_the_browser_relaunch_link_is_exact():
    assert deeplink.is_browser_relaunch_url("fused-render://relaunch?reason=browser")
    assert deeplink.is_browser_relaunch_url(" FUSED-RENDER://relaunch/?reason=browser ")
    assert not deeplink.is_browser_relaunch_url("fused-render://relaunch?reason=fda")
    assert not deeplink.is_browser_relaunch_url("fused-render://relaunch?reason=browser&x=1")
    assert not deeplink.is_fda_relaunch_url("fused-render://relaunch?reason=browser")


def _relaunch(stale):
    calls = []

    def quit_action(on_claim=None):
        calls.append("quit")
        on_claim()
        return True

    started = app_mod.begin_relaunch(quit_action=quit_action, bundle="/Applications/FusedRender.app",
                                     spawn=lambda bundle, pid: calls.append(("spawn", bundle, pid)),
                                     same_version=True, stale=lambda: stale)
    return started, calls


def test_relaunch_respawns_the_same_version_while_profiles_wait():
    started, calls = _relaunch(True)
    assert started is True and calls == ["quit", ("spawn", "/Applications/FusedRender.app", os.getpid())]


def test_a_process_that_needs_no_restart_ignores_the_link():
    started, calls = _relaunch(False)
    assert started is False and calls == []
