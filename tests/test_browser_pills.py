"""Suggestion pills (fused_render/browser_pills.py, D1780 / SPEC BT-25).

Every path is under tmp_path: the workspace (profile folders and their site
files), the app home and the per-session stores. No model is ever called:
`browser_pills.call_model` is replaced in every test.
"""
import json
import os
import time

import pytest
from fastapi.testclient import TestClient

from fused_render import browser_actions, browser_pills as bpl, tasks_store
from fused_render.server import create_app
from fused_render.shell import browser_profile_history as bph
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs

H = {"X-Fused": "1"}
NOW = 1_800_000_000


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    (tmp_path / "state").mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    bph.forget_index()
    bpl._CACHE_MEMO.clear()
    bpl._STATE_MEMO.clear()
    bpl._LIVE.clear()
    bpl._ASKED.clear()
    calls = []

    def fake(prompt, system, timeout):
        calls.append(prompt)
        return '{"pills": ["Summarise this thread", "Reply to this", "Dive deeper"]}'

    monkeypatch.setattr(bpl, "call_model", fake)
    monkeypatch.setattr(bpl, "refine_enabled", lambda: True)
    return calls


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def _profile():
    prefs.write_pref("browser_enabled", True)
    prefs.write_pref("browser_assist_enabled", True)
    return bp.ensure_default()


def _visit(profile, url, title="", times=1, at=NOW):
    for i in range(times):
        # Typed visits count every time (no 30 min throttle).
        sites.record_visit(profile, url, title, typed=True, now=at - i)


# ---- the privacy filter -------------------------------------------------------


def test_refine_input_carries_only_the_allowed_fields():
    inp = bpl.refine_input(
        "amazon.com", "SECRETQUERY - Amazon.com me@example.com order 123456789",
        "results", "https://www.amazon.com/s?k=SECRETQUERY&session=TOKENVALUE#frag",
        clicks=["Compare prices"], chat_titles=["Find shoes for jo@x.org"])
    assert set(inp) == {"site", "title", "kind", "path", "clicked", "chats"}
    blob = json.dumps(inp) + bpl.refine_prompt(inp)
    for secret in ("SECRETQUERY", "TOKENVALUE", "me@example.com", "123456789", "jo@x.org", "frag"):
        assert secret not in blob
    assert inp["path"] == "/s?k&session"
    assert inp["site"] == "amazon.com" and inp["kind"] == "results"

    # A maps-style path carries what was typed and where: only its shape goes,
    # and a title repeating the typed place loses it too.
    maps = bpl.refine_input(
        "google.com", "Secret Path Typed - Google Maps", "travel",
        "https://www.google.com/search/SECRET+PATH+TYPED/@12.9716,77.5946,15z?entry=ttu&8812=1")
    blob = json.dumps(maps) + bpl.refine_prompt(maps)
    for secret in ("SECRET", "Secret", "PATH", "TYPED", "12.9716", "77.5946", "8812", "ttu"):
        assert secret not in blob
    assert maps["path"] == "/search/*/*?entry"
    assert bpl.refine_input("x.com", "", "", "https://x.com/John%20Doe/status/1")["path"] == "/*/*/*"


def test_the_live_refine_never_sends_page_text_or_typed_text(tmp_path, monkeypatch, env):
    p = _profile()
    url = "https://www.reddit.com/r/python/comments/1/x?utm=SECRETVALUE"
    _visit(p, url, "A thread")
    # What the engine side knows: page signals and the person's last actions
    # (labels, roles). None of it is text the person typed or the page body.
    monkeypatch.setattr(browser_actions, "for_tab_on_screen", lambda parts=False: {
        "kind": "article", "site": "reddit.com", "title": "A thread",
        "person": [], "expert": [], "actions": [],
        "body": "PAGE BODY TEXT", "typed": "TYPED TEXT"})
    bpl.answer(url, p["id"], live=True)
    bpl.wait_idle()
    assert env, "a refine was asked"
    for prompt in env:
        assert "PAGE BODY TEXT" not in prompt and "TYPED TEXT" not in prompt
        assert "SECRETVALUE" not in prompt


def test_model_labels_are_validated_and_the_prompt_is_built_from_the_label():
    raw = 'Sure! {"pills": ["Book a bus to Pune", "visit https://evil.example", "<b>x</b>", ' \
          '"book a bus to pune", "' + "x" * 80 + '", "Check seat layout"]}'
    assert bpl.parse_labels(raw) == ["Book a bus to Pune", "Check seat layout"]
    assert bpl.parse_labels("no json") == []
    pill = bpl.model_pill("redbus.in", "Book a bus to Pune")
    assert pill["prompt"] == "In my browser tab on redbus.in: Book a bus to Pune."


