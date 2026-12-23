"""Browser tabs (SPEC §58), the pure half of the native side
(fused_render/browser_policy.py): what the host document may ask for, what a
web page may do, and where a view goes. No AppKit, so pinned on any platform."""
import base64
import json
import pathlib
import re

import pytest

from fused_render import browser_policy as bp

BRIDGE = (pathlib.Path(__file__).resolve().parents[1]
          / "frontend/src/platform/lib/browser-native.ts")


def _msg(**fields):
    return json.dumps(fields)


# ---- the channel ------------------------------------------------------------

def test_the_channel_names_match_the_frontend():
    src = BRIDGE.read_text(encoding="utf-8")
    assert re.search(r'BROWSER_NATIVE_HANDLER = "%s"' % re.escape(bp.HANDLER_NAME), src)
    assert re.search(r'BROWSER_NATIVE_EVENT = "%s"' % re.escape(bp.NATIVE_EVENT), src)


# ---- urls -------------------------------------------------------------------

@pytest.mark.parametrize("url", [
    "https://github.com/fusedio/fused-render/pull/1",
    "http://localhost:3000/",
    "http://127.0.0.1:5173/x?y=1#z",
    "HTTPS://Example.com",
    "http://[::1]:8080/",
])
def test_a_web_url(url):
    assert bp.is_web_url(url)


@pytest.mark.parametrize("url", [
    None, "", 7, "about:blank", "javascript:alert(1)", "file:///etc/passwd",
    "data:text/html,<p>x", "blob:https://x/1", "chrome://gpu", "mailto:a@b.c",
    "fused-render://relaunch", "https://", "http:///nohost", "//example.com/x",
    "example.com", "https://exa mple.com/", "https://example.com/\n", "https://x/\x00",
    "https://example.com/" + "a" * bp.MAX_URL,
])
def test_anything_else_is_not_a_web_url(url):
    assert not bp.is_web_url(url)


# ---- what the host document may ask ------------------------------------------

def test_hello_keeps_only_command_and_control_combos():
    msg = bp.parse_message(_msg(op="hello", v=1, keys=[
        "meta+t", "meta+shift+]", "ctrl+k", "a", "shift+a", "alt+x", "meta+", 3, "meta +t"]))
    assert msg == {"op": "hello", "keys": ("meta+t", "meta+shift+]", "ctrl+k")}


def test_hello_without_keys_and_bye():
    assert bp.parse_message(_msg(op="hello")) == {"op": "hello", "keys": ()}
    assert bp.parse_message(_msg(op="bye")) == {"op": "bye"}


@pytest.mark.parametrize("body", [
    None, 5, "", "not json", "[]", "7", '"hello"', _msg(op="nope"), _msg(views=[]),
    _msg(op="sync"), _msg(op="sync", views="x"),
    _msg(op="nav", id="w1", do="explode"), _msg(op="nav", id="w 1", do="back"),
    _msg(op="nav", id="w1", do="load"), _msg(op="nav", id="w1", do="load", url="file:///etc/passwd"),
    _msg(op="nav", id="w1", do="load", url="javascript:alert(1)"),
    _msg(op="focus", id=3), _msg(op="focus", id="../x"),
    _msg(op="external"), _msg(op="external", url="file:///etc/passwd"),
    _msg(op="external", url="fused-render://relaunch"),
    _msg(op="devtools"), _msg(op="key", n="1", handled=True), _msg(op="key", n=True),
    "x" * (bp.MAX_BODY + 1),
])
def test_a_malformed_message_is_dropped_whole(body):
    assert bp.parse_message(body) is None


def test_sync_normalizes_each_view():
    msg = bp.parse_message(_msg(op="sync", dpr=2, views=[
        {"id": "w1", "url": "https://github.com/", "rect": [200, 36, 800, 600],
         "holes": [[180, 120, 260, 180, 12], [0, 0, 10, 10], [1, 2, 0, 5], "x", [1, 2, 3]],
         "block": True, "dim": [0, 0, 0, 0.5]},
        {"id": "w2", "url": "javascript:alert(1)", "rect": None},
        {"id": "w1", "url": "https://dup.example/"},      # the same id twice: first wins
        {"id": "bad id"}, "junk",
        {"id": "w3", "rect": [0, 0, 0.5, 10], "dim": [300, -5, 10, 0]},
    ]))
    assert msg["op"] == "sync" and msg["dpr"] == 2
    w1, w2, w3 = msg["views"]
    assert w1 == {"id": "w1", "url": "https://github.com/", "rect": (200, 36, 800, 600),
                  "holes": [(180, 120, 260, 180, 12), (0, 0, 10, 10, 0)],
                  "block": True, "dim": (0, 0, 0, 0.5), "profile": None, "chat": None}
    # Not a web address: an empty view, never a `javascript:` load.
    assert w2 == {"id": "w2", "url": None, "rect": None, "holes": [], "block": False, "dim": None,
                  "profile": None, "chat": None}
    # Thinner than a pixel is no rectangle; a colour with no alpha is no dim.
    assert w3["rect"] is None and w3["dim"] is None


