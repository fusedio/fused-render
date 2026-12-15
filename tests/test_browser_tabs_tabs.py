"""The browser-tab registry (browser_tabs/tabs.py) against a FakeHost and a fake profiles module."""
from __future__ import annotations

import json
import threading

import pytest

from fused_render.browser_tabs import host, tabs
from fused_render.browser_tabs.host import HostUnavailable
from fused_render.browser_tabs.page import BadUrl
from tests._browser_tabs_fake import OTHER, PID, FakeHost, FakeProfiles

AGENT = {"kind": "task", "id": "sess-1"}


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:1777")
    fake = FakeHost()
    prof = FakeProfiles(str(tmp_path), {PID, OTHER})
    monkeypatch.setattr(tabs, "profiles", prof)
    tabs.reset_for_tests()
    host.set_host(fake)
    yield fake, prof
    tabs.reset_for_tests()
    host.set_host(None)


def _stored(tmp_path):
    with open(tmp_path / "home" / "browser_tabs" / "tabs.json", encoding="utf-8") as f:
        return json.load(f)["tabs"]


def test_open_acquires_then_creates_and_persists(env, tmp_path):
    fake, prof = env
    t = tabs.open_tab(PID, "example.com")
    assert t["id"].startswith("bt_") and len(t["id"]) == 15
    assert t["url"] == "https://example.com" and t["live"] is True and t["driver"] == "none"
    assert t["opener"] is None and t["agent"] is None and t["rev"] >= 1
    assert prof.log == [("acquire", PID)]
    assert fake.called("create") == [(t["id"], f"{tmp_path}/tab-{PID}", "https://example.com",
                                      f"{tmp_path}/downloads/{PID}")]
    assert [r["id"] for r in _stored(tmp_path)] == [t["id"]]
    assert set(_stored(tmp_path)[0]) == {"id", "profile", "url", "title", "opener", "created", "source",
                                         "surfaced"}
    assert t["surfaced"] is True and t["source"] is None and t["error"] is None
    assert tabs.get(t["id"]) == t
    assert [x["id"] for x in tabs.list_tabs()] == [t["id"]]


def test_close_closes_the_view_and_releases_off_thread(env, tmp_path):
    fake, prof = env
    t = tabs.open_tab(PID)
    prof.release_gate = threading.Event()  # a release that waits for file handles must not block close
    tabs.close_tab(t["id"])
    assert fake.called("close") == [(t["id"],)]
    assert tabs.get(t["id"]) is None and _stored(tmp_path) == []
    assert prof.count(PID) == 1  # not released yet: the release is still waiting
    prof.release_gate.set()
    assert tabs.wait_background(10)
    assert prof.log == [("acquire", PID), ("release", PID)]
    with pytest.raises(tabs.TabNotFound):
        tabs.close_tab(t["id"])


def test_open_refuses_unknown_profiles_bad_urls_and_no_engine(env):
    fake, prof = env
    with pytest.raises(tabs.TabNotFound):
        tabs.open_tab("bp_ffffffffffff")
    with pytest.raises(tabs.TabNotFound):
        tabs.open_tab("../etc")
    for bad in ("file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "fused-render://app",
                "http://127.0.0.1:1777/api/run"):
        with pytest.raises(BadUrl):
            tabs.open_tab(PID, bad)
    fake.ok, fake.reason = False, "no desktop app"
    with pytest.raises(HostUnavailable, match="no desktop app"):
        tabs.open_tab(PID)
    assert prof.log == [] and fake.called("create") == []


def test_a_failed_create_releases_the_profile_and_leaves_no_record(env):
    fake, prof = env
    fake.create_error = RuntimeError("view failed")
    with pytest.raises(RuntimeError, match="view failed"):
        tabs.open_tab(PID)
    assert tabs.wait_background(10)
    assert prof.log == [("acquire", PID), ("release", PID)]
    assert tabs.list_tabs() == []


