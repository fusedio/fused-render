"""Domain files and the chats on web tabs (shell/browser_sites.py, D1742).

Pure file work in tmp dirs: the site key rule, cleaning and caps of what web
pages hand us, the domain file's read/write, and the chat's origin rule and
trail. No network, no clocks — every `now` is passed in.
"""
import json
import os

import pytest

from fused_render import tasks_store
from fused_render.shell import browser_sites as sites


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    return d


@pytest.fixture()
def profile(tmp_path):
    folder = tmp_path / "Fused" / "browser" / "Personal"
    folder.mkdir(parents=True)
    return {"id": "bp_0123456789ab", "path": str(folder)}


# ---- the site key ---------------------------------------------------------------


@pytest.mark.parametrize("url, key", [
    ("https://www.fused.io/docs", "fused.io"),
    ("https://fused.io", "fused.io"),
    ("http://fused.io/", "fused.io"),                       # http and https: one file
    ("https://docs.fused.io/x", "docs.fused.io"),           # full host
    ("https://WWW.Example.COM/", "example.com"),            # lowercased
    ("https://www.www.example.com/", "www.example.com"),    # ONE www. off
    ("http://localhost:3000/", "localhost_3000"),
    ("http://localhost:3193/a", "localhost_3193"),
    ("https://example.com:443/", "example.com"),            # the scheme's own port
    ("http://example.com:80/", "example.com"),
    ("https://example.com:80/", "example.com_80"),
    ("http://192.168.1.10:8080/", "192.168.1.10_8080"),
    ("https://[::1]/", "ipv6-0000-0000-0000-0000-0000-0000-0000-0001"),
    ("http://[2001:db8::1]:8080/", "ipv6-2001-0db8-0000-0000-0000-0000-0000-0001_8080"),
    ("https://münchen.de/", "xn--mnchen-3ya.de"),           # punycode, no look-alikes
    ("https://user:secret@example.com/", "example.com"),
    ("https://example.com./", "example.com"),               # trailing dot
])
def test_site_key(url, key):
    assert sites.site_key(url) == key


@pytest.mark.parametrize("url", [
    "about:blank", "file:///etc/passwd", "data:text/html,hi", "chrome://settings",
    "", "   ", "not a url", "https://", "https://example.com:99999/", None, 42,
])
def test_no_site_for_anything_but_a_web_page(url):
    assert sites.site_key(url) is None


def test_a_host_that_is_not_a_plain_file_name_is_hashed():
    long_host = "a" * 250 + ".com"
    key = sites.site_key(f"https://{long_host}/")
    assert key.startswith("site-") and len(key) == len("site-") + 10
    assert sites.site_key("https://ex%20ample.com/").startswith("site-")
    assert sites.site_key("https://ex ample.com/").startswith("site-")
    # the same host always gives the same key
    assert sites.site_key(f"http://{long_host}/x") == key


@pytest.mark.parametrize("url, search", [
    ("https://www.google.com/", True),
    ("https://www.google.com/search?q=cats", True),
    ("https://google.co.uk/search?q=x", True),
    ("https://www.google.de/webhp", True),
    ("https://www.google.com/url?q=https://x.com", True),
    ("https://www.bing.com/search?q=x", True),
    ("https://duckduckgo.com/?q=x", True),
    ("https://search.yahoo.com/search?p=x", True),
    ("https://mail.google.com/mail/u/0", False),
    ("https://www.google.com/maps", False),
    ("https://www.bing.com/", False),
    ("https://en.wikipedia.org/wiki/Cat", False),
    ("about:blank", False),
])
def test_search_pages(url, search):
    assert sites.is_search(url) is search


# ---- cleaning ---------------------------------------------------------------


def test_clean_text_drops_controls_and_bidi_and_caps():
    raw = "Cat\u202e - \x00Wiki\u2066pedia\n\tpage" + "x" * 400
    out = sites.clean_text(raw, sites.MAX_TITLE)
    assert "\u202e" not in out and "\x00" not in out and "\u2066" not in out
    assert out.startswith("Cat - Wikipedia page")
    assert len(out) == sites.MAX_TITLE
    assert sites.clean_text(None, 10) == ""
    assert sites.clean_text("<b>hi</b>", 50) == "<b>hi</b>", "data, kept as text, never rendered"


