"""The Windows capture backend (fused_render/capture/_windows.py): a GDI still,
and recording handed to the page's encoder through `_sink`.

The monitor arithmetic is pure and runs everywhere; the `BitBlt` itself runs on
the Windows CI job."""
import sys

import pytest

from fused_render import _platform, capabilities, capture
from fused_render.capture import _sink, _windows


def test_the_dispatcher_hands_windows_its_backend(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert capture._backend() is _windows
    assert capabilities.supported("screen_capture", "win32") is True


def test_recording_is_the_sinks():
    """One implementation of page-fed recording for Linux and Windows."""
    for name in ("attach", "detach", "ext", "failure", "start_audio", "start_screen", "stop"):
        assert getattr(_windows, name) is getattr(_sink, name), name


def test_a_display_of_none_means_every_screen():
    """A still of "the screen" on a two-monitor desk is both of them."""
    monitors = [
        {"id": 1, "x": 0, "y": 0, "width": 1920, "height": 1080, "main": True},
        {"id": 2, "x": 1920, "y": -200, "width": 2560, "height": 1440,
         "main": False},
    ]
    whole = _windows._pick(None, monitors)
    # The union, not the primary and not a bounding box of the sizes: monitor 2
    # starts 200px above the origin and ends 160px below monitor 1's bottom.
    assert (whole["x"], whole["y"]) == (0, -200)
    assert (whole["width"], whole["height"]) == (4480, 1440)
    assert _windows._pick(2, monitors)["width"] == 2560


def test_an_unknown_display_names_the_ones_that_exist():
    monitors = [{"id": 1, "x": 0, "y": 0, "width": 8, "height": 6,
                 "main": True}]
    with pytest.raises(capture.CaptureError) as caught:
        _windows._pick(7, monitors)
    assert "this machine has 1" in str(caught.value)
    with pytest.raises(capture.CaptureError):
        _windows._pick("left", monitors)


def test_a_rect_is_relative_to_the_chosen_monitor():
    """`rect` means the same thing on every backend — points inside the display
    the caller named — so the second monitor's own origin has to be added."""
    monitor = {"id": 2, "x": 1920, "y": -200, "width": 2560, "height": 1440,
               "main": False}
    assert _windows._region(monitor, None) == (1920, -200, 2560, 1440)
    assert _windows._region(monitor, (10, 20, 100, 50)) == (1930, -180, 100, 50)


def test_windows_refuses_only_what_the_sink_refuses():
    assert _windows.refuse("screenshot", {"display": 2, "cursor": True}) is None
    assert _windows.refuse("screen", {"display": 2}) is not None


def test_a_browser_rect_lands_on_its_monitor_in_physical_pixels():
    one = [{"id": 1, "x": 0, "y": 0, "width": 2560, "height": 1440, "main": True, "scale": 2.0}]
    display, local = _windows._locate((100, 50, 200, 100), one, 2.0)
    assert display == 1 and tuple(local) == (200.0, 100.0, 400.0, 200.0)
    with pytest.raises(capture.CaptureError):
        _windows._locate((1200, 50, 200, 100), one, 2.0)  # hangs off the right edge (1280 DIPs wide)


def test_probe_never_raises_and_says_the_browser_refines_recording(monkeypatch):
    def boom():
        raise OSError("no desktop")

    monkeypatch.setattr(_windows, "_monitors", boom)
    got = _windows.probe()
    assert got["client"] is True and got["displays"] == []
    assert got["video"]["available"] is True
    assert got["screenshot"]["reason"]


# ------------------------------------------------------------ real Windows ---
WINDOWS_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="calls GDI")


@WINDOWS_ONLY
def test_real_probe_lists_a_display():
    got = _windows.probe()
    assert isinstance(got["displays"], list)
    if not got["displays"]:
        pytest.skip("this session has no display (a service session)")
    first = got["displays"][0]
    assert first["width"] > 0 and first["height"] > 0


@WINDOWS_ONLY
def test_real_still_writes_a_png_of_the_requested_size(tmp_path):
    PIL = pytest.importorskip("PIL.Image")
    if not _windows.probe()["displays"]:
        pytest.skip("this session has no display (a service session)")
    out = str(tmp_path / "shot.png")
    try:
        size = _windows.screenshot(out, {"rect": [0, 0, 64, 48], "display": _windows.probe()["displays"][0]["id"]})
    except RuntimeError as e:
        if "BitBlt" in str(e):
            pytest.skip(f"this session cannot be read by GDI: {e}")
        raise
    assert size == {"width": 64, "height": 48}
    with PIL.open(out) as im:
        assert im.size == (64, 48) and im.format == "PNG"