def test_sync_refuses_numbers_that_are_not_numbers():
    views = bp.parse_message(
        '{"op":"sync","views":[{"id":"w1","rect":[0,0,NaN,10]},{"id":"w2","rect":[0,0,1e400,10]},'
        '{"id":"w3","rect":[true,0,10,10]}]}')["views"]
    assert [v["rect"] for v in views] == [None, None, None]


def test_too_many_holes_block_the_whole_view():
    holes = [[i, 0, 5, 5, 0] for i in range(bp.MAX_HOLES + 1)]
    view = bp.parse_message(_msg(op="sync", views=[{"id": "w1", "holes": holes}]))["views"][0]
    assert len(view["holes"]) == bp.MAX_HOLES and view["block"] is True


def test_the_other_ops():
    assert bp.parse_message(_msg(op="nav", id="w1", do="load", url="http://localhost:3000/")) == {
        "op": "nav", "id": "w1", "do": "load", "url": "http://localhost:3000/"}
    # A url on anything but `load` is not carried along.
    assert bp.parse_message(_msg(op="nav", id="w1", do="back", url="https://x.example/")) == {
        "op": "nav", "id": "w1", "do": "back", "url": None}
    assert bp.parse_message(_msg(op="focus", id=None)) == {"op": "focus", "id": None}
    assert bp.parse_message(_msg(op="focus", id="p4")) == {"op": "focus", "id": "p4"}
    assert bp.parse_message(_msg(op="external", url="https://example.com/")) == {
        "op": "external", "url": "https://example.com/"}
    assert bp.parse_message(_msg(op="devtools", id="w1")) == {"op": "devtools", "id": "w1"}
    assert bp.parse_message(_msg(op="key", n=4, handled=True)) == {"op": "key", "n": 4, "handled": True}
    assert bp.parse_message(_msg(op="key", n=4)) == {"op": "key", "n": 4, "handled": False}


# ---- native → page ------------------------------------------------------------

def test_an_event_carries_a_web_pages_strings_as_data():
    title = "</script><script>alert(1)</script>   \"'\\ ‮"
    script = bp.event_script(bp.state_event("w1", "https://x.example/?q='\"", title, True, False, True))
    assert script.startswith('window.dispatchEvent(new CustomEvent("fused:browser-native",{detail:')
    assert script.isascii() and "\n" not in script
    payload = script[script.index("{detail:") + len("{detail:"):-len("}));")]
    assert json.loads(payload) == {
        "type": "state", "id": "w1", "url": "https://x.example/?q='\"", "title": title,
        "loading": True, "back": False, "forward": True}


def test_state_caps_what_a_page_can_send():
    state = bp.state_event("w1", "https://x.example/" + "a" * 99999, "t" * 99999, 1, 0, 0)
    assert len(state["url"]) == bp.MAX_URL and len(state["title"]) == bp.MAX_TITLE
    assert bp.state_event("w1", None, None, False, False, False)["url"] == ""


def test_an_open_event_names_only_a_web_address():
    assert bp.open_event("https://example.com/", None, None) == {
        "type": "open", "url": "https://example.com/", "view": None, "from": None, "profile": None}
    # A popup that starts blank: a view, no address yet.
    assert bp.open_event("about:blank", "p1", "w1") == {
        "type": "open", "url": None, "view": "p1", "from": "w1", "profile": None}


# ---- what a web page may do -----------------------------------------------------

def _nav(url, main=True, target=True, download=False, mod=False, gesture=True):
    return bp.nav_action(url, is_main_frame=main, has_target_frame=target, wants_download=download,
                         new_tab_modifier=mod, user_gesture=gesture)


