"""Site folders and the chats on web tabs (shell/browser_sites.py, D1742, D1816).

Pure file work in tmp dirs: the site key rule, cleaning and caps of what web
pages hand us, the site record's read/write, a chat's home and its trail, and
the migration from site files. No network, no clocks — every `now` is passed in.
"""
import json
import os
import shutil
from pathlib import Path

import pytest

from fused_render import claude_session_move, tasks_store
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


# ---- one site folder ------------------------------------------------------------


def _dir(profile, key):
    return os.path.join(profile["path"], key)


def _raw(path, data):
    """A site folder's record written by hand."""
    os.makedirs(os.path.join(path, ".fused"), exist_ok=True)
    with open(sites.record_path(path), "w") as fh:
        fh.write(data if isinstance(data, str) else json.dumps(data))
    return path


def _file(profile, key):
    return sites.read_file(_dir(profile, key))


def test_first_visit_makes_the_folder_with_the_visit(profile):
    out = sites.record_visit(profile, "https://en.wikipedia.org/wiki/Cat", "Cat - Wikipedia",
                             typed=True, now=1000)
    path = _dir(profile, "en.wikipedia.org")
    assert out == {"site": {"key": "en.wikipedia.org", "path": path}, "home": path}
    assert os.listdir(profile["path"]) == ["en.wikipedia.org"]
    assert os.listdir(path) == [".fused"] and os.listdir(os.path.join(path, ".fused")) == ["site.json"]
    data = json.loads(open(sites.record_path(path)).read())
    assert data["v"] == 2 and data["site"] == "en.wikipedia.org"
    assert data["title"] == "en.wikipedia.org", "a deep page never names the site"
    assert data["title_root"] is False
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
    data = sites.read_file(_dir(profile, "example.com"))
    assert data["visits"][0]["count"] == 2
    assert data["visits"][0]["title"] == "A (new title)"
    assert data["first"] == 1 and data["last"] == later + 1


def test_a_visit_counts_once_per_30_minutes_unless_typed(profile):
    # D1740's rule, kept for the site records (D1743): a reload or a hop back
    # inside the window only moves `last`; a typed visit always counts.
    url = "https://example.com/a"
    sites.record_visit(profile, url, "A", now=100)
    sites.record_visit(profile, url, "A", now=200)
    sites.record_visit(profile, url, "A", typed=True, now=300)
    [v] = sites.read_file(_dir(profile, "example.com"))["visits"]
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
    path = _raw(_dir(profile, "example.com"), "{not json")
    assert sites.read_file(path)["visits"] == []
    assert sites.list_sites(profile["path"]) == [{"key": "example.com", "path": path}]
    sites.record_visit(profile, "https://example.com/", "E", now=5)
    assert json.loads(open(sites.record_path(path)).read())["visits"][0]["count"] == 1


def test_a_renamed_folder_still_belongs_to_its_site(profile):
    sites.record_visit(profile, "https://example.com/", "E", now=1)
    os.rename(_dir(profile, "example.com"), _dir(profile, "my notes"))
    out = sites.record_visit(profile, "https://example.com/b", "B", now=2)
    assert out["site"]["path"] == _dir(profile, "my notes")
    assert os.listdir(profile["path"]) == ["my notes"]


def test_a_sync_copy_is_ignored_in_the_listing(profile):
    sites.record_visit(profile, "https://example.com/", "E", now=1)
    canonical = _dir(profile, "example.com")
    shutil.copytree(canonical, _dir(profile, "example.com copy"))
    sites.record_visit(profile, "https://other.org/", "O", now=1)
    assert sites.list_sites(profile["path"]) == [
        {"key": "example.com", "path": canonical},
        {"key": "other.org", "path": _dir(profile, "other.org")}]
    assert sites.site_count(profile["path"]) == 2


def test_a_folder_of_the_persons_own_is_never_a_site(profile):
    own = _dir(profile, "example.com")
    os.mkdir(own)
    open(os.path.join(own, "mine.txt"), "w").write("keep")
    out = sites.record_visit(profile, "https://example.com/", "E", now=1)
    assert out["site"]["path"] == out["home"] == _dir(profile, "example.com 2")
    assert os.listdir(own) == ["mine.txt"]
    assert sites.list_sites(profile["path"]) == [{"key": "example.com", "path": _dir(profile, "example.com 2")}]
    assert sites.site_of(_dir(profile, "example.com 2")) == "example.com"
    again = sites.record_visit(profile, "https://example.com/b", "B", now=2)
    assert again["site"]["path"] == _dir(profile, "example.com 2")


