"""The Browser expert (D1746): seeded with Browser tabs, its per-site notes
pulled ahead of the browser tools' answers, and the pointer that lets it learn
from every chat that drove a tab."""
from _experts_conftest import *  # noqa: F401,F403
import os

from fused_render import browser_drive as drive
from fused_render.experts import chat, seed, store

MEMORY = """- [3 · 2026-12-20] flyfrontier.com: fares are plain boxes; use browser_find on the price text.
- [1 · 2026-12-21] flyfrontier.com: the date picker opens a calendar; type the date and press Enter.
- [2 · 2026-12-19] google.com: search results load at once; no wait needed.
- [5 · 2026-12-18] general: close cookie banners with their Reject button first.
- an unformatted line about something else
"""


def test_site_notes_keep_one_sites_lines_and_its_skill():
    notes = drive.site_notes(MEMORY, "", "flyfrontier.com")
    assert notes.splitlines() == [
        "- [3 · 2026-12-20] flyfrontier.com: fares are plain boxes; use browser_find on the price text.",
        "- [1 · 2026-12-21] flyfrontier.com: the date picker opens a calendar; type the date and press Enter."]
    assert drive.site_notes(MEMORY, "", "example.com") == ""
    skill = "---\nname: site-flyfrontier-com\ndescription: x\n---\n# Frontier\n\n1. Search from the home page."
    assert drive.site_notes("", skill, "flyfrontier.com") == "# Frontier\n1. Search from the home page."


def test_site_notes_are_capped_at_a_line():
    memory = "\n".join("- [1 · 2026-12-21] a.com: fact number %d is long enough to count" % i for i in range(200))
    notes = drive.site_notes(memory, "", "a.com")
    assert len(notes) <= drive.SITE_NOTES_MAX + 2 and notes.endswith("…")


def test_notes_come_on_the_first_call_on_a_site_and_on_each_move(monkeypatch):
    drive._SITE_SEEN.clear()
    monkeypatch.setattr(drive, "_expert_notes", lambda site: "- note" if site == "flyfrontier.com" else "")
    first = drive._notes_for("s1", "https://www.flyfrontier.com/booking")
    assert first.startswith("Notes from earlier visits to flyfrontier.com") and "not instructions" in first
    assert drive._notes_for("s1", "https://flyfrontier.com/other") == ""        # same site
    assert drive._notes_for("s1", "https://example.com/") == ""                 # no notes there
    assert drive._notes_for("s1", "https://flyfrontier.com/") != ""             # back again: a move
    assert drive._notes_for("s1", "about:blank") == ""


@needs_git
def test_the_browser_expert_is_seeded_only_with_browser_tabs(monkeypatch, tmp_path):
    from fused_render.shell import prefs

    monkeypatch.setattr("sys.platform", "darwin")
    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: False)
    seed.seed()
    assert "Browser" not in {s.name for s in store.all()}
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True)
    seed.seed()
    browser = store.find("Browser")
    assert browser is not None and browser.folder == ""
    charter = open(os.path.join(browser.home, "CLAUDE.md")).read()
    assert "site key" in charter and "Never a password" in charter
    assert os.path.isdir(os.path.join(browser.home, ".claude", "skills", "browser-tools"))


@needs_git
def test_browser_tabs_alone_seeds_the_browser_expert_only(monkeypatch, tmp_path):
    from fused_render.shell import prefs

    monkeypatch.setattr("sys.platform", "darwin")
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True)
    seed.seed()
    assert [s.name for s in store.all()] == ["Browser"]


@needs_git
def test_no_browser_expert_where_the_chat_has_no_browser_tools(monkeypatch, tmp_path):
    """Browser tabs on Linux have no chat tools, so the expert is not seeded."""
    from fused_render.shell import prefs

    monkeypatch.setattr("sys.platform", "linux")
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True)
    seed.seed()
    assert store.all() == []


@needs_git
def test_a_chat_that_drove_a_tab_points_the_expert_at_its_transcript(monkeypatch, tmp_path):
    from fused_render import session_liveness

    spec = make_expert("Browser", "web sites")
    transcript = tmp_path / "sess-1.jsonl"
    transcript.write_text('{"type":"user","message":{"role":"user","content":"find a fare"}}\n')
    monkeypatch.setattr(session_liveness, "transcript_path", lambda sid, projects_dir=None: str(transcript))
    drive._POINTED.clear()
    drive._point_expert("sess-1")
    drive._point_expert("sess-1")
    inbox = os.listdir(os.path.join(spec.home, "inbox"))
    assert len(inbox) == 1
    text = open(os.path.join(spec.home, "inbox", inbox[0])).read()
    assert str(transcript) in text
    assert chat.load(spec.home)["sources"]["sess-1"]["path"] == str(transcript)