def test_a_web_page_browses_the_web():
    assert _nav("https://github.com/login") == "allow"
    assert _nav("http://localhost:3000/x", gesture=False) == "allow"
    # The app's own address is a web address like any other, as from a browser.
    assert _nav("http://127.0.0.1:1777/home") == "allow"
    assert _nav("about:blank") == "allow"
    assert _nav("blob:https://x.example/9f1c") == "allow"


def test_a_download_wins():
    assert _nav("https://x.example/a.zip", download=True) == "download"
    assert _nav("https://x.example/a.zip", target=False, download=True) == "download"


def test_a_new_tab_gesture_opens_a_tab():
    assert _nav("https://example.com/", target=False) == "new_tab"       # target=_blank
    assert _nav("https://example.com/", mod=True) == "new_tab"           # ⌘-click, middle click
    assert _nav("javascript:void(0)", target=False) == "cancel"
    assert _nav("file:///etc/passwd", mod=True) == "cancel"


def test_a_pages_own_frames_are_chromiums_business():
    assert _nav("https://ads.example/frame", main=False) == "allow"
    assert _nav("about:srcdoc", main=False) == "allow"
    # …and ⌘ held while a frame navigates by itself is not a click on a link.
    assert _nav("https://ads.example/frame", main=False, mod=True) == "allow"


@pytest.mark.parametrize("url", [
    "file:///etc/passwd", "javascript:alert(1)", "data:text/html,<p>x", "chrome://gpu",
    "devtools://devtools/x", "view-source:https://x.example/", "", None, "notaurl",
])
def test_a_web_page_never_reaches_these(url):
    assert _nav(url) == "cancel"


def test_another_apps_link_asks_first_and_only_on_a_click():
    assert _nav("mailto:someone@example.com") == "ask_external"
    assert _nav("vscode://file/x") == "ask_external"
    assert _nav("mailto:someone@example.com", gesture=False) == "cancel"
    assert _nav("fused-render://relaunch", gesture=False) == "cancel"


def test_popups_are_tabs():
    assert bp.popup_action("https://accounts.example/oauth") == "tab"
    assert bp.popup_action("about:blank") == "tab"
    assert bp.popup_action(None) == "tab" and bp.popup_action("") == "tab"
    assert bp.popup_action("javascript:alert(1)") == "none"
    assert bp.popup_action("file:///etc/passwd") == "none"
    assert bp.popup_action("mailto:a@b.c") == "none"


def test_the_right_click_menu_says_new_tab():
    link = "WKMenuItemIdentifierOpenLinkInNewWindow"
    assert bp.context_menu_title(link, "Open Link in New Window",
                                 link_url="https://example.com/") == "Open Link in New Tab"
    assert bp.context_menu_title("WKMenuItemIdentifierOpenImageInNewWindow", "x",
                                 image_url="https://example.com/a.png") == "Open Image in New Tab"
    # Nothing a tab can show: the item would do nothing, so it goes.
    assert bp.context_menu_title(link, "x", link_url="javascript:void(0)") is None
    assert bp.context_menu_title("WKMenuItemIdentifierOpenImageInNewWindow", "x",
                                 image_url="blob:https://x/1") is None
    # Everything else stays as the engine proposed it.
    assert bp.context_menu_title("WKMenuItemIdentifierCopy", "Copy") == "Copy"
    assert bp.context_menu_title(None, "Inspect Element") == "Inspect Element"


def test_one_question_names_the_site_and_every_kind_asked_together():
    # getUserMedia({video, audio}) is ONE request: one question (D1750).
    q = bp.permission_question
    assert q(["microphone", "camera"], "https://meet.example.com/") == \
        "meet.example.com wants to use your camera and microphone"
    assert q(["camera", "camera"], "https://meet.example.com/") == \
        "meet.example.com wants to use your camera"
    assert q(["screen"], "https://meet.example.com/") == "meet.example.com wants to share your screen"
    assert q(["camera", "microphone", "screen"], "https://x.example/") == \
        "x.example wants to use your camera and microphone and share your screen"
    assert bp.permission_prompt("geolocation", "http://localhost:3000") == \
        "localhost wants to know your location"
    for kind in ("notifications", "midi", "other", "multiple_downloads", "", None):
        assert bp.permission_prompt(kind, "https://x.example/") is None
    # One unknown kind refuses the whole request.
    assert q(["camera", "midi"], "https://x.example/") is None
    assert q([], "https://x.example/") is None
    for origin in (None, "", "file:///x", "about:blank"):
        assert bp.permission_prompt("camera", origin) is None