def test_state_sink_updates_bumps_rev_and_persists_url(env, tmp_path):
    fake, prof = env
    t = tabs.open_tab(PID)
    rev = t["rev"]
    fake.state(t["id"], url="https://a.test/", title="A", loading=True, can_back=True)
    now = tabs.get(t["id"])
    assert (now["url"], now["title"], now["loading"], now["can_back"], now["can_forward"]) == \
        ("https://a.test/", "A", True, True, False)
    assert now["rev"] == rev + 1
    assert _stored(tmp_path)[0]["url"] == "https://a.test/"
    fake.state(t["id"], loading=True)  # no change: no new rev
    assert tabs.get(t["id"])["rev"] == rev + 1
    fake.state("bt_ffffffffffff", url="https://x.test/")  # an unknown tab is ignored
    fake.state(t["id"], bogus=1)


def test_wait_changed_answers_on_change_timeout_and_close(env):
    fake, prof = env
    t = tabs.open_tab(PID)
    tid, rev = t["id"], t["rev"]
    assert tabs.wait_changed(tid, rev - 1, 0)["rev"] == rev  # already different: at once
    assert tabs.wait_changed(tid, rev + 50, 0)["rev"] == rev  # a rev from before a restart: at once
    assert tabs.wait_changed(tid, rev, 0) is None             # nothing new, no wait: None
    out = {}
    th = threading.Thread(target=lambda: out.setdefault("t", tabs.wait_changed(tid, rev, 30)))
    th.start()
    fake.state(tid, title="changed")
    th.join(10)
    assert out["t"]["title"] == "changed" and out["t"]["rev"] == rev + 1
    errs = []

    def gone():
        try:
            tabs.wait_changed(tid, rev + 1, 30)
        except tabs.TabNotFound as e:
            errs.append(e)

    th = threading.Thread(target=gone)
    th.start()
    fake.state(tid, closed=True)
    th.join(10)
    assert len(errs) == 1


def test_driver_rules(env):
    fake, prof = env
    t = tabs.open_tab(PID, opener=AGENT)
    assert t["driver"] == "agent" and t["agent"] == AGENT and t["opener"] == AGENT
    held = tabs.take_over(t["id"])
    # The agent is kept while the user holds the tab, so the page can offer "Hand back" to it.
    assert held["driver"] == "user" and held["agent"] == AGENT and held["rev"] > t["rev"]
    with pytest.raises(tabs.TabDriverError, match="taken over"):
        tabs.begin_agent_action(t["id"], AGENT)
    back = tabs.hand_back(t["id"])
    assert back["driver"] == "agent" and back["agent"] == AGENT
    mine = tabs.open_tab(PID)  # no agent ever drove it: handing back leaves nobody driving
    tabs.take_over(mine["id"])
    assert tabs.hand_back(mine["id"])["driver"] == "none"
    other = {"kind": "expert", "id": "researcher"}
    tabs.begin_agent_action(t["id"], other)
    now = tabs.get(t["id"])
    assert now["driver"] == "agent" and now["agent"] == other
    rev = now["rev"]
    tabs.begin_agent_action(t["id"], other)  # same agent again: no change
    assert tabs.get(t["id"])["rev"] == rev
    with pytest.raises(tabs.TabError):
        tabs.begin_agent_action(t["id"], {"kind": "bot", "id": "x"})
    with pytest.raises(tabs.TabNotFound):
        tabs.take_over("bt_ffffffffffff")


def test_a_page_closing_itself_cleans_up_like_close(env):
    fake, prof = env
    t = tabs.open_tab(PID)
    fake.state(t["id"], closed=True)
    assert tabs.get(t["id"]) is None
    assert tabs.wait_background(10)
    assert prof.log == [("acquire", PID), ("release", PID)]
    assert fake.called("close") == []  # the view is gone already


