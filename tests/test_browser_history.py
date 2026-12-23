"""Browser tab history (SPEC §58 BT-14, D1740): visits and address-field shortcuts,
http(s) only, never credentials, garbage-proof, capped, behind X-Fused."""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render.server import create_app
from fused_render.shell import browser_history as bh
from fused_render.shell import storage

pytestmark = pytest.mark.usefixtures("browser_switch_on")

FUSED = {"X-Fused": "1"}


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    return tmp_path


@pytest.fixture
def client(home):
    return TestClient(create_app(start_dir=str(home)))


def _file() -> str:
    return os.path.join(storage.home_dir(), "browser-history.json")


def _visit(client, **body):
    return client.post("/api/browser/history/visit", json=body, headers=FUSED)


def _shortcut(client, **body):
    return client.post("/api/browser/history/shortcut", json=body, headers=FUSED)


def _get(client):
    """GET's two lists (its `signin_hosts` checked and set aside)."""
    r = client.get("/api/browser/history")
    assert r.status_code == 200
    data = r.json()
    assert "accounts.google.com" in data.pop("signin_hosts")
    return data


def test_a_visit_is_created_then_bumped_and_counts_typed(client):
    assert _visit(client, url="https://example.com/a?q=1#top", title="  Ex\n ample ").json() == {"ok": True}
    assert _visit(client, url="https://example.com/a?q=1#top", typed=True).json() == {"ok": True}
    [v] = _get(client)["visits"]
    assert v["url"] == "https://example.com/a?q=1#top"
    assert v["title"] == "Ex ample"  # an empty title on a bump keeps the stored one
    assert (v["count"], v["typed"]) == (2, 1)
    _visit(client, url="https://example.com/a?q=1#top", title="New")
    assert _get(client)["visits"][0]["title"] == "New"


def test_visits_are_newest_first(home):
    bh.visit("https://a.example/", now=1.0)
    bh.visit("https://b.example/", now=2.0)
    assert [v["url"] for v in bh.history()["visits"]] == ["https://b.example/", "https://a.example/"]


def test_bump_false_only_retitles_an_existing_visit(client):
    _visit(client, url="https://x.example/", bump=False, title="Ghost")
    assert _get(client)["visits"] == []
    _visit(client, url="https://x.example/", title="One")
    before = _get(client)["visits"][0]
    _visit(client, url="https://x.example/", bump=False, title="Two")
    after = _get(client)["visits"][0]
    assert after == {**before, "title": "Two"}


def test_credentials_are_never_stored(client):
    _visit(client, url="https://user:pw@example.com:8443/p?x#f")
    assert _get(client)["visits"][0]["url"] == "https://example.com:8443/p?x#f"
    # ...and the stripped url matches for forget.
    client.post("/api/browser/history/forget", json={"url": "https://other:pw@example.com:8443/p?x#f"},
                headers=FUSED)
    assert _get(client)["visits"] == []
    assert "pw" not in open(_file()).read()


@pytest.mark.parametrize("url", [
    "javascript:alert(1)", "file:///etc/passwd", "ftp://example.com/", "data:text/html,x",
    "https://", "http:///path", "example.com", "https://ex\nample.com/", "https://a.example/\x00",
    "https://a.example\\@b.example/", "https://a.example:99999/", "https://a.example/" + "x" * 2048,
    "", None, 5,
])
def test_bad_urls_are_refused(client, url):
    r = _visit(client, url=url)
    assert r.status_code == 400 and "error" in r.json()
    assert client.post("/api/browser/history/forget", json={"url": url}, headers=FUSED).status_code == 400


def test_bad_bodies_are_refused(client):
    for body in ([], "x", None, {"url": "https://a.example/", "typed": "yes"}):
        assert client.post("/api/browser/history/visit", json=body, headers=FUSED).status_code == 400


def test_forget_drops_the_visit_and_its_shortcuts(client):
    _visit(client, url="https://a.example/")
    _visit(client, url="https://b.example/")
    _shortcut(client, text="a", kind="url", href="https://a.example/", name="A")
    _shortcut(client, text="b", kind="url", href="https://b.example/", name="B")
    r = client.post("/api/browser/history/forget", json={"url": "https://a.example/"}, headers=FUSED)
    assert r.json() == {"ok": True}
    data = _get(client)
    assert [v["url"] for v in data["visits"]] == ["https://b.example/"]
    assert [s["href"] for s in data["shortcuts"]] == ["https://b.example/"]
    # An unknown url is still ok.
    r = client.post("/api/browser/history/forget", json={"url": "https://nope.example/"}, headers=FUSED)
    assert r.json() == {"ok": True}


