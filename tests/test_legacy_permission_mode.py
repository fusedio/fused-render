"""A stored `riskyStrict` (a retired second Ask-when-risky mode) reads as `risky` (D1804)."""
from fused_render import schedule, tasks_store
from fused_render.agent_backends import roots
from fused_render.shell import prefs


def test_the_alias_maps_only_the_retired_spelling():
    assert roots.canonical_permission_mode("riskyStrict") == "risky"
    assert roots.canonical_permission_mode("risky") == "risky"
    assert roots.canonical_permission_mode("bogus") == "bogus"
    assert roots.canonical_permission_mode(None) is None


def test_a_stored_session_mode_loads_as_risky():
    state = {"s1": {"permission": "riskyStrict"}}
    assert tasks_store.session_permission(state, "s1") == "risky"


def test_a_schedule_names_it_and_gets_risky():
    assert "riskyStrict" not in schedule.PERMISSION_MODES
    assert schedule.least_permissive("riskyStrict", "auto") == "risky"


def test_the_default_pref_loads_as_risky(monkeypatch):
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"claude_default_permission": "riskyStrict"})
    assert prefs.claude_default_permission() == "risky"
