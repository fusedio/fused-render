"""The suggestion pills on a browser tab's page (D1767, SPEC BT-29): the
server marks a sign-in page so the page's stack stays away, and native tells
the host when a page's own full screen starts and ends."""
from fused_render import browser_pills as bpl
from fused_render import browser_policy as bp


def test_a_signin_page_is_marked_and_other_pages_are_not(monkeypatch, tmp_path):
    monkeypatch.setattr(bpl, "enabled", lambda: True)
    monkeypatch.setattr(bpl, "_profile_rows", lambda pid: [{"path": str(tmp_path)}])
    monkeypatch.setattr(bpl, "patterns_pills", lambda folders, now=None: [])
    monkeypatch.setattr(bpl, "refine_enabled", lambda: False)
    out = bpl.answer("https://accounts.google.com/signin/v2", "bp_000000000000")
    assert out["signin"] is True and out["mode"] == "patterns"
    assert "signin" not in bpl.answer("https://www.google.com/", "bp_000000000000", start=True)
    assert "signin" not in bpl.answer("https://example.com/a", "bp_000000000000")


def test_fullscreen_event_shape():
    assert bp.fullscreen_event("v1", True) == {"type": "fullscreen", "id": "v1", "on": True}
    assert bp.fullscreen_event("v1", 0) == {"type": "fullscreen", "id": "v1", "on": False}
