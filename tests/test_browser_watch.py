"""Watch me (D1747): the URL scrubbing, the step lines, the note and its caps."""
from fused_render import browser_policy as bp
from fused_render import browser_watch as bw


def test_scrub_keeps_site_path_and_query_names_only():
    assert bw.scrub_url("https://www.myntra.com/men-boots?q=red+leather&sort=price&q=x") == "myntra.com/men-boots?q=&sort="
    assert bw.scrub_url("http://127.0.0.1:18862/a.html") == "127.0.0.1:18862/a.html"
    assert bw.scrub_url("https://example.com") == "example.com/"
    assert bw.scrub_url("about:blank") == "" and bw.scrub_url(None) == ""


def test_note_numbers_steps_grouped_by_page_with_no_typed_text():
    steps = [
        {"how": "nav", "t": 0, "page": {"url": "shop.test/", "title": "Shop"}},
        {"how": "click", "role": "link", "text": "Boots", "t": 3, "page": {"url": "shop.test/", "title": "Shop"}},
        {"how": "nav", "t": 4, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
        {"how": "type", "role": "field", "text": "Search", "t": 9, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
        {"how": "type", "role": "field", "text": "", "private": True, "t": 12, "page": {"url": "shop.test/boots?size=", "title": "Boots"}},
        {"how": "signin", "host": "accounts.google.com", "t": 20, "page": {"url": "accounts.google.com/", "title": ""}},
    ]
    title, body = bw.format_note(steps, "finding red boots")
    assert title == "Watched: shop.test, accounts.google.com — finding red boots"
    assert 'On shop.test/ — "Shop":' in body and 'On shop.test/boots?size= — "Boots":' in body
    assert '2. (+3s) clicked link "Boots"' in body
    assert '4. (+9s) typed in field "Search"' in body and "5. (+12s) typed in a private field" in body
    assert "6. (+20s) signed in on accounts.google.com" in body
    assert bw.format_note(steps[:1])[0].endswith("— no description")


def test_caps_and_save_without_steps():
    assert bw.MAX_STEPS == 300 and bw.MAX_SECONDS == 1800
    assert bw.save([], "x") == {"error": "Nothing was recorded."}


def test_the_watch_message_is_parsed_strictly():
    assert bp.parse_message('{"op":"watch","id":"w1","on":true}') == {"op": "watch", "id": "w1", "on": True, "note": ""}
    m = bp.parse_message('{"op":"watch","id":"w1","on":false,"note":"finding boots"}')
    assert m["note"] == "finding boots" and m["on"] is False
    assert bp.parse_message('{"op":"watch","id":"w1","on":"yes"}') is None
    assert bp.parse_message('{"op":"watch","id":"bad id","on":true}') is None