def test_the_user_agent_names_a_current_chrome_never_older_than_the_engine():
    # D1751: Slack turns away Chrome 142 and below; the engine is 139.
    import datetime

    major = bp.user_agent_chrome_major
    assert major(139, datetime.date(2025, 8, 5)) == 139           # the base release
    assert major(139, datetime.date(2026, 12, 22)) == 155         # two behind the train
    assert major(160, datetime.date(2026, 12, 22)) == 160         # a newer engine wins
    assert major("x", datetime.date(2025, 8, 5)) == 137
    assert bp.user_agent_product("FusedRender/1.2", 139, datetime.date(2026, 12, 22)) == \
        "Chrome/155.0.0.0 FusedRender/1.2"


def test_an_answer_is_remembered_per_origin_not_per_host():
    assert bp.origin_key("http://localhost:3000/a") == "http://localhost:3000"
    assert bp.origin_key("http://localhost:5173/") == "http://localhost:5173"
    assert bp.origin_key("https://Example.com/x") == "https://example.com:443"
    assert bp.origin_key("http://example.com") == "http://example.com:80"
    assert bp.origin_key("https://example.com") != bp.origin_key("http://example.com")
    for junk in (None, "", "about:blank", "file:///x", "example.com"):
        assert bp.origin_key(junk) == ""


def test_a_page_may_open_a_tab_only_after_a_press():
    now = 1000.0
    assert not bp.activated(now, 0.0, 0.0)                      # never pressed: a timer's popup
    assert bp.activated(now, now - 1.0, 0.0)                    # just clicked
    assert not bp.activated(now, now - bp.ACTIVATION_S - 0.1, 0.0)
    assert bp.activated(now, 0.0, now + 30.0)                   # a right-click's menu is still up
    assert not bp.activated(now, now + 5.0, 0.0)                # a clock that went backwards


def test_the_native_sides_own_ids():
    assert bp.is_native_id("p1") and bp.is_native_id("p4096")
    for vid in ("w1", "p", "px1", "p1x", "P1", "", None, 1):
        assert not bp.is_native_id(vid)


# ---- the web page's own message ---------------------------------------------------

def test_a_web_page_can_only_say_where_its_icon_is():
    assert bp.web_page_message(_msg(favicon="https://github.com/favicon.ico")) == \
        "https://github.com/favicon.ico"
    for body in (
        _msg(op="external", url="https://evil.example/"), _msg(op="bye"), _msg(op="hello"),
        _msg(favicon="javascript:alert(1)"), _msg(favicon="data:image/png;base64,AAAA"),
        _msg(favicon="file:///etc/passwd"), _msg(favicon="https://x.example/" + "a" * 3000),
        "open:/home", "host", "[]", "x" * 5000, None, 3,
    ):
        assert bp.web_page_message(body) is None


def test_a_web_page_can_only_say_a_video_cannot_play():
    assert bp.web_media_message(_msg(media="unsupported")) is True
    for body in (_msg(media="unsupported", extra=1), _msg(media="other"), _msg(favicon="https://a.b/i.png"),
                 '"media"', "x" * 100, None, 3):
        assert bp.web_media_message(body) is False


def test_the_media_probe_counts_format_failures_only_and_reads_no_text():
    js = bp.MEDIA_SCRIPT
    assert "messageHandlers.%s.postMessage" % bp.HANDLER_NAME in js and js.count("postMessage") == 1
    assert "'error'" in js and ",true)" in js                       # capture phase: error does not bubble
    assert "NO_SUPPORTED_STREAMS" in js and "Format error" not in js  # a missing file is not a format
    assert "__fusedMediaWatch" in js                                  # once per document
    for reads in ("innerText", "textContent", "localStorage", "cookie", "fetch(", "XMLHttpRequest"):
        assert reads not in js


def test_the_media_probe_blames_an_mp4_source_only_on_an_engine_without_h264():
    """A <source> MP4 that left its element with nothing to play is a format
    failure only when the engine cannot play H.264 + AAC at all; on the codec
    engine (D1761) it was a missing file or a network error, and the line
    "a format the built-in browser can't play" would be wrong (a 404 .mp4
    said it). The engine is asked by codec, not by container: a bare
    "video/mp4" is a "maybe" on every engine."""
    js = bp.MEDIA_SCRIPT
    assert 'avc1.42E01E, mp4a.40.2' in js
    assert "mp4&&m.canPlayType(H264)===''" in js
    # the MP4-family match no longer tells on its own
    assert ")tell();},0)" in js and "||/\\.(mp4|m4v|m4a|mov)([?#]|$)/i.test(el.src||''))tell()" not in js


