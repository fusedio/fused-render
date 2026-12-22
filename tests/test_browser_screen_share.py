"""What a browser tab's screen share offers (D1785 / SPEC BT-30): pure logic,
no AppKit, no macOS permission read."""
from fused_render import browser_screen_share as bss


def _win(number, owner, title, pid=200, layer=0, w=800, h=600, alpha=1.0):
    return {"kCGWindowNumber": number, "kCGWindowOwnerName": owner, "kCGWindowName": title,
            "kCGWindowOwnerPID": pid, "kCGWindowLayer": layer, "kCGWindowAlpha": alpha,
            "kCGWindowBounds": {"X": 0, "Y": 0, "Width": w, "Height": h}}


def test_source_ids_are_chromium_desktop_media_ids():
    assert bss.screen_id(69733632) == "screen:69733632:0"
    assert bss.window_id(4242) == "window:4242:0"


def test_screens_main_first_named_only_when_there_are_several():
    assert bss.screen_rows([(1, "Built-in Retina Display")]) == [
        {"id": "screen:1:0", "kind": "screen", "label": "Entire screen", "pid": None}]
    rows = bss.screen_rows([(1, "Built-in"), (2, "LG\u202eUltraFine"), ("bad", "x")])
    assert [r["label"] for r in rows] == ["Entire screen — Built-in", "Entire screen — LG UltraFine"]
    assert [r["id"] for r in rows] == ["screen:1:0", "screen:2:0"]


def test_windows_offered_are_other_apps_titled_normal_windows_front_to_back():
    own = 100
    infos = [
        _win(10, "Google Chrome", "Q3 plan - Google Slides"),
        _win(11, "Fused Render", "Meet", pid=own),                 # this app's own: never
        _win(12, "Finder", "", pid=201),                            # no title (no permission)
        _win(13, "Dock", "Dock", pid=202),                          # the system's
        _win(14, "Menubar", "Item", pid=203, layer=25),             # not a normal window
        _win(15, "Tiny", "Palette", pid=204, w=40, h=300),          # too small
        _win(16, "Ghost", "Hidden", pid=205, alpha=0),              # invisible
        _win(17, "Preview", "Preview", pid=206),                    # title = app name
        {"kCGWindowOwnerName": "Broken"},                           # malformed
        _win(18, "Notes", "a\nb\tc " + "x" * 200, pid=207),
    ]
    rows = bss.window_rows(infos, own)
    assert [r["id"] for r in rows] == ["window:10:0", "window:17:0", "window:18:0"]
    assert rows[0] == {"id": "window:10:0", "kind": "window",
                       "label": "Google Chrome — Q3 plan - Google Slides", "pid": 200}
    assert rows[1]["label"] == "Preview"
    assert "\n" not in rows[2]["label"] and len(rows[2]["label"]) <= len("Notes — ") + bss.MAX_TITLE


def test_windows_are_capped():
    rows = bss.window_rows([_win(i, "App", f"Doc {i}") for i in range(100)], own_pid=1)
    assert len(rows) == bss.MAX_WINDOWS and rows[0]["id"] == "window:0:0"


def test_macos_asked_marker_lives_in_the_private_home(monkeypatch, tmp_path):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    assert bss.asked_before() is False
    bss.mark_asked()
    assert bss.asked_before() is True
    assert str(tmp_path / "home") in bss._asked_path()


def test_chosen_reads_the_menu_tag():
    class Item:
        def __init__(self, tag):
            self._tag = tag

        def tag(self):
            return self._tag

    class Popup:
        def __init__(self, tag):
            self.item = Item(tag) if tag is not None else None

        def selectedItem(self):
            return self.item

    rows = [{"id": "screen:1:0"}, {"id": "window:5:0"}]
    assert bss.chosen(Popup(1), rows) == "window:5:0"
    assert bss.chosen(Popup(7), rows) is None
    assert bss.chosen(Popup(None), rows) is None