def test_popup_opens_a_users_tab_in_the_same_profile_even_from_an_agents_tab(env):
    fake, prof = env
    t = tabs.open_tab(OTHER, "https://a.test/", opener=AGENT)
    fake.state(t["id"], popup_url="https://b.test/login")
    assert tabs.wait_background(10)
    pop = next(x for x in tabs.list_tabs() if x["id"] != t["id"])
    assert pop["profile"] == OTHER and pop["url"] == "https://b.test/login"
    # The engine reports only popups with a user gesture: the click was the user's, so the tab is too.
    assert pop["opener"] is None and pop["driver"] == "none" and pop["agent"] is None
    assert pop["source"] == t["id"] and pop["surfaced"] is False
    fake.state(t["id"], popup_url="javascript:alert(1)")  # refused: no tab
    fake.state(t["id"], popup_url="file:///etc/passwd")
    assert tabs.wait_background(10)
    assert len(tabs.list_tabs()) == 2


def test_records_survive_a_restart_and_reopen_at_their_last_url(env, tmp_path):
    fake, prof = env
    t = tabs.open_tab(PID, "https://a.test/")
    fake.state(t["id"], url="https://a.test/page", title="Page")
    tabs.take_over(t["id"])
    tabs.reset_for_tests()  # a restart: the records reload, no view exists
    prof.log.clear()        # and the profile counts (in memory) start again
    fresh = FakeHost()
    host.set_host(fresh)
    t2 = tabs.get(t["id"])
    assert t2["live"] is False and t2["url"] == "https://a.test/page" and t2["title"] == "Page"
    assert t2["driver"] == "none"
    with pytest.raises(HostUnavailable):
        tabs.back(t["id"])  # no view to go back in
    b = tabs.browser(t["id"])
    assert fresh.called("create") == [(t["id"], f"{tmp_path}/tab-{PID}", "https://a.test/page",
                                       f"{tmp_path}/downloads/{PID}")]
    assert tabs.get(t["id"])["live"] is True
    assert tabs.browser(t["id"]) is b and len(fresh.called("create")) == 1
    tabs.close_tab(t["id"])
    assert tabs.wait_background(10)
    assert prof.count(PID) == 0  # acquire / release paired across the restart


def test_a_stored_record_that_is_never_reopened_is_not_released(env):
    fake, prof = env
    t = tabs.open_tab(PID)
    tabs.reset_for_tests()
    prof.log.clear()
    tabs.close_tab(t["id"])
    assert tabs.wait_background(10)
    assert prof.log == []
    assert fake.called("close") == []


def test_navigate_and_history_go_to_the_host(env):
    fake, prof = env
    t = tabs.open_tab(PID)
    tabs.navigate(t["id"], "news.example")
    tabs.back(t["id"])
    tabs.forward(t["id"])
    tabs.reload(t["id"])
    tabs.stop(t["id"])
    assert fake.called("navigate") == [(t["id"], "https://news.example")]
    assert [n for n, _ in fake.calls if n in ("back", "forward", "reload", "stop")] == \
        ["back", "forward", "reload", "stop"]
    with pytest.raises(BadUrl):
        tabs.navigate(t["id"], "file:///etc/passwd")


def test_a_corrupt_tabs_file_reads_as_empty(env, tmp_path):
    p = tmp_path / "home" / "browser_tabs"
    p.mkdir(parents=True)
    (p / "tabs.json").write_text("{not json")
    assert tabs.list_tabs() == []
    (p / "tabs.json").write_text(json.dumps({"tabs": [
        {"id": "../x", "profile": PID}, {"id": "bt_0123456789ab", "profile": PID, "url": "file:///etc"}]}))
    tabs.reset_for_tests()
    rows = tabs.list_tabs()
    assert [r["id"] for r in rows] == ["bt_0123456789ab"] and rows[0]["url"] == "about:blank"


def test_the_null_host_explains_itself():
    h = host.NullHost()
    ok, reason = h.usable()
    assert ok is False and "desktop app" in reason
    with pytest.raises(HostUnavailable):
        h.send("bt_000000000000", "Page.enable", {}, lambda r, e: None)


# -- surfacing, the registry's revision, caps (review fixes) ---------------------