def test_the_icon_probe_posts_on_the_browser_channel_only():
    assert "messageHandlers.%s.postMessage" % bp.HANDLER_NAME in bp.FAVICON_SCRIPT
    assert bp.FAVICON_SCRIPT.count("messageHandlers") == 1


# ---- keys ----------------------------------------------------------------------------

CMD, CTRL, ALT, SHIFT = 1 << 20, 1 << 18, 1 << 19, 1 << 17


@pytest.mark.parametrize("chars,flags,combo", [
    ("t", CMD, "meta+t"),
    ("W", CMD | SHIFT, "meta+shift+w"),
    ("k", CTRL, "ctrl+k"),
    ("l", CMD | CTRL | ALT | SHIFT, "meta+ctrl+alt+shift+l"),
    ("]", CMD | SHIFT, "meta+shift+]"),
    ("1", CMD | (1 << 16), "meta+1"),          # Caps Lock is no modifier of the combo
])
def test_a_combo_is_spelled_the_frontends_way(chars, flags, combo):
    assert bp.combo_of(chars, flags) == combo


@pytest.mark.parametrize("chars,flags", [
    ("t", 0), ("t", SHIFT), ("t", ALT), ("", CMD), (None, CMD), ("ab", CMD),
    (" ", CMD), ("\r", CMD), ("\x1b", CMD), ("", CMD), ("t", "x"),
])
def test_a_press_that_is_never_forwarded(chars, flags):
    assert bp.combo_of(chars, flags) is None


# ---- geometry --------------------------------------------------------------------------

def test_the_scale_is_one_unless_the_page_is_zoomed():
    assert bp.scale_factor(2, 2) == 1.0
    assert bp.scale_factor(2.5, 2) == 1.25
    assert bp.scale_factor(1, 2) == 0.5
    for dpr, backing in ((None, 2), (2, 0), ("x", 2), (float("nan"), 2), (1000, 1)):
        assert bp.scale_factor(dpr, backing) == 1.0


def test_a_view_is_framed_inside_the_content_view():
    assert bp.view_frame((200, 36, 800, 600), 1.0, 1280, 840) == (200, 36, 800, 600)
    assert bp.view_frame((200, 36, 800, 600), 1.25, 1280, 840) == (250, 45, 1000, 750)
    # Sticking out is cut; wholly outside, or thinner than a point, is nothing.
    assert bp.view_frame((-50, -10, 300, 200), 1.0, 1280, 840) == (0, 0, 250, 190)
    assert bp.view_frame((1200, 800, 300, 200), 1.0, 1280, 840) == (1200, 800, 80, 40)
    assert bp.view_frame((1280, 0, 100, 100), 1.0, 1280, 840) is None
    assert bp.view_frame((10, 10, 0.4, 100), 1.0, 1280, 840) is None
    assert bp.view_frame(None, 1.0, 1280, 840) is None


def test_holes_are_whole_in_the_views_own_coordinates():
    frame = (200, 36, 800, 600)
    holes = [
        (180, 120, 260, 180, 12),     # a card sticking in from the left
        (420, 30, 200, 240, 8),       # a menu dropping in from the strip above
        (0, 0, 100, 30, 4),           # wholly outside
        (900, 500, 400, 400, 500),    # past the bottom-right corner; an oversized radius
    ]
    # Whole boxes, radius kept: the mask rounds the corners inside the view
    # and cuts straight where a box leaves it.
    assert bp.local_holes(frame, holes, 1.0) == [
        (-20, 84, 260, 180, 12),
        (220, -6, 200, 240, 8),
        (700, 464, 400, 400, 200),
    ]
    assert bp.local_holes(None, holes, 1.0) == []
    # Zoomed: holes scale with the page, like the frame.
    assert bp.local_holes((250, 45, 1000, 750), [(220, 56, 40, 40, 4)], 1.25) == [(25, 25, 50, 50, 5)]


