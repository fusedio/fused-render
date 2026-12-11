"""The capability table (fused_render/capabilities.py): where each OS-bound
feature runs, and how the server and the shell read it."""
import pytest

from fused_render import _platform, capabilities
from fused_render.server.routers.config import api_config


def test_every_row_names_only_known_platforms():
    assert capabilities.FEATURES
    for feature, platforms in capabilities.FEATURES.items():
        assert platforms, f"{feature} runs nowhere: delete the row"
        assert set(platforms) <= set(capabilities.PLATFORMS), feature


@pytest.mark.parametrize("raw, want", [
    ("darwin", "darwin"), ("linux", "linux"), ("linux2", "linux"),
    ("win32", "win32"), ("freebsd14", None),
])
def test_current_normalises_the_platform(raw, want):
    assert capabilities.current(raw) == want


def test_current_follows_the_seam_flag(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert capabilities.current() == "win32"


def test_supported_answers_per_platform():
    assert capabilities.supported("bots", "linux") is True
    assert capabilities.supported("bots", "win32") is True
    assert capabilities.supported("local_ai", "win32") is False
    assert capabilities.supported("imessage", "darwin") is True
    assert capabilities.supported("imessage", "linux") is False
    # An OS with no column runs nothing OS-bound.
    assert capabilities.supported("bots", "freebsd14") is False


def test_an_unknown_feature_raises_instead_of_reading_unsupported():
    with pytest.raises(KeyError):
        capabilities.supported("botz", "linux")


def test_snapshot_covers_every_feature():
    snap = capabilities.snapshot("win32")
    assert set(snap) == set(capabilities.FEATURES)
    assert snap["bots"] is True and snap["imessage"] is False
    assert capabilities.snapshot("darwin")["imessage"] is True


def test_config_serves_the_snapshot(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    config = api_config(start_dir="/tmp", token=None)
    assert config["capabilities"] == capabilities.snapshot("win32")
    assert config["bots_available"] is config["capabilities"]["bots"] is True