def test_clean_url_drops_credentials_and_caps():
    assert sites.clean_url("https://bob:pw@example.com/a") == "https://example.com/a"
    assert sites.clean_url("about:blank") == ""
    assert sites.clean_url("javascript:alert(1)") == ""
    long = "https://example.com/" + "a" * 5000
    assert len(sites.clean_url(long)) == sites.MAX_URL


# ---- one domain file ------------------------------------------------------------


def test_first_visit_makes_the_file_with_the_visit(profile):
    out = sites.record_visit(profile, "https://en.wikipedia.org/wiki/Cat", "Cat - Wikipedia",
                             typed=True, now=1000)
    path = os.path.join(profile["path"], "en.wikipedia.org.fusedsite")
    assert out == {"site": {"key": "en.wikipedia.org", "path": path}}
    data = json.loads(open(path).read())
    assert data["v"] == 1 and data["site"] == "en.wikipedia.org"
    assert data["title"] == "Cat - Wikipedia"
    assert data["first"] == 1000 and data["last"] == 1000
    assert data["last_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert data["visits"] == [{"url": "https://en.wikipedia.org/wiki/Cat",
                               "title": "Cat - Wikipedia", "count": 1, "typed": 1,
                               "last": 1000}]


def test_visit_counts_and_a_retitle_does_not_count(profile):
    url = "https://example.com/a"
    later = 1 + sites.THROTTLE_S
    sites.record_visit(profile, url, "A", now=1)
    sites.record_visit(profile, url, "A", now=later)
    sites.record_visit(profile, url, "A (new title)", bump=False, now=later + 1)
    data = sites.read_file(os.path.join(profile["path"], "example.com.fusedsite"))
    assert data["visits"][0]["count"] == 2
    assert data["visits"][0]["title"] == "A (new title)"
    assert data["first"] == 1 and data["last"] == later + 1


def test_a_visit_counts_once_per_30_minutes_unless_typed(profile):
    # D1740's rule, kept for the domain files (D1743): a reload or a hop back
    # inside the window only moves `last`; a typed visit always counts.
    url = "https://example.com/a"
    sites.record_visit(profile, url, "A", now=100)
    sites.record_visit(profile, url, "A", now=200)
    sites.record_visit(profile, url, "A", typed=True, now=300)
    [v] = sites.read_file(os.path.join(profile["path"], "example.com.fusedsite"))["visits"]
    assert (v["count"], v["typed"], v["last"]) == (2, 1, 300)


def test_no_file_for_a_page_with_no_site(profile):
    for url in ("about:blank", "file:///x", "data:,x"):
        assert sites.record_visit(profile, url, "t", now=1) is None
    assert os.listdir(profile["path"]) == []


def test_a_gone_profile_folder_is_never_made_again(profile, tmp_path):
    os.rmdir(profile["path"])
    assert sites.record_visit(profile, "https://example.com/", now=1) is None
    assert not os.path.exists(profile["path"])


def test_broken_json_reads_empty_and_the_next_visit_rewrites_it(profile):
    path = os.path.join(profile["path"], "example.com.fusedsite")
    with open(path, "w") as fh:
        fh.write("{not json")
    assert sites.read_file(path)["visits"] == []
    assert sites.list_sites(profile["path"]) == [{"key": "example.com", "path": path}]
    sites.record_visit(profile, "https://example.com/", "E", now=5)
    assert json.loads(open(path).read())["visits"][0]["count"] == 1


def test_a_renamed_file_still_belongs_to_its_site(profile):
    sites.record_visit(profile, "https://example.com/", "E", now=1)
    os.rename(os.path.join(profile["path"], "example.com.fusedsite"),
              os.path.join(profile["path"], "my notes.fusedsite"))
    out = sites.record_visit(profile, "https://example.com/b", "B", now=2)
    assert out["site"]["path"] == os.path.join(profile["path"], "my notes.fusedsite")
    assert sorted(os.listdir(profile["path"])) == ["my notes.fusedsite"]


