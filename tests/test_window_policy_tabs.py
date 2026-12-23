"""Tabs mode in the native windows (SPEC §56 WS-52, D1557): with a workspace
host window, every native new-window open of an in-app page becomes a tab of a
host window (fused_render/window_policy.py — pure, so pinned on any platform)."""
import json
import pathlib
import re
import shutil
import subprocess

import pytest

from fused_render import window_policy as wp

PORT = 1777
APP = f"http://127.0.0.1:{PORT}"
WORKSPACE_LIB = (pathlib.Path(__file__).resolve().parents[1]
                 / "frontend/src/shell/workspace/workspace-lib.ts")
BRIDGE = (pathlib.Path(__file__).resolve().parents[1]
          / "frontend/src/platform/lib/workspace-bridge.ts")


@pytest.mark.parametrize("url", [
    f"{APP}/",
    f"{APP}/home",
    f"{APP}/tasks?peek=k",
    f"{APP}/bots/b1",
    f"{APP}/apps/Users/me/app?_tab=files",
    f"{APP}/canvases/prod/my_canvas",
    f"{APP}/explorer/view/Users/me/a.csv",
    f"{APP}/explorer/view/Users/me/x?_side=claude&session_id=s1",
    f"{APP}/render?path=%2FUsers%2Fme%2Fapp%2Findex.html",
    f"http://localhost:{PORT}/preferences",
])
def test_an_in_app_page_is_a_tab_page(url):
    assert wp.is_tab_page(url, PORT)


@pytest.mark.parametrize("url", [
    f"{APP}/api/fs/raw?path=%2Fa.png",          # raw bytes, a download
    f"{APP}/api/connect/google/start",          # an OAuth start (a real popup)
    f"{APP}/explorer/embed/Users/me/app/index.html",  # an app's run window
    f"{APP}/explorer/view/Users/me/a.html?embed=1",
    f"{APP}/onboarding",                         # the wizard is the whole window
    f"{APP}/static/x.js",
    f"{APP}/clone?repo=x",
    "https://example.com/home",
    f"http://127.0.0.1:{PORT + 1}/home",
    "about:blank",
    None,
])
def test_anything_else_is_not(url):
    assert not wp.is_tab_page(url, PORT)


def test_the_page_lists_match_the_frontend():
    """The native side's list of shell pages is the frontend's (`SHELL_ROUTES`,
    `SHELL_ROUTE_PREFIXES` in workspace-lib.ts): a page added there and not
    here would open a window from a host instead of a tab."""
    src = WORKSPACE_LIB.read_text(encoding="utf-8")
    routes = re.search(r"const SHELL_ROUTES = new Set\(\[(.*?)\]\);", src, re.S)
    prefixes = re.search(r"const SHELL_ROUTE_PREFIXES = \[(.*?)\];", src, re.S)
    assert routes and prefixes
    assert set(re.findall(r'"([^"]+)"', routes.group(1))) == set(wp.SHELL_PAGES)
    assert tuple(re.findall(r'"([^"]+)"', prefixes.group(1))) == wp.SHELL_PAGE_PREFIXES


def test_the_channel_names_match_the_frontend():
    src = BRIDGE.read_text(encoding="utf-8")
    assert f'WS_NATIVE_HANDLER = "{wp.WORKSPACE_HANDLER_NAME}"' in src
    assert f'WS_NATIVE_OPEN_EVENT = "{wp.WORKSPACE_OPEN_EVENT}"' in src
    assert f'WS_NATIVE_REOPEN_EVENT = "{wp.WORKSPACE_REOPEN_EVENT}"' in src
    assert f'WS_NATIVE_CLOSE_EVENT = "{wp.WORKSPACE_CLOSE_EVENT}"' in src