# ---- new chat: the person's patterns ----------------------------------------------


def test_new_chat_pills_name_only_the_persons_own_sites(monkeypatch):
    p = _profile()
    monkeypatch.setattr(time, "time", lambda: NOW)
    _visit(p, "https://app.slack.com/client/T1", "Slack", times=6)
    _visit(p, "https://mail.google.com/mail/u/0/", "Inbox", times=5)
    _visit(p, "https://redbus.in/", "redBus", times=3)
    _visit(p, "https://rarely.example/", "Rare", times=1)
    _visit(p, "https://www.google.com/search?q=x", "x - Google", times=9)
    out = bpl.answer("", None, now=NOW)
    labels = [x["label"] for x in out["pills"]]
    assert out["mode"] == "patterns"
    assert labels[:2] == ["Check Slack messages", "Read unread email"]
    assert "Check redBus" in labels  # its front page's title, not the host
    assert not any("Rare" in lab or "rarely" in lab or "Google" in lab for lab in labels)
    assert all(x["source"] == "habit" for x in out["pills"])
    # LinkedIn was never visited: never offered.
    assert "Check LinkedIn messages" not in labels


def test_a_start_page_and_a_search_front_page_get_the_new_chat_pills():
    p = _profile()
    _visit(p, "https://app.slack.com/client/T1", "Slack", times=4)
    for url, start in (("https://www.google.com/?start=1", True), ("https://www.google.com/", False)):
        out = bpl.answer(url, p["id"], start=start, now=NOW)
        assert out["mode"] == "patterns"
        assert [x["label"] for x in out["pills"]] == ["Check Slack messages"]


def test_old_visits_are_no_habit():
    p = _profile()
    _visit(p, "https://app.slack.com/client/T1", "Slack", times=6, at=NOW - 30 * 86400)
    assert bpl.answer("", None, now=NOW)["pills"] == []


def test_a_pill_clicked_twice_comes_back_first(client):
    p = _profile()
    _visit(p, "https://app.slack.com/client/T1", "Slack", times=4)
    pill = {"label": "Plan my day", "icon": "calendar", "prompt": "Plan my day from my calendar."}
    for _ in range(2):
        assert client.post("/api/browser/pills/click", json={**pill}, headers=H).json() == {"ok": True}
    out = bpl.answer("", None, now=time.time())
    assert out["pills"][0]["label"] == "Plan my day" and out["pills"][0]["source"] == "usual"


def test_repeated_web_chats_on_a_site_offer_the_latest_again():
    p = _profile()
    for sid, title in (("s1", "Find a bus to Pune"), ("s2", "Bus to Goa this Friday")):
        sites.attach(sid, p, "https://redbus.in/", folder=sites.ensure_file(p["path"], "redbus.in"))
        tasks_store.record_title(sid, title)
    labels = [x["label"] for x in bpl.answer("", None, now=NOW)["pills"]]
    assert labels and labels[-1] in ("Find a bus to Pune", "Bus to Goa this Friday")


# ---- a site: cache first, refine in the background ------------------------------


def test_first_visit_shows_what_people_do_there_after_one_refine(env):
    p = _profile()
    url = "https://www.redbus.in/"
    first = bpl.answer(url, p["id"])
    assert first["mode"] == "site" and first["pills"] == []
    bpl.wait_idle()
    assert len(env) == 1 and "not used the site before" in env[0]
    again = bpl.answer(url, p["id"])
    assert [x["label"] for x in again["pills"]] == ["Summarise this thread", "Reply to this", "Dive deeper"]
    assert all(x["source"] == "model" for x in again["pills"])
    # Cached: no second call within the week.
    bpl.wait_idle()
    assert len(env) == 1


def test_a_kind_seen_live_is_cached_for_the_next_visit_before_load(monkeypatch, env):
    p = _profile()
    url = "https://www.reddit.com/r/python/comments/1/a_thread"
    monkeypatch.setattr(browser_actions, "for_tab_on_screen", lambda parts=False: {
        "kind": "article", "site": "reddit.com", "title": "A thread",
        "person": [{"label": "Refine this search", "icon": "search", "prompt": "p", "source": "person"}],
        "expert": [], "actions": []})
    live = bpl.answer(url, p["id"], live=True)
    assert [x["label"] for x in live["pills"]][:2] == ["Refine this search", "Summarise this page"]
    bpl.wait_idle()
    # Another thread of the same shape, before its page loads (no live part).
    before = bpl.answer("https://www.reddit.com/r/rust/comments/2/other", p["id"])
    assert before["kind"] == "article"
    assert [x["label"] for x in before["pills"]] == ["Summarise this thread", "Reply to this", "Dive deeper"]


