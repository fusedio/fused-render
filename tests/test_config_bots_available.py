"""/api/config says whether the Bots feature exists on this machine, so the
shell can hide it where the server never runs it. Bots run on macOS, Linux and
Windows (fused_render/capabilities.py); the flag follows the table's row."""
from fused_render import _platform, capabilities
from fused_render.server.routers.config import api_config


def _config():
    return api_config(start_dir="/tmp", token=None)


def test_bots_are_available_off_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    assert _config()["bots_available"] is True


def test_bots_are_available_on_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert _config()["bots_available"] is True
    assert _config()["capabilities"]["bots"] is True
    # What stays Apple-only is said per feature, so the shell hides just that.
    assert _config()["capabilities"]["imessage"] is False
    assert _config()["capabilities"]["bot_profile_encryption"] is False


def test_the_flag_follows_the_capability_row(monkeypatch):
    monkeypatch.setitem(capabilities.FEATURES, "bots", frozenset({"darwin"}))
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert _config()["bots_available"] is False


def test_onboarding_counts_chrome_on_windows(monkeypatch):
    # Bots run on Windows, so the Chrome step is a real step there too.
    from fused_render.bots import browser
    from fused_render.shell import onboarding

    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(browser, "chrome_candidates", lambda: [])
    stages = {}
    onboarding._observe(stages)
    assert stages["chrome"]["status"] == "pending"


def test_onboarding_reports_chrome_not_applicable_without_bots(monkeypatch):
    # The Chrome step only matters for bots; where they do not exist it leaves
    # the meter (`n/a`, which the wizard does not count) instead of nagging.
    from fused_render.shell import onboarding

    monkeypatch.setitem(capabilities.FEATURES, "bots", frozenset())
    stages = {}
    onboarding._observe(stages)
    assert stages["chrome"]["status"] == "n/a"


def test_onboarding_still_walks_chrome_candidates_elsewhere(monkeypatch):
    from fused_render.bots import browser
    from fused_render.shell import onboarding

    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    monkeypatch.setattr(browser, "chrome_candidates", lambda: [])
    stages = {}
    onboarding._observe(stages)
    assert stages["chrome"]["status"] == "pending"
