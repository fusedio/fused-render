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


def test_learning_follows_calls_and_suggestions(monkeypatch):
    # "Assisted calls and suggested actions" carries learning (D1815); the old key means nothing.
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "read_prefs", lambda: {})
    assert prefs.browser_learn_enabled() is False
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": True, "browser_learn_enabled": True})
    assert prefs.browser_learn_enabled() is False
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": True, "browser_assist_enabled": True})
    assert prefs.browser_learn_enabled() is True


def test_a_title_never_keeps_what_was_searched_for():
    url = "https://www.google.com/search?q=cheap+flights+tokyo&hl=en"
    assert bw.page_title(url, "cheap flights tokyo - Google Search") == "… - Google Search"
    assert bw.page_title("https://shop.test/s?k=USB%20Cable", 'Results for "usb  cable"') == 'Results for "…"'
    assert bw.page_title("https://app.test/#q=red+boots", "red boots | App") == "… | App"
    assert bw.page_title("https://shop.test/boots?size=9", "Boots") == "Boots"
    assert bw.page_title("https://shop.test/", "x" * 200) == "x" * bw.TITLE_MAX
    # Matches are found in the original title: a short value inside a word
    # never breaks a longer value's match, and overlapping cuts are one.
    assert bw.page_title("https://s.test/?hl=en&q=treatment+for+cancer",
                         "treatment for cancer - Search") == "… - Search"
    assert bw.page_title("https://s.test/?a=red+boots&b=boots+sale", "red boots sale | S") == "… | S"
    # A one- or two-character value counts as a whole word only.
    assert bw.page_title("https://s.test/?q=x", "x - Search") == "… - Search"
    assert bw.page_title("https://s.test/?q=x", "Xbox deals") == "Xbox deals"


def test_title_matching_takes_no_time_on_a_hostile_page():
    import time

    value = "a " + "+ " * 8 + "b"
    url = "https://s.test/?q=" + value.replace(" ", "%20").replace("+", "%2B")
    start = time.monotonic()
    bw.page_title(url, "a" + "+" * 5000 + "c")
    assert time.monotonic() - start < 0.5


def test_tab_and_escape_are_not_field_entries():
    keys = [{"how": "key:Escape"}, {"how": "key:Tab"}, {"how": "key:Escape"}]
    assert bw.meaningful(keys) == 0
    assert bw.meaningful(keys + [{"how": "key:Enter", "role": "field"}]) == 1


def test_the_daily_cap_counts_notes_already_learned_from():
    today = "20261221"
    ledger = {"day": today, "sites": {"shop.test": bw.PER_SITE_DAY}}
    assert bw.filed_count(ledger, "shop.test", today) == bw.PER_SITE_DAY
    assert bw.filed_count(ledger, "shop.test", "20261222") == 0 and bw.filed_count(None, "shop.test", today) == 0
    assert bw.admit([], "shop.test", today, bw.PER_SITE_DAY) == (False, [])
    assert bw.admit([], "shop.test", today, bw.PER_SITE_DAY - 1)[0] is True


def test_save_visit_counts_the_day_and_drops_old_notes_only_after_writing(tmp_path, monkeypatch):
    import time
    import types

    from fused_render.experts import notes, store

    spec = types.SimpleNamespace(home=str(tmp_path))
    monkeypatch.setattr(store, "find", lambda name: spec)
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for i in range(bw.MAX_WAITING):
        (inbox / ("20261101-000000-watch-%02d.md" % i)).write_text("# Watched: s%d — t\n\nx\n" % i)
    written = []
    real_add = notes.add

    def add(*args):
        if not written:  # the oldest is still there while the new one is written
            assert (inbox / "20261101-000000-watch-00.md").exists()
        written.append(real_add(*args))
        return written[-1]

    monkeypatch.setattr(notes, "add", add)
    assert bw.save_visit("shop.test", STEPS)["saved"] == len(STEPS)
    assert written and not (inbox / "20261101-000000-watch-00.md").exists()
    assert bw.filed_count(bw._read_ledger(bw._ledger_path(spec)), "shop.test", time.strftime("%Y%m%d")) == 1
    for name in list(inbox.iterdir()):
        name.unlink()  # learned from: the inbox is empty, the day's count stays
    for _ in range(bw.PER_SITE_DAY - 1):
        assert "saved" in bw.save_visit("shop.test", STEPS)
    assert bw.save_visit("shop.test", STEPS) == {"skipped": "enough from this site today"}


def test_the_days_count_is_seeded_from_waiting_notes_and_written_first(tmp_path, monkeypatch):
    import time
    import types

    from fused_render.experts import notes, store

    spec = types.SimpleNamespace(home=str(tmp_path))
    monkeypatch.setattr(store, "find", lambda name: spec)
    today = time.strftime("%Y%m%d")
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for i in range(bw.PER_SITE_DAY - 1):  # five from before there was a ledger
        (inbox / ("%s-00000%d-watch-x.md" % (today, i))).write_text("# Watched: shop.test — t\n\nx\n")
    assert "saved" in bw.save_visit("shop.test", STEPS)
    assert bw.filed_count(bw._read_ledger(bw._ledger_path(spec)), "shop.test", today) == bw.PER_SITE_DAY
    # The count cannot be written: nothing is filed.
    monkeypatch.setattr(bw, "_write_ledger", lambda path, ledger: (_ for _ in ()).throw(OSError("disk full")))
    added = []
    monkeypatch.setattr(notes, "add", lambda *a: added.append(a))
    assert bw.save_visit("other.test", STEPS) == {"skipped": "the day's count could not be written"} and added == []