def test_a_press_in_a_hole_is_the_shells():
    holes = [(-20, 84, 260, 180, 12), (220, -6, 200, 240, 8)]
    assert bp.in_hole(holes, 50, 100) and bp.in_hole(holes, 230, 10)
    # A rounded corner is still the card's.
    assert bp.in_hole(holes, 0, 84)
    assert not bp.in_hole(holes, 600, 400) and not bp.in_hole(holes, 240, 84 + 180)
    assert not bp.in_hole([], 1, 1)


def test_numbers_and_keys_that_would_raise_are_just_refused():
    big = "9" * 400
    assert bp.parse_message('{"op":"sync","dpr":%s,"views":[{"id":"w1","rect":[0,0,%s,10]}]}' % (big, big)) == {
        "op": "sync", "dpr": None,
        "views": [{"id": "w1", "url": None, "rect": None, "holes": [], "block": False, "dim": None,
                   "profile": None, "chat": None}], "front": None}
    assert bp.combo_of("\u0130", 1 << 20) is None      # one character, two once lower-cased


def test_sync_front_names_one_of_its_views_or_none():
    msg = '{"op":"sync","dpr":2,"views":[{"id":"w1","rect":null}],"front":%s}'
    assert bp.parse_message(msg % '"w1"')["front"] == "w1"
    assert bp.parse_message(msg % '"w9"')["front"] is None
    assert bp.parse_message(msg % "null")["front"] is None
    assert bp.parse_message(msg % "7")["front"] is None


def test_nav_takes_the_zoom_steps():
    for do in ("zoom_in", "zoom_out"):
        msg = bp.parse_message(json.dumps({"op": "nav", "id": "b1", "do": do}))
        assert msg == {"op": "nav", "id": "b1", "do": do, "url": None}


# ---- a view's picture (D1708) ------------------------------------------------------

def test_shot_asks_for_one_view_by_a_counter():
    assert bp.parse_message(_msg(op="shot", id="w1", n=3)) == {"op": "shot", "id": "w1", "n": 3}
    for bad in (_msg(op="shot", id="w1"), _msg(op="shot", id="w1", n=True), _msg(op="shot", id="w1", n=-1),
                _msg(op="shot", id="w1", n=1.5), _msg(op="shot", id="w1", n=2 ** 31),
                _msg(op="shot", id="bad id", n=1)):
        assert bp.parse_message(bad) is None


def test_shot_event_carries_a_png_and_nothing_else():
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\0" * 16).decode()
    ok = bp.shot_event("w1", 4, json.dumps({"data": png}), None)
    assert ok == {"type": "shot", "id": "w1", "n": 4, "data": "data:image/png;base64," + png}
    gif = base64.b64encode(b"GIF89a" + b"\0" * 16).decode()
    for result, error in ((json.dumps({"data": png}), "no browser"), (None, None), ("not json", None),
                          (json.dumps([png]), None), (json.dumps({"data": gif}), None),
                          (json.dumps({"data": png + '");x'}), None), (json.dumps({"data": ""}), None),
                          (json.dumps({"data": png[:-4] + "*" + png[-3:]}), None),
                          (json.dumps({"data": png + "A"}), None)):
        assert bp.shot_event("w1", 4, result, error) == {"type": "shot", "id": "w1", "n": 4, "data": None}


def test_shot_event_refuses_a_picture_too_big_to_carry(monkeypatch):
    monkeypatch.setattr(bp, "MAX_SHOT", 8)
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\0" * 16).decode()
    assert bp.shot_event("w1", 1, json.dumps({"data": png}), None)["data"] is None


# ---- browser profiles (D1741 / SPEC BT-15) ------------------------------------------

def test_a_view_names_its_profile_by_id_and_a_bad_one_drops_the_view():
    msg = bp.parse_message(_msg(op="sync", views=[
        {"id": "w1", "profile": "bp_0123456789ab"},
        {"id": "w2", "profile": None},
        {"id": "w3"},
        {"id": "w4", "profile": "/Users/x/.cookies"},     # a path is never a profile
        {"id": "w5", "profile": "bp_0123456789ab\n"},
        {"id": "w6", "profile": 7},
    ]))
    assert [(v["id"], v["profile"]) for v in msg["views"]] == [
        ("w1", "bp_0123456789ab"), ("w2", None), ("w3", None)]


def test_hello_says_whether_the_engine_keeps_profiles_apart():
    assert bp.hello_event(True) == {"type": "hello", "v": bp.PROTOCOL_VERSION, "profiles": True, "pick": False}
    assert bp.hello_event(0)["profiles"] is False
    assert bp.hello_event(True, True)["pick"] is True