def test_an_agents_tab_is_claimed_by_exactly_one_window(env, tmp_path):
    fake, prof = env
    t = tabs.open_tab(PID, opener=AGENT)
    assert t["surfaced"] is False
    n = 8
    gate = threading.Barrier(n)
    results = []

    def claimer():
        gate.wait(10)
        results.append(tabs.claim(t["id"]))

    ths = [threading.Thread(target=claimer) for _ in range(n)]
    for th in ths:
        th.start()
    for th in ths:
        th.join(10)
    won = [r for r in results if r["claimed"]]
    assert len(results) == n and len(won) == 1
    assert won[0]["tab"]["surfaced"] is True and won[0]["tab"]["id"] == t["id"]
    assert all(r == {"claimed": False} for r in results if not r["claimed"])
    assert tabs.claim(tabs.open_tab(PID)["id"]) == {"claimed": False}  # the user's own: surfaced already
    tabs.reset_for_tests()
    assert tabs.get(t["id"])["surfaced"] is True  # stored
    with pytest.raises(tabs.TabNotFound):
        tabs.claim("bt_ffffffffffff")


def test_the_registry_revision_moves_on_any_change(env):
    fake, prof = env
    rev0, rows = tabs.list_since(None)
    assert rows == []
    assert tabs.list_since(rev0) is None
    t = tabs.open_tab(PID)
    rev1, rows = tabs.list_since(rev0)
    assert rev1 != rev0 and [r["id"] for r in rows] == [t["id"]]
    assert tabs.list_since(rev1) is None
    fake.state(t["id"], title="T")
    rev2, rows = tabs.list_since(rev1)
    assert rows[0]["title"] == "T"
    tabs.close_tab(t["id"])
    rev3, rows = tabs.list_since(rev2)
    assert rows == [] and tabs.registry_rev() == rev3


def test_the_tab_cap_counts_live_views_and_old_records_are_dropped(env, monkeypatch):
    fake, prof = env
    monkeypatch.setattr(tabs, "MAX_TABS", 2)
    monkeypatch.setattr(tabs, "MAX_RECORDS", 1)
    a = tabs.open_tab(PID)
    b = tabs.open_tab(PID)
    with pytest.raises(tabs.TabError, match="at most 2"):
        tabs.open_tab(PID)
    tabs.reset_for_tests()  # a restart: both records stay, neither is live
    host.set_host(fake)
    c = tabs.open_tab(PID)  # stored records are not views: they do not count
    ids = [x["id"] for x in tabs.list_tabs()]
    assert c["id"] in ids and b["id"] in ids and a["id"] not in ids  # the oldest record went


def test_a_view_closed_from_inside_create_is_not_returned(env):
    fake, prof = env

    class Refusing(FakeHost):
        def create(self, tab_id, cache_path, url, downloads_dir):
            super().create(tab_id, cache_path, url, downloads_dir)
            self.state(tab_id, closed=True)

    host.set_host(Refusing())
    with pytest.raises(HostUnavailable, match="could not open this tab"):
        tabs.open_tab(PID)
    assert tabs.list_tabs() == []
    assert tabs.wait_background(10)
    assert prof.count(PID) == 0


def test_a_profiles_records_go_with_it_and_a_stale_record_reads_closed(env):
    fake, prof = env
    a = tabs.open_tab(PID)
    b = tabs.open_tab(OTHER)
    tabs.close_tab(a["id"])
    a = tabs.open_tab(PID)
    assert tabs.forget_profile(PID) == 1
    assert [x["id"] for x in tabs.list_tabs()] == [b["id"]]
    assert fake.called("close")[-1] == (a["id"],)  # a live view is closed too
    # A record whose profile disappeared some other way: reopening it says closed, and it is forgotten.
    tabs.reset_for_tests()
    prof.known.discard(OTHER)
    with pytest.raises(tabs.TabNotFound, match="closed"):
        tabs.ensure_live(b["id"])
    assert tabs.get(b["id"]) is None