def test_a_cleared_site_goes_only_when_nothing_else_is_in_it(profile, monkeypatch, tmp_path):
    monkeypatch.setattr(claude_session_move, "PROJECTS_DIR", str(tmp_path / "projects"))
    for key in ("bare.com", "files.com", "chat.com"):
        sites.record_visit(profile, f"https://{key}/", "", now=1)
    open(os.path.join(_dir(profile, "files.com"), "notes.md"), "w").write("keep")
    bucket = tmp_path / "projects" / claude_session_move.munge(_dir(profile, "chat.com"))
    bucket.mkdir(parents=True)
    (bucket / "s.jsonl").write_text("{}")
    assert [sites.remove_file(_dir(profile, k)) for k in ("bare.com", "files.com", "chat.com")] == [
        True, False, False]
    assert sorted(os.listdir(profile["path"])) == ["chat.com", "files.com"]


def test_an_empty_site_is_not_a_site_yet(profile):
    sites.ensure_file(profile["path"], "google.com")
    assert sites.site_count(profile["path"]) == 0
    home = sites.ensure_file(profile["path"], "a.com")
    sites.attach("sess-1", profile, "https://a.com/", folder=home, now=1)
    assert sites.site_count(profile["path"]) == 1, "a chat makes it one"
    sites.record_visit(profile, "https://google.com/", "G", now=2)
    assert sites.site_count(profile["path"]) == 2


def test_strings_from_the_file_are_cleaned_on_read(profile):
    path = _raw(_dir(profile, "x.com"), {"site": "x.com", "title": "Evil\u202eeman", "title_root": True,
                   "last_url": "javascript:1",
                   "visits": [{"url": "https://a:b@x.com/", "title": "\x07t", "count": "3"},
                              "junk", {"url": "ftp://x.com/"}],
                   "chats": {"s1": {"trail": "nope"}, "": {}, "s2": "junk"}})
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


# ---- chats: home and trail ------------------------------------------------


def _start(profile, sid, url, now=0):
    """A chat started on a tab standing on `url`, its page already a visit."""
    sites.record_visit(profile, url, "", now=now)
    return sites.attach(sid, profile, url, folder=sites.chat_home(profile["path"], url), now=now)