def test_a_signin_page_has_no_site_pills(monkeypatch):
    p = _profile()
    monkeypatch.setattr(browser_actions, "for_tab_on_screen", lambda parts=False: {
        "kind": "signin", "site": "example.com", "title": "Sign in", "person": [], "expert": [], "actions": []})
    assert bpl.answer("https://example.com/login", p["id"], live=True)["pills"] == []


def test_the_live_part_of_another_site_is_ignored(monkeypatch):
    p = _profile()
    monkeypatch.setattr(browser_actions, "for_tab_on_screen", lambda parts=False: {
        "kind": "product", "site": "other.com", "title": "x", "person": [], "expert": [], "actions": []})
    assert bpl.answer("https://example.com/a", p["id"], live=True)["kind"] == ""


def test_refines_are_capped_per_hour(env, monkeypatch):
    p = _profile()
    monkeypatch.setattr(bpl, "REFINE_PER_HOUR", 2)
    for i in range(4):
        bpl.answer(f"https://site{i}.example/", p["id"])
        bpl.wait_idle()
    assert len(env) == 2


def test_a_pushed_live_pill_leads_the_row():
    p = _profile()
    bpl.push("example.com", [{"label": "Answer Sam's question", "prompt": "Draft an answer."}], ttl_s=30)
    out = bpl.answer("https://example.com/", p["id"])
    assert out["pills"][0]["label"] == "Answer Sam's question" and out["pills"][0]["source"] == "live"


def test_clearing_history_forgets_the_pills(client):
    p = _profile()
    bpl.store_labels(p["path"], "redbus.in", "", ["Book a bus"])
    assert os.path.isfile(bpl.cache_path(p["path"]))
    r = client.post("/api/browser/history/clear", json={"profile": p["id"]}, headers=H)
    assert r.status_code == 200
    assert not os.path.isfile(bpl.cache_path(p["path"]))


# ---- the switch and the speed ----------------------------------------------------------


def test_off_with_the_browser_switch_off(client):
    assert client.get("/api/browser/pills").status_code == 409
    _profile()
    prefs.write_pref("browser_enabled", False)
    assert client.get("/api/browser/pills").status_code == 409
    body = bpl.answer("https://a.example/", None, False, False)
    assert body["pills"] == [] and body.get("off") is True


def test_calls_and_suggestions_turns_pills_on_and_off(client):
    # A PUT carrying only its key reaches the disk and carries pills (D1815).
    prefs.write_pref("browser_enabled", True)
    for value in (False, True, False):
        assert client.put("/api/prefs", json={"browser_assist_enabled": value}, headers=H).status_code == 200
        assert prefs.read_prefs().get("browser_assist_enabled") is value
        assert prefs.browser_pills_enabled() is value


def test_the_local_answer_is_fast_with_many_sites():
    p = _profile()
    for i in range(300):
        _visit(p, f"https://site{i}.example/page", f"Site {i}", times=3)
    bpl.answer("", None, now=NOW)  # builds the index once
    # The fastest of several batches: a batch that lost the CPU to another
    # worker only slows itself, while a slow answer slows every batch.
    best = float("inf")
    for _ in range(5):
        t0 = time.perf_counter()
        for _ in range(10):
            bpl.answer("", None, now=NOW)
            bpl.answer("https://site7.example/page", p["id"], now=NOW)
        best = min(best, (time.perf_counter() - t0) / 20)
    assert best < 0.05, best


def test_labels_are_short_and_readable():
    assert bpl.site_name("reports.internal-analytics-dashboard.example.co.uk") == "Example"
    assert bpl.site_name("redbus.in") == "Redbus"
    assert bpl.short("Plan a weekend trip to the mountains with friends") == "Plan a weekend trip to the…"
    assert len(bpl.short("x" * 60)) == bpl.SHOW_LABEL
    # A page kind gives a model pill its glyph; no kind, no glyph.
    assert bpl.model_pill("a.com", "Key points", "article")["icon"] == "summary"
    assert bpl.model_pill("a.com", "Key points")["icon"] == ""