def test_a_new_window_verdict_is_a_tab_only_in_a_host_and_only_for_a_page():
    page = f"{APP}/explorer/view/Users/me/a.csv"
    assert wp.new_window_route(page, PORT, in_host=True) == "tab"
    # Flag off (no host): a window, exactly as before.
    assert wp.new_window_route(page, PORT, in_host=False) == "window"
    # No page: a window even from a host.
    assert wp.new_window_route(f"{APP}/api/fs/raw?path=x", PORT, in_host=True) == "window"
    assert wp.new_window_route(f"{APP}/explorer/embed/a/index.html", PORT, in_host=True) == "window"


@pytest.mark.parametrize("url, in_host, sized, route", [
    (f"{APP}/tasks", True, False, "tab"),
    (f"{APP}/render?path=x", True, False, "tab"),
    # A sized window.open is a popup its opener talks to: a window.
    (f"{APP}/tasks", True, True, "popup"),
    # A same-origin popup that is no page keeps its live opener.
    (f"{APP}/api/connect/google/start", True, False, "popup"),
    (f"{APP}/explorer/embed/a/index.html", True, False, "popup"),
    # Flag off: unchanged.
    (f"{APP}/tasks", False, False, "popup"),
    ("https://example.com/", True, False, "external"),
    ("https://example.com/", False, False, "external"),
    ("about:blank", True, False, "none"),
    (f"blob:{APP}/abc", True, False, "none"),
])
def test_popup_route(url, in_host, sized, route):
    assert wp.popup_route(url, PORT, in_host=in_host, sized=sized) == route


LINK = "WKMenuItemIdentifierOpenLinkInNewWindow"
IMAGE = "WKMenuItemIdentifierOpenImageInNewWindow"


def test_the_link_item_says_new_tab_in_a_host():
    page = f"{APP}/explorer/view/Users/me/a.csv"
    assert wp.context_menu_item(LINK, PORT, link_url=page, in_host=True) == ("retitle", "Open Link in New Tab")
    # No host: WebKit's own label (a window), as before.
    assert wp.context_menu_item(LINK, PORT, link_url=page) == ("keep", None)
    assert wp.context_menu_item(LINK, PORT, link_url=page, in_host=False) == ("keep", None)
    # A link that is no page still opens a window: its label stays.
    assert wp.context_menu_item(LINK, PORT, link_url=f"{APP}/api/fs/raw?path=x", in_host=True) == ("keep", None)
    # An image of ours is no page either.
    assert wp.context_menu_item(IMAGE, PORT, image_url=f"{APP}/api/fs/raw?path=a.png", in_host=True) == ("keep", None)
    # External stays "in Browser" in a host too.
    assert wp.context_menu_item(LINK, PORT, link_url="https://example.com", in_host=True) == ("retitle", "Open Link in Browser")


def test_the_open_script_carries_the_path_never_the_origin():
    js = wp.host_open_script(f"http://localhost:{PORT}/tasks?peek=a%20b#h")
    assert json.dumps("/tasks?peek=a%20b#h") in js
    assert "localhost" not in js and "127.0.0.1" not in js
    assert json.dumps(wp.WORKSPACE_OPEN_EVENT) in js
    assert "cancelable:true" in js
    # Unheard, it hands the open back on the workspace channel.
    assert f"messageHandlers.{wp.WORKSPACE_HANDLER_NAME}.postMessage('open:'" in js


def test_the_open_script_with_no_url_asks_for_the_new_tab_menu():
    assert wp.host_open_script(None).endswith("})(null);")


def test_a_quote_in_the_path_cannot_break_out():
    js = wp.host_open_script(f"{APP}/explorer/view/a'b\"c")
    assert js.endswith(")(" + json.dumps("/explorer/view/a'b\"c") + ");")