def test_a_chat_started_on_a_site_lives_in_its_folder(profile):
    home = _dir(profile, "en.wikipedia.org")
    out = _start(profile, "sess-1", "https://en.wikipedia.org/wiki/Cat", now=10)
    assert out == {"origin": {"path": home, "site": "en.wikipedia.org"}}
    rec = sites.web_record("sess-1")
    assert rec["profile"] == profile["id"] and rec["origin"] == home and rec["site"] == "en.wikipedia.org"
    assert rec["last_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert rec["sites"] == ["en.wikipedia.org"]
    chat = _file(profile, "en.wikipedia.org")["chats"]["sess-1"]
    assert chat["origin_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert [s["url"] for s in chat["trail"]] == ["https://en.wikipedia.org/wiki/Cat"]


def test_roaming_keeps_the_home_and_moves_the_last_page(profile):
    _start(profile, "sess-1", "https://en.wikipedia.org/wiki/Cat", now=10)
    sites.record_visit(profile, "https://en.wikipedia.org/wiki/Dog", "Dog", chat="sess-1", now=11)
    out = sites.record_visit(profile, "https://www.yahoo.com/", "Yahoo", chat="sess-1", now=12)
    assert out["chat"] is True and out["home"] == _dir(profile, "yahoo.com"), "the TAB stands on yahoo"
    rec = sites.web_record("sess-1")
    assert rec["origin"] == _dir(profile, "en.wikipedia.org")
    assert rec["last_url"] == "https://www.yahoo.com/" and rec["title"] == "Yahoo"
    assert rec["sites"] == ["en.wikipedia.org", "yahoo.com"]
    trail = _file(profile, "en.wikipedia.org")["chats"]["sess-1"]["trail"]
    assert [s["url"] for s in trail] == ["https://en.wikipedia.org/wiki/Cat",
                                         "https://en.wikipedia.org/wiki/Dog",
                                         "https://www.yahoo.com/"]
    assert "sess-1" not in _file(profile, "yahoo.com")["chats"]


@pytest.mark.parametrize("url", ["about:blank", "", "https://www.google.com/",
                                 "https://www.google.com/search?q=cats",
                                 "https://accounts.google.com/ServiceLogin?x=1"])
def test_a_chat_started_on_no_site_is_the_profiles_for_good(profile, url):
    sites.record_visit(profile, url, "", now=1)
    assert sites.chat_home(profile["path"], url) == profile["path"]
    assert sites.attach("sess-2", profile, url, folder=profile["path"], now=1) == {
        "origin": {"path": profile["path"], "site": None}}
    sites.record_visit(profile, "https://en.wikipedia.org/wiki/Cat", "Cat", chat="sess-2", now=4)
    rec = sites.web_record("sess-2")
    assert rec["origin"] == profile["path"] and sites.home_site(rec) is None
    assert rec["last_url"] == "https://en.wikipedia.org/wiki/Cat"
    assert rec["sites"][-1] == "en.wikipedia.org"
    assert "sess-2" not in _file(profile, "en.wikipedia.org")["chats"]


def test_the_home_is_the_folder_the_chat_was_started_in(profile, tmp_path):
    """The page says which folder the chat runs in; the tab may have moved on
    since. A folder that is not this profile's is not believed."""
    _start(profile, "sess-0", "https://a.com/")
    sites.record_visit(profile, "https://b.com/", "", now=1)
    a, b = _dir(profile, "a.com"), _dir(profile, "b.com")
    assert sites.attach("s1", profile, "https://b.com/", folder=a, now=2)["origin"]["path"] == a
    assert sites.attach("s2", profile, "https://b.com/", folder=profile["path"],
                        now=2)["origin"]["path"] == profile["path"]
    assert sites.attach("s3", profile, "https://b.com/", folder=str(tmp_path), now=2)["origin"]["path"] == b
    assert sites.attach("s4", profile, "https://b.com/", now=2)["origin"]["path"] == b
    # A site with no folder yet (its first page still loading): the profile's.
    assert sites.chat_home(profile["path"], "https://new.example/") == profile["path"]
    assert sites.attach("s5", profile, "https://new.example/", now=2)["origin"]["path"] == profile["path"]


def test_attach_again_keeps_the_first_home(profile):
    _start(profile, "sess-5", "https://a.com/", now=1)
    assert _start(profile, "sess-5", "https://b.com/", now=2)["origin"] == {
        "path": _dir(profile, "a.com"), "site": "a.com"}


def test_trail_collapses_repeats_and_drops_the_oldest(profile):
    _start(profile, "sess-6", "https://a.com/0")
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
    _start(profile, "sess-7", "https://s0.com/")
    for i in range(1, 20):
        sites.record_visit(profile, f"https://s{i}.com/", "", chat="sess-7", now=i)
    assert sites.web_record("sess-7")["sites"] == [f"s{i}.com" for i in range(8, 20)]


def test_a_visit_from_another_profile_or_unattached_chat_touches_no_chat(profile, tmp_path):
    _start(profile, "sess-8", "https://a.com/")
    other_folder = tmp_path / "Fused" / "browser" / "Work"
    other_folder.mkdir()
    other = {"id": "bp_ffffffffffff", "path": str(other_folder)}
    out = sites.record_visit(other, "https://b.com/", "", chat="sess-8", now=1)
    assert "chat" not in out
    out = sites.record_visit(profile, "https://b.com/", "", chat="sess-unknown", now=1)
    assert "chat" not in out
    assert sites.web_record("sess-8")["last_url"] == "https://a.com/"


def test_a_deleted_home_is_made_again_on_the_next_page(profile):
    _start(profile, "sess-9", "https://a.com/")
    shutil.rmtree(_dir(profile, "a.com"))
    sites.record_visit(profile, "https://b.com/", "", chat="sess-9", now=1)
    trail = _file(profile, "a.com")["chats"]["sess-9"]["trail"]
    assert [s["url"] for s in trail] == ["https://b.com/"]


def test_rewrite_paths_moves_homes_under_a_renamed_folder(profile, tmp_path):
    _start(profile, "sess-a", "https://a.com/")
    other = str(tmp_path / "elsewhere" / "x.com")
    tasks_store._update(sites.WEB_FILE, lambda s: (s.update({"sess-b": {"origin": other}}), True))
    new = str(tmp_path / "Fused" / "browser" / "Home")
    sites.rewrite_paths(profile["path"], new)
    assert sites.web_record("sess-a")["origin"] == os.path.join(new, "a.com")
    assert sites.web_record("sess-b")["origin"] == other
    # boundary: a sibling sharing the prefix is not moved
    sites.rewrite_paths(str(tmp_path / "else"), str(tmp_path / "zzz"))
    assert sites.web_record("sess-b")["origin"] == other


def test_reassign_profile(profile):
    _start(profile, "sess-c", "https://a.com/")
    sites.reassign_profile(profile["id"], "bp_aaaaaaaaaaaa")
    assert sites.web_record("sess-c")["profile"] == "bp_aaaaaaaaaaaa"


# ---- what is stored (D1742): site titles, search trims, sign-in pass-through ---------


def test_the_site_title_comes_from_its_front_page_only(profile):
    sites.record_visit(profile, "https://www.reddit.com/r/x/comments/1/a_post/", "One post's headline", now=1)
    data = _file(profile, "reddit.com")
    assert (data["title"], data["title_root"]) == ("reddit.com", False)
    sites.record_visit(profile, "https://www.reddit.com/", "Reddit - The heart of the internet", now=2)
    sites.record_visit(profile, "https://www.reddit.com/r/y/", "r/y", now=3)
    data = _file(profile, "reddit.com")
    assert (data["title"], data["title_root"]) == ("Reddit - The heart of the internet", True)
    # A front page with a query is no name for the site.
    sites.record_visit(profile, "https://www.reddit.com/?feed=home", "Feed", now=4)
    assert _file(profile, "reddit.com")["title"] == "Reddit - The heart of the internet"
    # Per-visit titles are kept as they were.
    assert {v["title"] for v in data["visits"]} >= {"One post's headline", "r/y"}


def test_an_inbox_title_never_names_the_site(profile):
    sites.record_visit(profile, "https://mail.google.com/mail/u/0/#inbox",
                       "Inbox (3) - someone@example.com - Gmail", now=1)
    data = _file(profile, "mail.google.com")
    assert data["title"] == "mail.google.com"
    assert "someone@example.com" not in json.dumps({k: data[k] for k in ("title", "site")})


def test_an_old_file_with_a_deep_page_title_is_repaired(profile):
    path = _raw(_dir(profile, "reddit.com"), {"v": 1, "site": "reddit.com", "title": "One post's headline",
                   "visits": [{"url": "https://www.reddit.com/r/x/comments/1/", "title": "One post's headline",
                               "count": 1, "last": 5}]})
    assert (sites.read_file(path)["title"], sites.read_file(path)["title_root"]) == ("reddit.com", False)
    sites.record_visit(profile, "https://www.reddit.com/r/z/", "Z", now=6)
    on_disk = json.loads(open(sites.record_path(path)).read())
    assert (on_disk["title"], on_disk["title_root"]) == ("reddit.com", False), "the next write repairs it"


def test_an_old_file_with_a_front_page_title_keeps_it(profile):
    path = _raw(_dir(profile, "github.com"), {"v": 1, "site": "github.com", "title": "GitHub",
                   "visits": [{"url": "https://github.com/", "title": "GitHub", "count": 1, "last": 5},
                              {"url": "https://github.com/a/b", "title": "a/b", "count": 1, "last": 4}]})
    data = sites.read_file(path)
    assert (data["title"], data["title_root"]) == ("GitHub", True)


def test_an_empty_site_file_is_titled_with_its_key(profile):
    path = sites.ensure_file(profile["path"], "google.com")
    assert sites.read_file(path)["title"] == "google.com"


@pytest.mark.parametrize("url, stored", [
    ("https://www.google.com/search?q=cats&sca_esv=1&sxsrf=AE&ei=x&ved=0a&gs_lp=Eg&uact=5&oq=ca#ip=1",
     "https://www.google.com/search?q=cats"),
    ("https://www.google.co.uk/search?tbm=isch&q=cats&ved=1", "https://www.google.co.uk/search?tbm=isch&q=cats"),
    ("https://www.google.com/search?q=a%26b&udm=14&client=safari", "https://www.google.com/search?q=a%26b&udm=14"),
    ("https://www.bing.com/search?q=x&form=QBLH&sp=-1&cvid=abc", "https://www.bing.com/search?q=x"),
    ("https://duckduckgo.com/?q=x&t=h_&ia=web", "https://duckduckgo.com/?q=x&ia=web"),
    ("https://search.yahoo.com/search?p=x&fr=yfp-t&ei=UTF-8", "https://search.yahoo.com/search?p=x"),
    # Not a results page: kept as given.
    ("https://www.google.com/maps?q=x&ved=1", "https://www.google.com/maps?q=x&ved=1"),
    ("https://www.google.com/webhp?hl=en&ei=1", "https://www.google.com/webhp?hl=en&ei=1"),
    ("https://example.com/search?q=x&ei=1", "https://example.com/search?q=x&ei=1"),
])
def test_search_results_are_stored_trimmed(url, stored):
    assert sites.clean_url(url) == stored


def test_one_query_met_twice_is_one_visit_with_a_count(profile):
    sites.record_visit(profile, "https://www.google.com/search?q=cats&ei=1&ved=a", "cats - Google Search", now=1)
    sites.record_visit(profile, "https://www.google.com/search?q=cats&ei=2&ved=b", "cats - Google Search",
                       now=1 + sites.THROTTLE_S)
    data = _file(profile, "google.com")
    assert [(v["url"], v["count"]) for v in data["visits"]] == [("https://www.google.com/search?q=cats", 2)]
    assert data["last_url"] == "https://www.google.com/search?q=cats"


def test_old_untrimmed_visits_merge_on_read(profile):
    path = _raw(_dir(profile, "google.com"), {"site": "google.com", "visits": [
            {"url": "https://www.google.com/search?q=cats&ei=1", "title": "a", "count": 2, "typed": 1, "last": 1},
            {"url": "https://www.google.com/search?q=cats&ei=2", "title": "b", "count": 1, "typed": 0, "last": 3}]})
    [v] = sites.read_file(path)["visits"]
    assert v == {"url": "https://www.google.com/search?q=cats", "title": "b", "count": 3, "typed": 1, "last": 3}


@pytest.mark.parametrize("url, signin", [
    ("https://accounts.google.com/v3/signin/identifier?continue=x", True),
    ("https://ACCOUNTS.google.com./ServiceLogin", True),
    ("https://accounts.youtube.com/accounts/SetSID", True),
    ("https://login.microsoftonline.com/common/oauth2/v2.0/authorize", True),
    ("https://login.live.com/", True),
    ("https://appleid.apple.com/auth/authorize", True),
    ("https://idmsa.apple.com/appleauth/auth/signin", True),
    ("https://login.yahoo.com/", True),
    ("https://mail.google.com/mail/u/0/", False),
    ("https://myaccount.google.com/", False),
    ("https://www.google.com/accounts", False),
    ("https://github.com/login", False),
    ("about:blank", False),
])
def test_sign_in_pages(url, signin):
    assert sites.is_signin(url) is signin


def test_a_sign_in_detour_joins_nothing(profile):
    _start(profile, "sess-s", "https://github.com/", now=1)
    sites.record_visit(profile, "https://login.microsoftonline.com/common/oauth2", "Sign in", chat="sess-s", now=2)
    rec = sites.web_record("sess-s")
    assert rec["last_url"] == "https://github.com/" and rec["sites"] == ["github.com"]
    trail = _file(profile, "github.com")["chats"]["sess-s"]["trail"]
    assert [s["url"] for s in trail] == ["https://github.com/"]
    # The sign-in host's own record is still written (its visit), with no chat.
    acc = _file(profile, "login.microsoftonline.com")
    assert len(acc["visits"]) == 1 and acc["chats"] == {}


def test_a_chat_started_on_a_sign_in_page_has_no_last_page_yet(profile):
    sites.attach("sess-a", profile, "https://accounts.google.com/ServiceLogin?x=1", now=1)
    rec = sites.web_record("sess-a")
    assert rec["last_url"] == "" and rec["sites"] == [] and rec["site"] is None


# ---- from site files to site folders (D1816) --------------------------------------


SITE = {"v": 1, "site": "reddit.com", "title": "Reddit", "title_root": True, "first": 5, "last": 20,
        "last_url": "https://www.reddit.com/r/a/",
        "visits": [{"url": "https://www.reddit.com/", "title": "Reddit", "count": 3, "typed": 1, "last": 10},
                   {"url": "https://www.reddit.com/r/a/", "title": "a", "count": 1, "typed": 0, "last": 20}],
        "chats": {"s1": {"started": 6, "origin_url": "https://www.reddit.com/",
                         "last_url": "https://www.reddit.com/r/a/", "trail": []}}}


@pytest.fixture()
def projects(tmp_path, monkeypatch):
    """The transcript store, a temp one, with no session running."""
    root = tmp_path / "projects"
    monkeypatch.setattr(claude_session_move, "PROJECTS_DIR", str(root))
    monkeypatch.setattr(claude_session_move, "SESSIONS_DIR", str(tmp_path / "sessions"))
    monkeypatch.setattr(claude_session_move.roots, "projects_roots", lambda d: [("claude", d)])
    monkeypatch.setattr(claude_session_move.roots, "sessions_roots", lambda d: [("claude", d)])
    monkeypatch.setattr(claude_session_move, "_hosted_sessions", set)
    return root


def _old(profile, data=SITE, name=None):
    path = _dir(profile, (name or data["site"]) + sites.EXT)
    with open(path, "w") as fh:
        json.dump(data, fh)
    return path


def _transcript(projects, sid, cwd, *extra):
    bucket = projects / claude_session_move.munge(cwd)
    bucket.mkdir(parents=True, exist_ok=True)
    lines = [{"type": "user", "cwd": cwd, "timestamp": "2026-12-20T10:00:00Z",
              "message": {"role": "user", "content": "hi"}},
             {"type": "assistant", "cwd": cwd, "message": {"role": "assistant", "content": [
                 {"type": "text", "text": f"wrote {cwd}/notes.md"}]}}, *extra]
    path = bucket / f"{sid}.jsonl"
    path.write_text("".join(json.dumps(x) + "\n" for x in lines))
    return path


def _web(**recs):
    tasks_store._update(sites.WEB_FILE, lambda s: (s.update(recs), True))


def test_migrate_makes_folders_and_moves_the_chats(profile, projects):
    file = _old(profile)
    folder, home = profile["path"], _dir(profile, "reddit.com")
    _web(s1={"profile": profile["id"], "origin": file, "provisional": False, "last_url": "https://x.com/",
             "title": "", "sites": ["reddit.com"], "updated": 9})
    src = _transcript(projects, "s1", folder)
    (src.parent / "s1").mkdir()
    (src.parent / "s1" / "big.txt").write_text("tool result")
    carried = []
    os.mkdir(os.path.join(folder, ".fused"))
    assert sites.migrate_folder(profile["id"], folder, lambda o, n: carried.append((o, n))) is True
    assert sorted(os.listdir(folder)) == [".fused", "reddit.com"] and carried == [(file, home)]
    data = sites.read_file(home)
    assert data["v"] == 2 and data["visits"] and data["chats"].keys() == {"s1"}
    assert data["last_url"] == SITE["last_url"] and data["title"] == "Reddit"
    rec = sites.web_record("s1")
    assert (rec["origin"], rec["site"], rec["moving"]) == (home, "reddit.com", folder)
    assert "provisional" not in rec and rec["last_url"] == "https://x.com/"

    assert sites.move_chats(folder) == ["s1"]
    dst = projects / claude_session_move.munge(home) / "s1.jsonl"
    assert not src.exists() and claude_session_move.transcript_cwd(str(dst)) == home
    assert (dst.parent / "s1" / "big.txt").read_text() == "tool result"
    # A file it wrote in the profile folder is still there: only the cwd moved.
    assert f"wrote {folder}/notes.md" in dst.read_text()
    assert dst.read_text().count(home) == 2
    assert "moving" not in sites.web_record("s1")


def test_migrate_twice_changes_nothing(profile, projects):
    _old(profile)
    _transcript(projects, "s1", profile["path"])
    _web(s1={"profile": profile["id"], "origin": _dir(profile, "reddit.com.fusedsite"), "updated": 1})

    def state():
        return [(str(p), p.read_bytes()) for root in (profile["path"], str(projects), tasks_store.STATE_DIR)
                for p in sorted(Path(root).rglob("*")) if p.is_file()]

    def run():
        assert sites.migrate_folder(profile["id"], profile["path"]) is True
        sites.move_chats(profile["path"])
        return state()
    assert run() == run()


def test_migrate_when_both_are_there_loses_nothing(profile, projects):
    """A pass cut short before the old file went, or a site visited since."""
    home = _dir(profile, "reddit.com")
    sites.record_visit(profile, "https://www.reddit.com/", "Reddit now", typed=True, now=100)
    sites.record_visit(profile, "https://www.reddit.com/new", "New", now=101)
    _old(profile)
    sites.migrate_folder(profile["id"], profile["path"])
    assert os.listdir(profile["path"]) == ["reddit.com"]
    data = sites.read_file(home)
    assert data["last_url"] == "https://www.reddit.com/new" and data["title"] == "Reddit now"
    assert (data["first"], data["last"]) == (5, 101) and "s1" in data["chats"]
    assert {(v["url"], v["count"], v["last"]) for v in data["visits"]} == {
        ("https://www.reddit.com/", 3, 100), ("https://www.reddit.com/new", 1, 101),
        ("https://www.reddit.com/r/a/", 1, 20)}


def test_migrate_waits_for_a_running_chat(profile, projects, monkeypatch):
    file = _old(profile)
    _web(s1={"profile": profile["id"], "origin": file, "provisional": False, "updated": 1})
    src = _transcript(projects, "s1", profile["path"])
    running = {"s1"}
    monkeypatch.setattr(claude_session_move, "_live_session_ids", lambda d: set(running))
    sites.migrate_folder(profile["id"], profile["path"])
    assert sites.move_chats(profile["path"]) == [] and src.exists()
    assert sites.web_record("s1")["moving"] == profile["path"]
    running.clear()
    assert sites.move_chats(profile["path"]) == ["s1"] and not src.exists()


def test_a_provisional_chat_stays_the_profiles(profile, projects):
    file = _old(profile, {"site": "google.com", "last": 1})
    _web(s2={"profile": profile["id"], "origin": file, "provisional": True, "updated": 1})
    src = _transcript(projects, "s2", profile["path"])
    sites.migrate_folder(profile["id"], profile["path"])
    assert sites.move_chats(profile["path"]) == [] and src.exists()
    rec = sites.web_record("s2")
    assert rec["origin"] == profile["path"] and rec["site"] is None and "moving" not in rec


def test_a_chat_opened_on_a_site_file_without_a_record_follows_it(profile, projects):
    file = _old(profile)
    block = json.dumps({"entry": file})
    _transcript(projects, "s3", profile["path"])
    path = projects / claude_session_move.munge(profile["path"]) / "s3.jsonl"
    path.write_text(path.read_text().replace(
        '"content": "hi"', '"content": ' + json.dumps(f"<live-app-state>Pane {block}</live-app-state>\nhi")))
    sites.migrate_folder(profile["id"], profile["path"])
    rec = sites.web_record("s3")
    assert rec["origin"] == _dir(profile, "reddit.com") and rec["profile"] == profile["id"]
    assert sites.move_chats(profile["path"]) == ["s3"]


def test_migrate_never_touches_a_folder_of_the_persons_own(profile, projects):
    own = _dir(profile, "reddit.com")
    os.mkdir(own)
    open(os.path.join(own, "mine.txt"), "w").write("keep")
    _old(profile)
    sites.migrate_folder(profile["id"], profile["path"])
    assert os.listdir(own) == ["mine.txt"]
    assert sorted(os.listdir(profile["path"])) == ["reddit.com", "reddit.com 2"]
    assert "s1" in _file(profile, "reddit.com 2")["chats"]


def test_a_file_that_does_not_read_is_left_alone(profile, projects):
    path = _dir(profile, "broken.com.fusedsite")
    open(path, "w").write("{not json")
    assert sites.migrate_folder(profile["id"], profile["path"]) is False, "tried again, never called done"
    assert os.listdir(profile["path"]) == ["broken.com.fusedsite"]
    assert sites.read_file(path)["site"] == "broken.com", "still opens as a site file"
    assert sites.write_file(path, {}) is False, "never written"


def test_a_chat_whose_file_was_deleted_is_the_profiles(profile, projects):
    _web(s4={"profile": profile["id"], "origin": _dir(profile, "gone.com.fusedsite"), "updated": 1})
    sites.migrate_folder(profile["id"], profile["path"])
    assert sites.web_record("s4")["origin"] == profile["path"]


def _waiting(profile, *sids, site="a.com"):
    home = sites.ensure_file(profile["path"], site)
    _web(**{sid: {"profile": profile["id"], "origin": home, "site": site, "moving": profile["path"],
                  "updated": 1} for sid in sids})
    return home


def test_the_map_is_written_before_any_chat_moves(profile, projects, monkeypatch):
    home = _waiting(profile, "s1", "s2")
    src = {s: _transcript(projects, s, profile["path"]) for s in ("s1", "s2")}
    real, seen = claude_session_move.move_session, []

    def move(sid, a, b):
        [name] = [n for n in os.listdir(os.path.join(profile["path"], ".fused")) if n.startswith("migration-")]
        with open(os.path.join(profile["path"], ".fused", name)) as fh:
            seen.append(json.load(fh))
        return real(sid, a, b)
    monkeypatch.setattr(claude_session_move, "move_session", move)
    assert sorted(sites.move_chats(profile["path"])) == ["s1", "s2"]
    bucket = projects / claude_session_move.munge(home)
    assert seen[0]["chats"] == {s: [{"from": str(src[s]), "to": str(bucket / f"{s}.jsonl")}] for s in src}
    # It cannot be written: nothing moves.
    _waiting(profile, "s3")
    s3 = _transcript(projects, "s3", profile["path"])
    monkeypatch.setattr(sites.storage, "write_json", lambda *a: (_ for _ in ()).throw(OSError("full")))
    assert sites.move_chats(profile["path"]) == [] and s3.exists()


def test_only_a_moved_or_a_vanished_chat_is_settled(profile, projects):
    _waiting(profile, "gone", "dark", "astray")
    dark = _transcript(projects, "dark", profile["path"])
    dark.chmod(0)
    _transcript(projects, "astray", "/some/worktree")
    try:
        assert sites.move_chats(profile["path"]) == ["gone"]
        assert sites.web_record("dark")["moving"] and sites.web_record("astray")["moving"]
    finally:
        dark.chmod(0o600)
    assert sites.move_chats(profile["path"]) == ["dark"]


def test_a_chat_whose_file_is_a_folder_already_goes_to_it(profile, projects):
    """Another install migrated the workspace; this one's web.json is behind."""
    home = sites.ensure_file(profile["path"], "a.com")
    _web(s1={"profile": profile["id"], "origin": home + ".fusedsite", "provisional": False, "updated": 1})
    _transcript(projects, "s1", profile["path"])
    sites.migrate_folder(profile["id"], profile["path"])
    rec = sites.web_record("s1")
    assert (rec["origin"], rec["site"], rec["moving"]) == (home, "a.com", profile["path"])
    assert sites.move_chats(profile["path"]) == ["s1"]


def test_a_cleared_site_a_chat_is_on_its_way_to_stays(profile, projects):
    home = _waiting(profile, "s1")
    assert sites.remove_file(home) is False and sites.is_site(home)
    tasks_store._update(sites.WEB_FILE, lambda s: (s.clear(), True))
    open(os.path.join(home, ".DS_Store"), "w").close()
    assert sites.remove_file(home) is False, "anything in it at all"
    os.unlink(os.path.join(home, ".DS_Store"))
    assert sites.remove_file(home) is True and not os.path.exists(home)


def test_a_store_that_would_not_follow_keeps_the_old_file(profile, projects):
    file = _old(profile)
    assert sites.migrate_folder(profile["id"], profile["path"], lambda o, n: False) is False
    assert os.path.isfile(file)
    assert sites.migrate_folder(profile["id"], profile["path"], lambda o, n: True) is True
    assert not os.path.exists(file)


def test_one_chat_in_both_records_keeps_both_trails(profile, projects):
    home = sites.ensure_file(profile["path"], "reddit.com")

    def chat(*steps):
        return {"started": 6, "origin_url": "https://www.reddit.com/", "last_url": steps[-1][0],
                "trail": [{"url": u, "title": "", "t": t} for u, t in steps]}
    a, b, c = "https://www.reddit.com/a", "https://www.reddit.com/b", "https://www.reddit.com/c"
    data = sites.read_file(home)
    data["chats"]["s1"] = chat((b, 2), (c, 3))
    sites.write_file(home, data)
    _old(profile, {**SITE, "chats": {"s1": chat((a, 1), (b, 2))}})
    sites.migrate_folder(profile["id"], profile["path"])
    got = sites.read_file(home)["chats"]["s1"]
    assert [x["url"] for x in got["trail"]] == [a, b, c] and got["last_url"] == c