def test_a_sync_copy_is_ignored_in_the_listing(profile):
    sites.record_visit(profile, "https://example.com/", "E", now=1)
    canonical = os.path.join(profile["path"], "example.com.fusedsite")
    with open(os.path.join(profile["path"], "example.com 2.fusedsite"), "w") as fh:
        fh.write(open(canonical).read())
    sites.record_visit(profile, "https://other.org/", "O", now=1)
    assert sites.list_sites(profile["path"]) == [
        {"key": "example.com", "path": canonical},
        {"key": "other.org", "path": os.path.join(profile["path"], "other.org.fusedsite")}]
    assert sites.site_count(profile["path"]) == 2


def test_an_empty_site_file_is_not_a_site_yet(profile):
    sites.ensure_file(profile["path"], "google.com")
    assert sites.site_count(profile["path"]) == 0
    sites.attach("sess-1", profile, "https://a.com/", now=1)
    assert sites.site_count(profile["path"]) == 1, "a chat makes it one"
    sites.record_visit(profile, "https://google.com/", "G", now=2)
    assert sites.site_count(profile["path"]) == 2


def test_strings_from_the_file_are_cleaned_on_read(profile):
    path = os.path.join(profile["path"], "x.com.fusedsite")
    with open(path, "w") as fh:
        json.dump({"site": "x.com", "title": "Evil\u202eeman", "last_url": "javascript:1",
                   "visits": [{"url": "https://a:b@x.com/", "title": "\x07t", "count": "3"},
                              "junk", {"url": "ftp://x.com/"}],
                   "chats": {"s1": {"trail": "nope"}, "": {}, "s2": "junk"}}, fh)
    data = sites.read_file(path)
    assert data["title"] == "Evileman"
    assert data["last_url"] == ""
    assert data["visits"] == [{"url": "https://x.com/", "title": "t", "count": 3, "typed": 0,
                               "last": 0}]
    assert list(data["chats"]) == ["s1"] and data["chats"]["s1"]["trail"] == []


def test_visits_cap_keeps_the_last_30_days_first_then_by_count():
    now = 100 * 24 * 3600
    old = now - 40 * 24 * 3600
    visits = [{"url": f"https://x.com/old{i}", "count": 50, "last": old} for i in range(150)]
    visits += [{"url": f"https://x.com/new{i}", "count": 1, "last": now - i} for i in range(100)]
    data = sites.normalize({"site": "x.com", "visits": visits}, "x.com", now=now)
    assert len(data["visits"]) == sites.MAX_VISITS
    urls = {v["url"] for v in data["visits"]}
    assert all(f"https://x.com/new{i}" in urls for i in range(100))
    assert sum(u.startswith("https://x.com/old") for u in urls) == 100
    lasts = [v["last"] for v in data["visits"]]
    assert lasts == sorted(lasts, reverse=True)


def test_chats_cap_keeps_the_newest_50():
    chats = {f"s{i}": {"started": i, "trail": []} for i in range(80)}
    data = sites.normalize({"chats": chats}, "x.com")
    assert len(data["chats"]) == sites.MAX_CHATS
    assert "s79" in data["chats"] and "s0" not in data["chats"]


# ---- chats: origin rule and trail ------------------------------------------------


def _file(profile, key):
    return sites.read_file(os.path.join(profile["path"], key + sites.EXT))