def test_a_shortcut_upserts_on_text_and_href(client, home):
    folder = home / "dir"
    folder.mkdir()
    body = dict(text="  DiR ", kind="folder", href="/view/dir", name="dir", path=str(folder))
    assert _shortcut(client, **body).json() == {"ok": True}
    assert _shortcut(client, **{**body, "name": "Dir 2", "sub": "a\tb"}).json() == {"ok": True}
    _shortcut(client, **{**body, "text": "di"})
    data = _get(client)["shortcuts"]
    assert len(data) == 2
    s = next(s for s in data if s["text"] == "dir")
    assert (s["n"], s["name"], s["sub"], s["path"]) == (2, "Dir 2", "a b", str(folder))


@pytest.mark.parametrize("patch", [
    {"kind": "nope"},
    {"kind": "url", "href": "/view/x"},
    {"kind": "url", "href": "javascript:alert(1)"},
    {"kind": "file", "href": "https://evil.example/"},
    {"kind": "file", "href": "//evil.example/x"},
    {"kind": "file", "href": "/\\evil.example"},
    {"text": ""}, {"text": "x" * 65}, {"text": "a\x01"}, {"text": 3},
    {"path": "relative/p"}, {"path": "/a\nb"}, {"path": 7},
    {"name": None}, {"sub": 4},
])
def test_bad_shortcuts_are_refused(client, patch):
    body = {"text": "x", "kind": "file", "href": "/view/x", "name": "x", **patch}
    r = _shortcut(client, **body)
    assert r.status_code == 400 and "error" in r.json()


def test_get_hides_a_shortcut_whose_path_is_gone_without_deleting_it(client, home):
    gone = home / "gone.txt"
    gone.write_text("x")
    _shortcut(client, text="g", kind="file", href="/view/gone.txt", name="gone", path=str(gone))
    _shortcut(client, text="w", kind="url", href="https://w.example/", name="w")
    gone.unlink()
    assert [s["text"] for s in _get(client)["shortcuts"]] == ["w"]
    assert len(json.load(open(_file()))["shortcuts"]) == 2
    gone.write_text("back")
    assert {s["text"] for s in _get(client)["shortcuts"]} == {"g", "w"}


def test_caps_drop_the_weakest(home):
    now = 100 * 24 * 3600.0
    old = now - 60 * 24 * 3600
    v = lambda url, count, last: {"url": url, "title": "", "count": count, "typed": 0, "last": last}  # noqa: E731
    kept = bh.capped_visits([v("https://old-popular/", 50, old), v("https://new1/", 1, now - 3),
                             v("https://new2/", 2, now - 2), v("https://new3/", 1, now - 1)], now, cap=3)
    # A recent visit outranks an old popular one; newest first.
    assert [x["url"] for x in kept] == ["https://new3/", "https://new2/", "https://new1/"]
    kept = bh.capped_visits([v("https://a/", 1, now - 2), v("https://b/", 5, now - 3),
                             v("https://c/", 1, now - 1)], now, cap=2)
    assert [x["url"] for x in kept] == ["https://c/", "https://b/"]

    s = lambda t, last: {"text": t, "kind": "url", "href": f"https://{t}/", "name": "", "sub": "",  # noqa: E731
                         "path": "", "n": 9, "last": last}
    assert [x["text"] for x in bh.capped_shortcuts([s("a", 1.0), s("b", 3.0), s("c", 2.0)], cap=2)] == ["b", "c"]


def test_the_lists_are_capped_on_write(home, monkeypatch):
    monkeypatch.setattr(bh, "VISIT_CAP", 5)
    monkeypatch.setattr(bh, "SHORTCUT_CAP", 2)
    for i in range(bh.VISIT_CAP + 3):
        bh.visit(f"https://e{i}.example/", now=1e9 + i)
    visits = bh.history()["visits"]
    assert len(visits) == bh.VISIT_CAP
    assert visits[0]["url"] == f"https://e{bh.VISIT_CAP + 2}.example/"
    for i in range(4):
        bh.shortcut({"text": f"s{i}", "kind": "url", "href": f"https://s{i}.example/", "name": "",
                     "sub": "", "path": ""}, now=1e9 + i)
    assert [s["text"] for s in bh.history()["shortcuts"]] == ["s3", "s2"]


def test_garbage_on_disk_reads_as_empty_entry_by_entry(client):
    os.makedirs(os.path.dirname(_file()), exist_ok=True)
    for junk in ["not json", "[]", '{"visits": 5, "shortcuts": "x"}']:
        with open(_file(), "w") as f:
            f.write(junk)
        assert _get(client) == {"visits": [], "shortcuts": []}
    good_v = {"url": "https://ok.example/", "title": "ok", "count": 1, "typed": 0, "last": 5.0}
    good_s = {"text": "ok", "kind": "url", "href": "https://ok.example/", "name": "ok", "sub": "",
              "path": "", "n": 1, "last": 5.0}
    with open(_file(), "w") as f:
        json.dump({"visits": [good_v, {**good_v, "url": "javascript:x"}, {**good_v, "count": 0},
                              {**good_v, "last": "now"}, {**good_v, "url": "https://u:p@ok2.example/"}, 3],
                   "shortcuts": [good_s, {**good_s, "kind": "evil"}, {**good_s, "href": "//x"},
                                 {**good_s, "kind": "file"}, {**good_s, "n": True}, None]}, f)
    data = _get(client)
    assert {v["url"] for v in data["visits"]} == {"https://ok.example/", "https://ok2.example/"}
    assert data["shortcuts"] == [good_s]


