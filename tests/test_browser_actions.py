"""Quick actions inferred on a web tab (D1748): the page classifier, the
person-action and expert sources, and the ranking and cap."""
from fused_render import browser_actions as ba

BASE = {"og": "", "ld": [], "article": False, "video": False, "fields": 0, "password": False, "search": False,
        "query": False, "prices": 0, "results": 0, "cart": False, "travel": False, "words": 120}


def sig(**kw):
    return {**BASE, **kw}


def test_classify_page_kinds():
    assert ba.classify(sig(password=True, fields=2)) == "signin"
    assert ba.classify(sig(og="article", words=900, article=True)) == "article"
    assert ba.classify(sig(ld=["NewsArticle"])) == "article"
    assert ba.classify(sig(ld=["Product"], prices=3, cart=True)) == "product"
    assert ba.classify(sig(cart=True, prices=4)) == "product"
    assert ba.classify(sig(travel=True, prices=40, query=True)) == "travel"
    assert ba.classify(sig(results=10, query=True)) == "results"
    assert ba.classify(sig(fields=5)) == "form"
    assert ba.classify(sig(og="video.other")) == "video"
    assert ba.classify(sig(search=True, words=40)) == ""          # a start page: nothing fits
    assert ba.classify(None) == ""


def test_person_actions():
    assert [a[0] for a in ba.from_person([{"how": "key:Enter", "role": "field", "text": "Search"}])] == ["Refine this search"]
    assert [a[0] for a in ba.from_person([{"how": "click", "role": "button", "text": "Add to cart"}])] == ["Check total and delivery"]
    navs = [{"how": "click", "role": "link", "text": "x"}, {"how": "nav"}] * 3
    assert "Compare what I opened" in [a[0] for a in ba.from_person(navs)]
    assert ba.from_person([]) == []


def test_expert_action_takes_the_most_confirmed_line():
    notes = ("Notes…\n- [1 · 2026-12-20] shop.test: the size filter is on the left.\n"
             "- [4 · 2026-12-21] shop.test: sort by price with the Sort menu, then filter by size.")
    (label, _icon, prompt), = ba.from_expert(notes, "shop.test")
    assert label == "Use what worked before" and "sort by price" in prompt
    assert ba.from_expert("", "shop.test") == []


def test_rank_puts_the_person_first_caps_and_skips_signin():
    person = ba.from_person([{"how": "key:Enter", "role": "field", "text": "Search"},
                             {"how": "click", "role": "button", "text": "Add to bag"}])
    expert = [("Use what worked before", "expert", "p")]
    rows = ba.rank("product", person, expert)
    assert [r["label"] for r in rows] == ["Refine this search", "Check total and delivery", "Compare prices", "Find reviews"]
    assert len(rows) == ba.MAX_ACTIONS
    assert ba.rank("signin", person, expert) == []
    assert ba.rank("", [], []) == []
    assert ba.rank("article", [], [])[0]["label"] == "Summarise this page"