def test_a_chat_started_on_a_site_has_that_origin_at_once(profile):
    out = sites.attach("sess-1", profile, "https://en.wikipedia.org/wiki/Cat", now=10)
    origin = os.path.join(profile["path"], "en.wikipedia.org.fusedsite")
    assert out == {"origin": {"path": origin, "provisional": False}}
    rec = sites.web_record("sess-1")
    assert rec["profile"] == profile["id"] and rec["origin"] == origin
    assert rec["last_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert rec["sites"] == ["en.wikipedia.org"]
    chat = _file(profile, "en.wikipedia.org")["chats"]["sess-1"]
    assert chat["origin_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert [s["url"] for s in chat["trail"]] == ["https://en.wikipedia.org/wiki/Cat"]


def test_roaming_keeps_the_origin_and_moves_the_last_page(profile):
    sites.attach("sess-1", profile, "https://en.wikipedia.org/wiki/Cat", now=10)
    sites.record_visit(profile, "https://en.wikipedia.org/wiki/Dog", "Dog", chat="sess-1", now=11)
    out = sites.record_visit(profile, "https://www.yahoo.com/", "Yahoo", chat="sess-1", now=12)
    origin = os.path.join(profile["path"], "en.wikipedia.org.fusedsite")
    assert out["origin"] == {"path": origin, "provisional": False, "changed": False}
    rec = sites.web_record("sess-1")
    assert rec["origin"] == origin
    assert rec["last_url"] == "https://www.yahoo.com/" and rec["title"] == "Yahoo"
    assert rec["sites"] == ["en.wikipedia.org", "yahoo.com"]
    trail = _file(profile, "en.wikipedia.org")["chats"]["sess-1"]["trail"]
    assert [s["url"] for s in trail] == ["https://en.wikipedia.org/wiki/Cat",
                                         "https://en.wikipedia.org/wiki/Dog",
                                         "https://www.yahoo.com/"]
    assert "sess-1" not in _file(profile, "yahoo.com")["chats"]


def test_blank_start_then_search_then_first_site(profile):
    out = sites.attach("sess-2", profile, "about:blank", now=1)
    google = os.path.join(profile["path"], "google.com.fusedsite")
    assert out == {"origin": {"path": google, "provisional": True}}
    assert os.path.isfile(google)
    out = sites.record_visit(profile, "https://www.google.com/search?q=cats", "cats", chat="sess-2", now=2)
    assert out["origin"] == {"path": google, "provisional": True, "changed": False}, \
        "never leaves for a search page"
    out = sites.record_visit(profile, "https://www.bing.com/search?q=x", "x", chat="sess-2", now=3)
    assert out["origin"]["provisional"] is True
    out = sites.record_visit(profile, "https://en.wikipedia.org/wiki/Cat", "Cat", chat="sess-2", now=4)
    wiki = os.path.join(profile["path"], "en.wikipedia.org.fusedsite")
    # `changed`: the origin moved here just now (the page notes it in Recents).
    assert out["origin"] == {"path": wiki, "provisional": False, "changed": True}
    # The trail so far moved with it, and the search file no longer holds the chat.
    trail = _file(profile, "en.wikipedia.org")["chats"]["sess-2"]["trail"]
    assert [s["url"] for s in trail] == ["https://www.google.com/search?q=cats",
                                         "https://www.bing.com/search?q=x",
                                         "https://en.wikipedia.org/wiki/Cat"]
    assert "sess-2" not in _file(profile, "google.com")["chats"]
    # …once: the next site does not move it again.
    out = sites.record_visit(profile, "https://github.com/", "GitHub", chat="sess-2", now=5)
    assert out["origin"] == {"path": wiki, "provisional": False, "changed": False}
    assert sites.web_record("sess-2")["provisional"] is False


def test_a_chat_that_never_leaves_search_stays_on_google(profile):
    sites.attach("sess-3", profile, "https://www.google.com/", now=1)
    for i in range(3):
        sites.record_visit(profile, f"https://www.google.com/search?q={i}", "", chat="sess-3", now=2 + i)
    rec = sites.web_record("sess-3")
    assert rec["provisional"] is True
    assert rec["origin"] == os.path.join(profile["path"], "google.com.fusedsite")


def test_typed_site_after_a_blank_start_is_the_origin(profile):
    sites.attach("sess-4", profile, "", now=1)
    out = sites.record_visit(profile, "https://fused.io/", "Fused", typed=True, chat="sess-4", now=2)
    assert out["origin"] == {"path": os.path.join(profile["path"], "fused.io.fusedsite"),
                             "provisional": False, "changed": True}


def test_attach_again_keeps_the_first_origin(profile):
    sites.attach("sess-5", profile, "https://a.com/", now=1)
    out = sites.attach("sess-5", profile, "https://b.com/", now=2)
    assert out["origin"]["path"].endswith("a.com.fusedsite")


def test_trail_collapses_repeats_and_drops_the_oldest(profile):
    sites.attach("sess-6", profile, "https://a.com/0", now=0)
    sites.record_visit(profile, "https://a.com/0", "zero again", chat="sess-6", now=1)
    trail = _file(profile, "a.com")["chats"]["sess-6"]["trail"]
    assert len(trail) == 1 and trail[0]["title"] == "zero again"
    for i in range(1, sites.MAX_TRAIL + 20):
        sites.record_visit(profile, f"https://a.com/{i}", "", chat="sess-6", now=i + 1)
    trail = _file(profile, "a.com")["chats"]["sess-6"]["trail"]
    assert len(trail) == sites.MAX_TRAIL
    assert trail[-1]["url"] == f"https://a.com/{sites.MAX_TRAIL + 19}"
    assert trail[0]["url"] == "https://a.com/20"


def test_chat_sites_keep_the_newest_12(profile):
    sites.attach("sess-7", profile, "https://s0.com/", now=0)
    for i in range(1, 20):
        sites.record_visit(profile, f"https://s{i}.com/", "", chat="sess-7", now=i)
    assert sites.web_record("sess-7")["sites"] == [f"s{i}.com" for i in range(8, 20)]


def test_a_visit_from_another_profile_or_unattached_chat_touches_no_chat(profile, tmp_path):
    sites.attach("sess-8", profile, "https://a.com/", now=0)
    other_folder = tmp_path / "Fused" / "browser" / "Work"
    other_folder.mkdir()
    other = {"id": "bp_ffffffffffff", "path": str(other_folder)}
    out = sites.record_visit(other, "https://b.com/", "", chat="sess-8", now=1)
    assert "origin" not in out
    out = sites.record_visit(profile, "https://b.com/", "", chat="sess-unknown", now=1)
    assert "origin" not in out
    assert sites.web_record("sess-8")["last_url"] == "https://a.com/"


def test_a_deleted_origin_file_is_made_again_on_the_next_page(profile):
    sites.attach("sess-9", profile, "https://a.com/", now=0)
    os.remove(os.path.join(profile["path"], "a.com.fusedsite"))
    sites.record_visit(profile, "https://b.com/", "", chat="sess-9", now=1)
    trail = _file(profile, "a.com")["chats"]["sess-9"]["trail"]
    assert [s["url"] for s in trail] == ["https://b.com/"]


def test_rewrite_paths_moves_origins_under_a_renamed_folder(profile, tmp_path):
    sites.attach("sess-a", profile, "https://a.com/", now=0)
    other = str(tmp_path / "elsewhere" / "x.com.fusedsite")
    tasks_store._update(sites.WEB_FILE, lambda s: (s.update({"sess-b": {"origin": other}}), True))
    new = str(tmp_path / "Fused" / "browser" / "Home")
    sites.rewrite_paths(profile["path"], new)
    assert sites.web_record("sess-a")["origin"] == os.path.join(new, "a.com.fusedsite")
    assert sites.web_record("sess-b")["origin"] == other
    # boundary: a sibling sharing the prefix is not moved
    sites.rewrite_paths(str(tmp_path / "else"), str(tmp_path / "zzz"))
    assert sites.web_record("sess-b")["origin"] == other


def test_reassign_profile(profile):
    sites.attach("sess-c", profile, "https://a.com/", now=0)
    sites.reassign_profile(profile["id"], "bp_aaaaaaaaaaaa")
    assert sites.web_record("sess-c")["profile"] == "bp_aaaaaaaaaaaa"
