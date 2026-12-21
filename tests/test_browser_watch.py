"""Learn from my browsing (D1747): the visit's site and URL scrubbing, the
note, the noise filter and the caps, and the preference (default on)."""
from fused_render import browser_watch as bw


def test_site_and_scrub_keep_path_and_query_names_only():
    assert bw.site_of("https://www.myntra.com/men-boots?q=red") == "myntra.com"
    assert bw.site_of("http://127.0.0.1:18862/a.html") == "127.0.0.1:18862"
    assert bw.scrub_url("https://www.myntra.com/men-boots?q=red+leather&sort=price&q=x") == "myntra.com/men-boots?q=&sort="
    assert bw.scrub_url("about:blank") == "" and bw.site_of(None) == ""


STEPS = [
    {"how": "nav", "t": 0, "page": {"url": "shop.test/", "title": "Shop"}},
    {"how": "click", "role": "link", "text": "Boots", "t": 3, "page": {"url": "shop.test/", "title": "Shop"}},
    {"how": "nav", "t": 4, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
    {"how": "type", "role": "field", "text": "Search", "t": 9, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
    {"how": "type", "role": "field", "text": "", "private": True, "t": 12, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
    {"how": "signin", "host": "accounts.google.com", "t": 20, "page": {"url": "accounts.google.com/", "title": ""}},
]


def test_note_numbers_steps_grouped_by_page_with_no_typed_text():
    title, body = bw.format_note("shop.test", STEPS, "Shop — boots and more for everyone who walks a long way every day")
    assert title.startswith("Watched: shop.test — Shop — boots") and title.endswith("…")
    assert 'On shop.test/ — "Shop":' in body and 'On shop.test/boots?size= — "Boots":' in body
    assert '2. (+3s) clicked link "Boots"' in body and '4. (+9s) typed in field "Search"' in body
    assert "5. (+12s) typed in a private field" in body and "6. (+20s) signed in on accounts.google.com" in body
    assert "passive observation" in body


def test_noise_counts_only_the_persons_clicks_and_fields():
    assert bw.meaningful(STEPS) == 3
    assert bw.meaningful(STEPS[:3]) == 1
    assert bw.save_visit("shop.test", STEPS[:3]) == {"skipped": "noise"}


def test_caps_per_site_per_day_and_waiting():
    today = "20261221"
    same = [("%s-0%d-watch.md" % (today, i), "Watched: shop.test — Shop") for i in range(bw.PER_SITE_DAY)]
    assert bw.admit(same, "shop.test", today) == (False, [])
    assert bw.admit(same, "other.test", today)[0] is True
    assert bw.admit(same, "shop.test", "20261222")[0] is True
    many = [("2026120%d-x-%02d.md" % (i % 9, i), "Watched: s%d — t" % i) for i in range(bw.MAX_WAITING)]
    ok, drop = bw.admit(many, "new.test", today)
    assert ok and drop == [many[0][0]]
    assert bw.VISIT_MAX_STEPS == 60 and bw.VISIT_IDLE_S == 300 and bw.MIN_MEANINGFUL == 3


def test_learning_is_on_by_default_and_off_only_when_stored_false(monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "read_prefs", lambda: {})
    assert prefs.browser_learn_enabled() is True
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_learn_enabled": False})
    assert prefs.browser_learn_enabled() is False
