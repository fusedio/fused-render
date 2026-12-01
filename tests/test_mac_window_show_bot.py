"""The menu-bar Dock's bot tile finds a tabs-mode window holding a Bots tab
it is not showing (mac_window.py `_host_has_bots_tab`, SPEC §56 WS-50)."""
import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="AppKit only")


def _mw():
    pytest.importorskip("AppKit")
    pytest.importorskip("WebKit")
    from fused_render import mac_window

    return mac_window


BASE = "http://127.0.0.1:8000"


def test_a_host_listing_a_bots_tab_is_found():
    mw = _mw()
    assert mw._host_has_bots_tab(BASE + "/home?_tabs=.,%2Fbots%2Fb1")
    assert mw._host_has_bots_tab(BASE + "/home?_tabs=.,%2Fbots")
    assert mw._host_has_bots_tab(BASE + "/home?_tabs=.,%2Fbots%2Fapps%3Fx%3D1&_right=chat%3A%2Fa%3A")
    # An active item named outright (`!`).
    assert mw._host_has_bots_tab(BASE + "/home?_tabs=%2Fhome,!%2Fbots%2Fb1")


def test_anything_else_is_not():
    mw = _mw()
    assert not mw._host_has_bots_tab(BASE + "/home")
    assert not mw._host_has_bots_tab(BASE + "/home?_tabs=.,%2Fbotsy,%2Ftasks")
    # A comma inside an item is encoded and never splits it.
    assert not mw._host_has_bots_tab(BASE + "/home?_tabs=.,%2Fexplorer%2Fview%2Fa%2C%2Fbots")
    # Not a `_tabs` param.
    assert not mw._host_has_bots_tab(BASE + "/home?x_tabs=%2Fbots")