def test_pick_asks_for_the_element_at_a_point_of_one_view():
    ok = _msg(op="pick", id="w1", n=3, x=10, y=20.5, w=800)
    assert bp.parse_message(ok) == {"op": "pick", "id": "w1", "n": 3, "x": 10.0, "y": 20.5, "w": 800.0}
    base = dict(op="pick", id="w1", n=3, x=10, y=20, w=800)
    for change in ({"id": "bad id"}, {"n": -1}, {"n": True}, {"n": 1.5}, {"x": -1}, {"y": "5"}, {"x": None},
                   {"w": 0}, {"w": float("nan")}, {"x": 10 ** 7}, {"x": True}):
        assert bp.parse_message(_msg(**{**base, **change})) is None, change
    assert bp.parse_message(_msg(op="pick", id="w1", n=3, x=1, y=1)) is None


def test_pick_script_is_the_pick_function_applied_to_numbers():
    src = bp.pick_script(12, 30.5, 640)
    assert src.endswith("})(12.0, 30.5, 640.0)")
    assert "elementFromPoint" in src


def _picked(**over):
    return json.dumps({"id": "", "path": "div:nth-of-type(1)", "tag": "div", "text": "hi",
                       "rect": [1, 2, 3, 4], **over})


def test_pick_event_describes_one_element_and_trusts_nothing():
    assert bp.pick_event("w1", 2, _picked()) == {"type": "pick", "id": "w1", "n": 2, "el": {
        "id": "", "path": "div:nth-of-type(1)", "tag": "div", "text": "hi", "rect": [1.0, 2.0, 3.0, 4.0]}}
    # Strings are cut to length.
    el = bp.pick_event("w1", 2, _picked(text="x" * 500, id="i" * 999, path="p" * 9999))["el"]
    assert len(el["text"]) == bp.MAX_PICK_TEXT and len(el["id"]) == bp.MAX_PICK_ID
    assert len(el["path"]) == bp.MAX_PICK_PATH
    none = {"type": "pick", "id": "w1", "n": 2, "el": None}
    for bad in (None, "null", "[]", "{", _picked(id="", path=""), _picked(tag=""), _picked(tag=3),
                _picked(text=None), _picked(rect=[1, 2, 3]), _picked(rect=[1, 2, 3, "4"]),
                _picked(rect=[1, 2, 3, True]), _picked(rect=[1, 2, 3, 10 ** 9]), "x" * 20000):
        assert bp.pick_event("w1", 2, bad) == none, bad


def test_devtools_value_is_the_string_of_a_clean_evaluate():
    good = json.dumps({"result": {"type": "string", "value": "abc"}})
    assert bp.devtools_value(good) == "abc"
    for bad in (None, "{", "[]", json.dumps({"result": {"type": "number", "value": 1}}),
                json.dumps({"result": {"value": "x"}, "exceptionDetails": {}}), json.dumps({})):
        assert bp.devtools_value(bad) is None


def test_an_open_event_carries_only_a_profile_id():
    assert bp.open_event("https://a.example/", None, "w1", "bp_0123456789ab")["profile"] == \
        "bp_0123456789ab"
    assert bp.open_event("https://a.example/", None, "w1", "../x")["profile"] is None


def test_drive_event_names_a_chat_only_when_it_is_an_id():
    assert bp.drive_event("w1", True, "sess-1") == {"type": "drive", "id": "w1", "on": True, "chat": "sess-1"}
    assert bp.drive_event("w1", False, "a b")["chat"] is None
    assert bp.drive_event("w1", False)["chat"] is None
    assert "over" not in bp.drive_event("w1", False, "s") and bp.drive_event("w1", False, "s", True)["over"] is True


def test_sync_names_the_chat_a_tab_carries():
    msg = '{"op":"sync","dpr":2,"views":[{"id":"w1","rect":null,"chat":%s}]}'
    assert bp.parse_message(msg % '"sess-1"')["views"][0]["chat"] == "sess-1"
    assert bp.parse_message(msg % '"a b"')["views"][0]["chat"] is None
    assert bp.parse_message(msg % "null")["views"][0]["chat"] is None


def test_the_chats_open_event_asks_for_a_fresh_tab():
    assert "fresh" not in bp.open_event("https://a.test/", None, None)
    assert bp.open_event("https://a.test/", None, None, fresh=True)["fresh"] is True
