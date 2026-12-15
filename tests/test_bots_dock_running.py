"""A bot's `running` flag in the Dock's and the launcher's rows (`dock._bot_rows`, read by ⌘K and the ⌥Space
launcher too) is the one status every bot dot draws in progress — `running` alone (D1687). A bot in `error` once
wore the green "running" dot there while every other surface drew it red."""
from _bots_conftest import *  # noqa: F401,F403 — FusedBot's conftest fixtures (app_home, client, …)
from test_bots_routes import make, ws  # noqa: F401 — `ws` is a fixture

from fused_render import dock, launcher
from fused_render.bots import registry


def _row(bid):
    return next(r for r in dock._bot_rows() if r["id"] == bid)  # noqa: SLF001


def test_only_a_running_bot_is_running_to_the_dock_and_the_launcher(client, ws):
    bid = make(client)
    b = registry.get(bid)
    for status, running in (("running", True), ("error", False), ("waiting", False), ("paused", False), ("idle", False)):
        b.set_status(status)
        row = _row(bid)
        assert row["status"] == status and row["running"] is running, status
        bot_row = next(r for r in launcher._bot_registry() if r["id"] == bid)  # noqa: SLF001
        assert bot_row["status"] == status and bot_row["running"] is running, status


def test_a_bot_that_handed_over_its_browser_needs_you_in_the_launcher_rows(client, ws):
    """A popped-out sign-in reads `paused` (D1639): `needs_you` carries the handover so the launcher's dot is red."""
    bid = make(client)
    b = registry.get(bid)
    b.set_status("paused")
    assert _row(bid)["needs_you"] is False
    b.meta["control"], b.meta["control_by"] = True, "bot"
    try:
        assert _row(bid)["needs_you"] is True
        bot_row = next(r for r in launcher._bot_registry() if r["id"] == bid)  # noqa: SLF001
        assert bot_row["status"] == "paused" and bot_row["needs_you"] is True
        b.meta["control_by"] = "user"  # the reader took over on their own: not a wait on them
        assert _row(bid)["needs_you"] is False
    finally:
        b.meta.pop("control", None), b.meta.pop("control_by", None)