def test_posts_need_x_fused(client):
    for path, body in [("visit", {"url": "https://a.example/"}), ("forget", {"url": "https://a.example/"}),
                       ("shortcut", {"text": "a", "kind": "url", "href": "https://a.example/", "name": "a"})]:
        r = client.post(f"/api/browser/history/{path}", json=body)
        assert r.status_code == 403, path
    assert _get(client) == {"visits": [], "shortcuts": []}


def test_a_non_typed_revisit_inside_the_throttle_only_refreshes_last(home):
    url = "https://t.example/"
    bh.visit(url, title="One", now=1000.0)
    # A reload / restored tab / back-forward hop: no new count, newer last and title.
    bh.visit(url, title="Two", now=1000.0 + bh.THROTTLE_S - 1)
    [v] = bh.history()["visits"]
    assert (v["count"], v["typed"], v["title"], v["last"]) == (1, 0, "Two", 1000.0 + bh.THROTTLE_S - 1)
    # A typed visit always counts.
    bh.visit(url, typed=True, now=1000.0 + bh.THROTTLE_S)
    assert (bh.history()["visits"][0]["count"], bh.history()["visits"][0]["typed"]) == (2, 1)
    # Past the window (from the last refresh) a plain visit counts again.
    bh.visit(url, now=1000.0 + 2 * bh.THROTTLE_S)
    assert bh.history()["visits"][0]["count"] == 3


def test_a_stalled_path_check_keeps_its_shortcut(client, home, monkeypatch):
    import threading

    release = threading.Event()
    real = bh._exists

    def slow(path):
        if path.endswith("stuck"):
            release.wait(5)  # a dead network mount
        return real(path)

    monkeypatch.setattr(bh, "_exists", slow)
    monkeypatch.setattr(bh, "CHECK_BUDGET_S", 0.2)
    _shortcut(client, text="s", kind="folder", href="/view/stuck", name="stuck", path="/nowhere/stuck")
    _shortcut(client, text="g", kind="file", href="/view/gone", name="gone", path="/nowhere/gone")
    try:
        assert [s["text"] for s in _get(client)["shortcuts"]] == ["s"]  # fail open; the gone one hides
    finally:
        release.set()


# ---- what is stored, what is offered (D1742) -------------------------------------


def test_a_search_results_url_is_stored_trimmed_and_counted_once(client):
    tracked = ("https://www.google.com/search?q=fused+render&sca_esv=abc&sxsrf=AE3"
               "&ei=XYZ&ved=0ahUKE&gs_lp=Egdnd3M&uact=5&oq=fused&udm=2#ip=1")
    _visit(client, url=tracked, title="fused render - Google Search")
    _visit(client, url="https://www.google.com/search?q=fused+render&ei=OTHER&udm=2", typed=True)
    [v] = _get(client)["visits"]
    assert v["url"] == "https://www.google.com/search?q=fused+render&udm=2"
    assert (v["count"], v["typed"]) == (2, 1)
    stored = json.loads(open(_file()).read())["visits"]
    assert [x["url"] for x in stored] == ["https://www.google.com/search?q=fused+render&udm=2"]


def test_untrimmed_rows_on_disk_merge_into_one(home):
    os.makedirs(os.path.dirname(_file()), exist_ok=True)
    with open(_file(), "w") as fh:
        json.dump({"visits": [
            {"url": "https://www.bing.com/search?q=cats&form=QBLH", "title": "old", "count": 2, "typed": 0, "last": 1.0},
            {"url": "https://www.bing.com/search?q=cats&cvid=9", "title": "new", "count": 1, "typed": 1, "last": 2.0},
        ]}, fh)
    [v] = bh.history()["visits"]
    assert v == {"url": "https://www.bing.com/search?q=cats", "title": "new", "count": 3, "typed": 1, "last": 2.0}


def test_sign_in_pages_are_kept_but_never_offered(client):
    signin = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com"
    _visit(client, url=signin, title="Sign in - Google Accounts")
    _visit(client, url="https://login.microsoftonline.com/common/oauth2", title="Sign in")
    _visit(client, url="https://mail.google.com/mail/u/0/", title="Inbox")
    _shortcut(client, text="acc", kind="url", href=signin, name="Sign in", sub="accounts.google.com")
    got = _get(client)
    assert [v["url"] for v in got["visits"]] == ["https://mail.google.com/mail/u/0/"]
    assert got["shortcuts"] == []
    # The file is the true record: the visits are still there.
    stored = {v["url"] for v in bh.history()["visits"]}
    assert signin in stored and "https://login.microsoftonline.com/common/oauth2" in stored