@pytest.mark.parametrize("body, verdict", [
    ("host", ("host", None)),
    ("page", ("page", None)),
    ("open:", ("open", None)),
    ("open:/tasks?x=1", ("open", f"{APP}/tasks?x=1")),
    ("open://evil.example/x", ("ignore", None)),
    ("open:/\\evil.example", ("ignore", None)),
    ("open:https://example.com/", ("ignore", None)),
    ("tab:/explorer/view/Users/x/a.html", ("tab", f"{APP}/explorer/view/Users/x/a.html")),
    ("tab:", ("ignore", None)),
    ("tab://evil.example/x", ("ignore", None)),
    ("window:/home?_tabs=%2Fhome,.", ("window", f"{APP}/home?_tabs=%2Fhome,.")),
    ("window:", ("ignore", None)),
    ("window://evil.example/x", ("ignore", None)),
    ("reopen", ("reopen", None)),
    ("close", ("close", None)),
    ("dark", ("ignore", None)),
    (None, ("ignore", None)),
    ({"open": "/x"}, ("ignore", None)),
])
def test_workspace_message(body, verdict):
    assert wp.workspace_message(body, PORT) == verdict


@pytest.mark.parametrize("url, many", [
    (f"{APP}/home?_tabs=%2Fhome,.", True),
    (f"{APP}/apps/x?q=1&_tabs=%2Fhome,!.,%2Ftasks", True),
    (f"{APP}/home", False),
    (f"{APP}/home?_tabs=.", False),
    (f"{APP}/home?_tabs=%2Fa%2Cb", False),   # a comma inside one tab's address
    (f"{APP}/explorer/embed/a.html?x=1,2", False),
    (None, False),
])
def test_an_address_that_lists_more_than_one_tab(url, many):
    assert wp.lists_tabs(url) is many


@pytest.mark.skipif(shutil.which("node") is None, reason="runs the script in node")
@pytest.mark.parametrize("taken, search, posts", [
    (True, "", []),                                # the host took it
    (False, "", ["close"]),                        # Home alone
    (False, "?_tabs=.", ["close"]),
    (False, "?_tabs=%2Fhome,.", []),               # still booting, or its page failed
    (False, "?a=1&_tabs=%2Fhome,%2Ftasks", []),
])
def test_the_close_script_never_hands_back_a_strip_of_tabs(taken, search, posts):
    prelude = (
        "const posts=[];globalThis.location={search:%s};"
        "globalThis.CustomEvent=class{constructor(t){this.type=t}};"
        "globalThis.window={dispatchEvent:e=>{if(e.type!==%s)throw 1;return %s},"
        "webkit:{messageHandlers:{%s:{postMessage:m=>posts.push(m)}}}};"
    ) % (json.dumps(search), json.dumps(wp.WORKSPACE_CLOSE_EVENT), json.dumps(not taken),
         wp.WORKSPACE_HANDLER_NAME)
    out = subprocess.run(["node", "-e", prelude + wp.host_close_script() + "console.log(JSON.stringify(posts))"],
                         capture_output=True, text=True, check=True, timeout=30)
    assert json.loads(out.stdout) == posts


def test_the_reopen_script_hands_an_unheard_press_back():
    js = wp.host_reopen_script()
    assert json.dumps(wp.WORKSPACE_REOPEN_EVENT) in js
    assert "cancelable:true" in js
    assert f"messageHandlers.{wp.WORKSPACE_HANDLER_NAME}.postMessage('reopen')" in js


@pytest.mark.parametrize("url, ok", [
    (f"{APP}/home?_tabs=%2Fhome,.", True),
    (f"{APP}/explorer/view/Users/me/a.csv", True),
    (f"{APP}/tasks", True),
    (f"{APP}/render?path=/x/app.html", False),       # a page, never a host's address
    (f"{APP}/explorer/embed/Users/me/a.html", False),  # an app's run window
    (f"{APP}/apps/x?embed=1", False),
    (f"{APP}/api/fs/raw?path=x", False),
    ("about:blank", False),
    (None, False),
])
def test_could_be_host(url, ok):
    assert wp.could_be_host(url, PORT) is ok