def test_a_slow_profile_does_not_hold_up_tabs_of_another(env):
    fake, prof = env
    gate, entered = threading.Event(), threading.Event()
    real = prof.acquire

    def acquire(pid):
        if pid == PID:
            entered.set()
            assert gate.wait(10)  # PID is being sealed (tar, openssl)
        return real(pid)

    prof.acquire = acquire
    slow = threading.Thread(target=lambda: tabs.open_tab(PID))
    slow.start()
    assert entered.wait(10)
    done = []
    fast = threading.Thread(target=lambda: done.append(tabs.open_tab(OTHER)))
    fast.start()
    fast.join(10)
    finished_while_held = list(done)  # read before the gate opens: afterwards the old lock would let it pass
    gate.set()
    slow.join(10)
    assert finished_while_held and finished_while_held[0]["profile"] == OTHER


def test_turning_the_feature_off_closes_every_live_view_and_keeps_records(env):
    fake, prof = env
    a = tabs.open_tab(PID)
    b = tabs.open_tab(OTHER)
    assert tabs.close_all_views() == 2
    assert sorted(x for (x,) in fake.called("close")) == sorted([a["id"], b["id"]])
    rows = {x["id"]: x for x in tabs.list_tabs()}
    assert rows[a["id"]]["live"] is False and rows[b["id"]]["live"] is False
    assert tabs.wait_background(10)
    assert prof.count(PID) == 0 and prof.count(OTHER) == 0
    tabs.ensure_live(a["id"])  # back on: it reopens
    assert tabs.get(a["id"])["live"] is True


def test_a_load_error_is_shown_until_the_engine_clears_it(env):
    fake, prof = env
    t = tabs.open_tab(PID)
    fake.state(t["id"], error="The site's address could not be found.")
    assert tabs.get(t["id"])["error"] == "The site's address could not be found."
    fake.state(t["id"], error="")
    assert tabs.get(t["id"])["error"] is None


def test_tabs_json_is_written_outside_the_registry_lock(env, monkeypatch):
    fake, prof = env
    t = tabs.open_tab(PID)
    entered, gate = threading.Event(), threading.Event()
    real = tabs.write_json_atomic

    def slow_write(path, data):
        entered.set()
        assert gate.wait(10)
        real(path, data)

    monkeypatch.setattr(tabs, "write_json_atomic", slow_write)
    writer = threading.Thread(target=lambda: fake.state(t["id"], url="https://slow.test/"))
    writer.start()
    assert entered.wait(10)
    got = []
    reader = threading.Thread(target=lambda: got.append((tabs.get(t["id"]), tabs.list_since(None))))
    reader.start()
    reader.join(10)
    read_while_writing = list(got)  # before the write is let go
    gate.set()
    writer.join(10)
    assert read_while_writing and read_while_writing[0][0]["url"] == "https://slow.test/"


def test_long_poll_listeners_are_bounded(env, monkeypatch):
    monkeypatch.setattr(tabs, "MAX_LISTENERS", 2)
    fns = [lambda: None, lambda: None, lambda: None]
    assert tabs.add_listener(fns[0]) and tabs.add_listener(fns[1])
    assert tabs.add_listener(fns[2]) is False
    tabs.remove_listener(fns[0])
    assert tabs.add_listener(fns[2]) is True


def test_a_refused_popup_logs_no_path_or_query(env, caplog):
    fake, prof = env
    t = tabs.open_tab(PID)
    with caplog.at_level("INFO", logger="fused_render.browser_tabs.tabs"):
        fake.state(t["id"], popup_url="http://127.0.0.1:1777/api/fs/raw?path=/secret-token")
        fake.state(t["id"], popup_url="http://evil.test:99999/login?token=secret-token")  # a bad port
        assert tabs.wait_background(10)
    assert "popup" in caplog.text and "secret-token" not in caplog.text and "/api/fs" not in caplog.text
    assert len(tabs.list_tabs()) == 1
