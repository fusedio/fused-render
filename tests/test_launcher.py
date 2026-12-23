"""The launcher: hotkey.py spec handling, launcher.py search/settings/registry,
GET /api/launcher and the launcher keys of PUT /api/prefs.

The AppKit half (launcher_panel.py, the Carbon half of hotkey.py) never
imports in CI; everything it acts on is pinned here.
"""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render import hotkey, launcher
from fused_render._view_url_codec import app_page_path, view_url_path
from fused_render.server import create_app

FUSED = {"X-Fused": "1"}


@pytest.fixture
def home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(home))
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    (tmp_path / "Fused").mkdir()
    monkeypatch.setattr(launcher, "native_hooks", {})
    launcher.invalidate()
    return home


def _app(tmp_path, name: str, title: str | None = None) -> str:
    folder = tmp_path / "Fused" / "local" / name
    folder.mkdir(parents=True)
    head = f"<title>{title}</title>" if title else ""
    (folder / "index.html").write_text(
        f'<!doctype html><html><head><meta name="fused-app">{head}</head><body></body></html>')
    return str(folder)


# ---- hotkey specs ------------------------------------------------------------


def test_parse_spec_default():
    keycode, flags, names, key = hotkey.parse_spec("alt+space")
    assert keycode == 0x31 and flags == hotkey.ALT and names == {"alt"} and key == "space"


def test_parse_spec_accepts_browser_codes_and_aliases():
    keycode, flags, names, key = hotkey.parse_spec("Option+Shift+KeyA")
    assert keycode == 0x00 and flags == hotkey.ALT | hotkey.SHIFT and key == "a"
    assert hotkey.parse_spec("cmd+Digit1")[3] == "1"
    assert hotkey.parse_spec("ctrl+F5")[0] == 0x60


@pytest.mark.parametrize("bad", ["", "space", "alt", "alt+", "hyper+space", "alt+nosuchkey", "+"])
def test_parse_spec_rejects(bad):
    with pytest.raises(hotkey.SpecError):
        hotkey.parse_spec(bad)


def test_canonical_orders_modifiers():
    assert hotkey.canonical("shift+cmd+alt+ctrl+KeyK") == "ctrl+alt+shift+cmd+k"
    assert hotkey.canonical("ALT+SPACE") == "alt+space"


def test_display():
    assert hotkey.display("alt+space") == "⌥Space"
    assert hotkey.display("cmd+shift+k") == "⇧⌘K"
    assert hotkey.display("ctrl+slash") == "⌃/"
    assert hotkey.display("garbage") == "garbage"


# ---- settings (prefs.json) ---------------------------------------------------


def test_settings_defaults(home):
    s = launcher.settings()
    assert s["hotkey"] == "alt+space" and s["display"] == "⌥Space"
    assert s["bound"] is None and "row_modifier" not in s


def test_settings_corrupt_values_read_as_defaults(home):
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps(
        {"launcher_hotkey": "nonsense"}))
    assert launcher.get_hotkey() == hotkey.DEFAULT_SPEC


# ---- search ------------------------------------------------------------------


def rows(*names, pinned=(), recent=()):
    return [{"path": f"/x/{n}", "name": n, "title": n, "pinned": n in pinned,
             "recent": n in recent} for n in names]


def test_empty_query_lists_recent_then_pinned_in_order():
    r = rows("A", "B", "C", "D", "E", pinned=("C", "A"), recent=("D", "A"))
    assert [x["name"] for x in launcher.search("", r)] == ["A", "C", "D"]
    assert [x["name"] for x in launcher.search("   ", r)] == ["A", "C", "D"]


def test_search_ranks_prefix_then_word_then_substring_then_subsequence():
    r = rows("Photos", "Screen Shot", "Amphetamine", "OpenSVG", "Nothing")
    got = [x["name"] for x in launcher.search("s", r)]
    assert got[0] == "Screen Shot"
    assert set(got) == {"Screen Shot", "Photos", "OpenSVG"}
    got = [x["name"] for x in launcher.search("os", r)]
    assert got == ["Photos"]  # a substring hit drops the letters-in-order one (D1667)
    assert [x["name"] for x in launcher.search("osg", r)] == ["OpenSVG"]  # no better hit: subsequence kept
    assert launcher.search("zz", r) == []


def test_search_letters_in_order_is_only_a_fallback():  # D1667: typing only narrows
    r = rows("Disk Cleaner", "Audio Share")
    assert [x["name"] for x in launcher.search("dis", r)] == ["Disk Cleaner"]
    assert [x["name"] for x in launcher.search("dsk", r)] == ["Disk Cleaner"]
    assert [x["name"] for x in launcher.search("ae", r)] == ["Disk Cleaner", "Audio Share"]


def test_palette_app_chip_empty_lists_every_app_recents_first(groups, monkeypatch):  # D1667
    monkeypatch.setattr(launcher, "recent_rows", lambda limit=9, with_opened_at=False: [
        {**_row("app", "x3", path="/p/x3"), "opened_at": 5.0}])
    monkeypatch.setattr(launcher, "registry", lambda running=frozenset(): [
        _row("canvas", "c", path="/p/c")] + [_row("app", f"x{i}", path=f"/p/x{i}") for i in range(30)])
    apps = groups.get("/api/launcher?view=palette&type=app").json()["recents"]["apps"]
    assert [r["name"] for r in apps][:3] == ["x3", "x0", "x1"]
    assert len(apps) == launcher.FILE_FILTER_RESULTS == 20
    assert [r["name"] for r in apps].count("x3") == 1


def test_search_is_case_insensitive_and_uses_title():
    r = [{"path": "/x/a", "name": "05_OpenWhisper", "title": "Open Whisper", "pinned": False}]
    assert launcher.search("WHISPER", r) == r
    assert launcher.search("open w", r) == r


def test_search_ties_keep_registry_order_and_limit():
    r = rows(*[f"App{i}" for i in range(12)])
    got = launcher.search("app", r)
    assert [x["name"] for x in got] == [f"App{i}" for i in range(launcher.MAX_RESULTS)]


# ---- registry ----------------------------------------------------------------


def test_registry_desk_first_newest_first_then_workspace(home, tmp_path):
    from fused_render import current_apps

    a = _app(tmp_path, "alpha", "Alpha One")
    b = _app(tmp_path, "beta")
    _app(tmp_path, "gamma", "Gamma")
    current_apps.add(a)
    current_apps.add(b)
    launcher.invalidate()
    reg = launcher.registry(running={b})
    paths = [r["path"] for r in reg]
    assert paths[:2] == [b, a]  # nothing opened yet: desk, newest-added first
    assert not reg[0]["recent"] and not reg[1]["recent"]
    assert reg[0]["pinned"] and reg[0]["running"] and reg[1]["pinned"] and not reg[1]["running"]
    # ⌘K opens an app on its entry page (D1595), not its app page.
    assert reg[1]["title"] == "Alpha One" and reg[1]["url"] == view_url_path(a + "/index.html")
    assert len(paths) == len(set(paths))
    gamma = [r for r in reg if r["name"] == "gamma"]
    assert gamma and not gamma[0]["pinned"] and gamma[0]["title"] == "Gamma"


def test_folder_row_opens_the_app_entry_page_else_its_app_page():
    row = launcher._folder_row(  # noqa: SLF001
        {"path": "/Users/me/Fused/app/my app", "entry": "/Users/me/Fused/app/my app/index.html"},
        pinned=False)
    assert row["url"] == "/explorer/view/Users/me/Fused/app/my%20app/index.html"
    assert row["path"] == "/Users/me/Fused/app/my app"  # the native pick still opens by path
    bare = launcher._folder_row({"path": "/Users/me/Fused/app/x"}, pinned=False)  # noqa: SLF001
    assert bare["url"] == app_page_path("/Users/me/Fused/app/x")
    # A UNC entry has no explorer URL: the app page, like the shell's rows.
    unc = launcher._folder_row(  # noqa: SLF001
        {"path": "/Users/me/Fused/app/y", "entry": "//server/share/y/index.html"}, pinned=False)
    assert unc["url"] == app_page_path("/Users/me/Fused/app/y")


# ---- routes ------------------------------------------------------------------


def _client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path / "Fused")))


def test_launcher_search_route(home, tmp_path):
    from fused_render import current_apps

    a = _app(tmp_path, "zeta", "Zeta")
    current_apps.add(a)
    launcher.invalidate()
    client = _client(tmp_path)
    body = client.get("/api/launcher").json()
    # Empty query: the list, then the two bottom rows — the shell home, then the Bots page.
    assert body["query"] == "" and [x["path"] for x in body["apps"]] == [a, "", ""]
    assert [(x["home"], x["kind"], x["url"]) for x in body["apps"][-2:]] == [
        (True, "home", "/"), (True, "bots", "/bots")]
    # A typed query ranks the bottom rows like any other row: "zet" matches neither.
    body = client.get("/api/launcher?q=zet").json()
    assert [x["name"] for x in body["apps"]] == ["zeta"]
    body = client.get("/api/launcher?q=fused").json()
    assert [x["name"] for x in body["apps"]] == ["Fused Render", "Fused Bot"]
    body = client.get("/api/launcher?q=bot").json()
    assert [x["name"] for x in body["apps"]] == ["Fused Bot"]
    body = client.get("/api/launcher?q=qqqq").json()
    assert body["apps"] == [] and body["bots"] == [] and body["tasks"] == []
    # The page is a Vite entry (shell-dist/launcher.html): served when built,
    # an explicit 503 when the frontend has not been built in this checkout.
    page = client.get("/launcher")
    assert page.status_code in (200, 503)
    if page.status_code == 503:
        assert "launcher page not built" in page.text


def test_prefs_launcher_keys(home, tmp_path):
    calls = []
    launcher.native_hooks.update({"rebind": calls.append, "hotkey_bound": lambda: True})
    client = _client(tmp_path)
    got = client.get("/api/prefs").json()["launcher"]
    assert got["hotkey"] == "alt+space" and got["bound"] is True
    r = client.put("/api/prefs", json={"launcher_hotkey": "cmd+shift+KeyL"}, headers=FUSED)
    assert r.status_code == 200
    assert r.json()["launcher"]["hotkey"] == "shift+cmd+l" and calls == ["shift+cmd+l"]
    r = client.put("/api/prefs", json={"launcher_hotkey": "KeyL"}, headers=FUSED)
    assert r.status_code == 400 and "modifier" in r.json()["error"]
    assert launcher.get_hotkey() == "shift+cmd+l"
    # the retired row modifier is no known preference: nothing stored, no rebind
    r = client.put("/api/prefs", json={"launcher_row_modifier": "cmd+alt"}, headers=FUSED)
    assert r.status_code == 400 and calls == ["shift+cmd+l"]
    # unguarded (no X-Fused header) is refused
    assert client.put("/api/prefs", json={"launcher_hotkey": "alt+space"}).status_code == 403
    stored = json.loads((home / "prefs.json").read_text())
    assert stored["launcher_hotkey"] == "shift+cmd+l" and "launcher_row_modifier" not in stored
    assert os.path.isfile(home / "prefs.json")


def test_prefs_search_hotkey(home, tmp_path):
    """The in-app search's key (SPEC §57): ⌘K by default on every platform,
    stored canonically, refused whole when malformed or ⇧-only, and never a
    launcher rebind (nothing binds it: the pages match it themselves)."""
    calls = []
    launcher.native_hooks.update({"rebind": calls.append})
    client = _client(tmp_path)
    assert client.get("/api/prefs").json()["search"] == {"hotkey": "cmd+k"}
    r = client.put("/api/prefs", json={"search_hotkey": "cmd+shift+KeyF"}, headers=FUSED)
    assert r.status_code == 200 and r.json()["search"]["hotkey"] == "shift+cmd+f"
    assert calls == []
    for bad in ("KeyK", "shift+KeyK", "cmd+nosuchkey"):
        r = client.put("/api/prefs", json={"search_hotkey": bad}, headers=FUSED)
        assert r.status_code == 400 and "'search_hotkey'" in r.json()["error"]
    assert launcher.get_search_hotkey() == "shift+cmd+f"
    assert client.put("/api/prefs", json={"search_hotkey": "cmd+k"}).status_code == 403
    stored = json.loads((home / "prefs.json").read_text())
    assert stored["search_hotkey"] == "shift+cmd+f" and "launcher_hotkey" not in stored
    # A hand-edited bad value reads as the default.
    (home / "prefs.json").write_text(json.dumps({**stored, "search_hotkey": "shift+k"}))
    assert launcher.get_search_hotkey() == "cmd+k"


@pytest.fixture
def holds(monkeypatch):
    """A fake clock and a clean hold set; no real expiry timer runs."""
    clock = [1000.0]
    monkeypatch.setattr(launcher, "_now", lambda: clock[0])
    monkeypatch.setattr(launcher, "_suspend_holders", {})
    monkeypatch.setattr(launcher, "_suspend_released", {})
    monkeypatch.setattr(launcher, "_reschedule_expiry", lambda now: None)
    return clock


def test_suspend_holds_release_only_when_the_last_goes(home, holds):
    """Two windows' in-app searches and the Preferences recorder each hold the
    launcher's shortcuts (SPEC §57): one closing never re-arms them under the
    others; the last one going binds them again."""
    calls = []
    launcher.native_hooks["suspend"] = calls.append
    assert launcher.suspend_hold("win-a", True) is True
    assert launcher.suspend_hold("win-b", True) is True
    assert launcher.suspend_hold(None, True) is True  # the recorder
    assert calls == [True]
    assert launcher.suspend_hold("win-a", False) is True
    assert launcher.suspend_hold(None, False) is True
    assert calls == [True]
    assert launcher.suspend_hold("win-b", False) is False
    assert calls == [True, False]
    # The recorder alone: today's on / off.
    launcher.suspend_hold(None, True)
    launcher.suspend_hold(None, False)
    assert calls == [True, False, True, False]
    # Letting go of a hold nobody took changes nothing.
    assert launcher.suspend_hold("never", False) is False
    assert calls == [True, False, True, False]


def test_suspend_hold_expires_unless_reasserted(home, holds):
    """A window that dies holding (no `pagehide`) lets go when its hold runs
    out, so ⌥Space is never dead for good; a re-assert keeps it; the
    recorder's hold never expires."""
    calls = []
    launcher.native_hooks["suspend"] = calls.append
    launcher.suspend_hold("win-a", True)
    holds[0] += launcher.SUSPEND_TTL_S - 1
    launcher.suspend_hold("win-a", True)  # re-asserted
    holds[0] += launcher.SUSPEND_TTL_S - 1
    launcher.expire_suspend_holds()
    assert calls == [True]
    holds[0] += 2
    launcher.expire_suspend_holds()
    assert calls == [True, False]
    launcher.suspend_hold(None, True)
    holds[0] += 10 * launcher.SUSPEND_TTL_S
    launcher.expire_suspend_holds()
    assert calls == [True, False, True]


def test_a_reassert_after_the_give_back_takes_nothing(home, holds):
    """A page going away sends its give-back at once, so a re-assert still on
    the wire can land after it: it must not take the hold again (nobody is
    left to release it). The recorder's unnamed hold may always be retaken."""
    calls = []
    launcher.native_hooks["suspend"] = calls.append
    launcher.suspend_hold("win-a", True)
    assert launcher.suspend_hold("win-a", False) is False
    assert launcher.suspend_hold("win-a", True) is False  # the late re-assert
    assert calls == [True, False]
    assert launcher.suspend_hold("win-b", True) is True  # another opening is its own name
    launcher.suspend_hold("win-b", False)
    launcher.suspend_hold(None, True)
    launcher.suspend_hold(None, False)
    assert launcher.suspend_hold(None, True) is True
    launcher.suspend_hold(None, False)
    holds[0] += launcher.SUSPEND_TTL_S + 1  # the refusal is forgotten with the hold's own lifetime
    launcher.expire_suspend_holds()
    assert "win-a" not in launcher._suspend_released


def test_suspend_native_calls_follow_the_hold_order(home, holds):
    """Two requests on two threads: the native side hears on/off in the order
    the holds changed, so its last word is always "a hold stands" (here: none).
    The hook stalls the first call until the second thread has finished — or,
    with the calls serialised as they must be, until its bounded wait runs out."""
    import threading

    calls = []
    in_hook = threading.Event()
    other_done = threading.Event()

    def hook(on):
        if on and not calls:
            in_hook.set()
            other_done.wait(0.5)
        calls.append(on)

    launcher.native_hooks["suspend"] = hook
    first = threading.Thread(target=launcher.suspend_hold, args=("win-a", True))
    first.start()
    assert in_hook.wait(5)

    def release():
        launcher.suspend_hold("win-a", False)
        other_done.set()

    second = threading.Thread(target=release)
    second.start()
    first.join(5)
    second.join(5)
    assert calls == [True, False]
    assert calls[-1] is bool(launcher._suspend_holders)


def test_suspend_route_takes_a_holder(home, tmp_path, holds):
    calls = []
    launcher.native_hooks["suspend"] = calls.append
    client = _client(tmp_path)
    r = client.post("/api/launcher/suspend", json={"on": True, "holder": "w1"}, headers=FUSED)
    assert r.json() == {"ok": True, "suspended": True}
    r = client.post("/api/launcher/suspend", json={"on": True}, headers=FUSED)  # the recorder, unchanged
    r = client.post("/api/launcher/suspend", json={"on": False}, headers=FUSED)
    assert r.json()["suspended"] is True and calls == [True]
    r = client.post("/api/launcher/suspend", json={"on": False, "holder": "w1"}, headers=FUSED)
    assert r.json()["suspended"] is False and calls == [True, False]
    for bad in ({"on": True, "holder": 3}, {"on": True, "holder": ""}):
        assert client.post("/api/launcher/suspend", json=bad, headers=FUSED).status_code == 400


def test_search_recorder_keys_mirror_the_server():
    """The Settings recorder refuses what a save would (SPEC §57): its key list
    (search-key.ts `SEARCH_KEY_NAMES`) is exactly `hotkey.KEYCODES`."""
    import re

    from fused_render import hotkey

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    src = open(os.path.join(root, "frontend", "src", "platform", "lib", "search-key.ts"), encoding="utf-8").read()
    body = re.search(r"SEARCH_KEY_NAMES: readonly string\[\] = \[(.*?)\];", src, re.S)
    assert body, "SEARCH_KEY_NAMES not found in search-key.ts"
    names = re.findall(r'"([^"]+)"', body.group(1))
    assert len(names) == len(set(names))
    assert set(names) == set(hotkey.KEYCODES)


# ---- bot rows ----------------------------------------------------------------


def _bot(bid, name, *, pinned=False, updated=0.0, status="idle"):
    return {"kind": "bot", "id": bid, "name": name, "face": {"emoji": "x"}, "status": status,
            "running": status != "idle", "updated": updated, "pinned": pinned}


def test_bot_registry_orders_pinned_then_recent_and_is_search_only(home, monkeypatch):
    from fused_render import dock

    monkeypatch.setattr(dock, "_bot_rows", lambda: [
        _bot("old", "Old", updated=1), _bot("zed", "zed", pinned=True),
        _bot("new", "New", updated=9, status="busy"), _bot("alp", "Alpha", pinned=True)])
    reg = launcher._bot_registry()
    assert [r["id"] for r in reg] == ["alp", "zed", "new", "old"]  # pinned by name casefold, then updated desc
    # Found by typing only: neither flag set, so the empty query never lists them.
    assert not any(r["pinned"] or r["recent"] for r in reg)
    new = reg[2]
    assert new["kind"] == "bot" and new["path"] == "new" and new["url"] == "/bots/new"
    assert new["name"] == new["title"] == "New" and new["icon"] is None
    assert new["face"] == {"emoji": "x"} and new["status"] == "busy" and new["running"] is True


def test_bot_results_are_their_own_group_with_the_experts(home, monkeypatch):
    """Bots and experts are the reply's `bots`, typed only, and never take
    an app's place in `results`."""
    from types import SimpleNamespace

    from fused_render import dock
    from fused_render.experts import store as experts_store

    monkeypatch.setattr(dock, "_bot_rows", lambda: [_bot("b1", "Data bot")])
    monkeypatch.setattr(experts_store, "all", lambda: [
        SimpleNamespace(id="e1", name="Data", face=None)])
    assert launcher.bot_results("") == []
    got = launcher.bot_results("data")
    assert [(r["id"], r.get("expert", False)) for r in got] == [("b1", False), ("e1", True)]
    assert got[1]["url"] == "/bots/e1" and got[1]["face"] == {} and got[1]["kind"] == "bot"
    assert not any(r.get("kind") == "bot" for r in launcher.results("data"))

    def boom():
        raise RuntimeError("bots store gone")

    monkeypatch.setattr(dock, "_bot_rows", boom)
    assert [r["id"] for r in launcher.bot_results("data")] == ["e1"]


# ---- task rows ---------------------------------------------------------------


def _task(key, title, *, tid="", status="done", at=0.0, kind=None):
    row = {"key": key, "title": title, "task_id": tid, "status": status, "last_active": at,
           "session_id": "s-" + key, "target": "/t", "project": "/p", "entry": "", "canvas": None}
    if kind:
        row["kind"] = kind
    return row


def test_task_results_match_title_and_number_open_first():
    rows = [
        _task("a", "Fix the launcher search", tid="TASK-001", at=1),
        _task("b", "Launcher: add tasks", tid="TASK-002", status="archived", at=9),
        _task("c", "Unrelated", tid="TASK-003", at=5),
        _task("d", "launcher draft", kind="draft"),
        _task("e", "Search launcher rows", tid="TASK-004", at=3),
    ]
    assert launcher.task_results("", rows) == []
    # Open before closed; then match quality (prefix 0 < word 10); then newest.
    assert [r["path"] for r in launcher.task_results("launcher", rows)] == ["e", "a", "b"]
    # The number finds it; a letters-in-order match does not ("lnchr" is only a subsequence).
    assert [r["path"] for r in launcher.task_results("task-003", rows)] == ["c"]
    assert launcher.task_results("lnchr", rows) == []
    # Letters alone never match by number: every id reads "TASK-…".
    assert launcher.task_results("sk-", rows) == []
    row = launcher.task_results("unrelated", rows)[0]
    assert row["kind"] == "task" and row["id"] == "TASK-003" and row["url"] == "/tasks?peek=c"
    assert row["name"] == row["title"] == "Unrelated" and row["status"] == "done"
    assert row["task"]["session_id"] == "s-c" and row["task"]["key"] == "c"
    assert len(launcher.task_results("t", [_task(str(i), "t") for i in range(9)])) == launcher.TASK_RESULTS


def test_task_results_match_web_chat_profile_and_site():
    """A chat started on a web tab (D1742) is found by its browser profile's
    name and by the sites it went to, a step under a title match."""
    web = _task("w", "Compare breeds", tid="TASK-010", at=1)
    web["web"] = {"profile": "bp_0123456789ab", "profile_name": "Work", "profile_colour": "green",
                  "site": "en.wikipedia.org", "last_url": "https://search.yahoo.com/",
                  "sites": ["en.wikipedia.org", "search.yahoo.com"]}
    titled = _task("t", "Work log", tid="TASK-011", at=0)
    rows = [web, titled, _task("x", "Unrelated", tid="TASK-012")]
    assert [r["path"] for r in launcher.task_results("work", rows)] == ["t", "w"]
    assert [r["path"] for r in launcher.task_results("wikipedia", rows)] == ["w"]
    assert [r["path"] for r in launcher.task_results("yahoo", rows)] == ["w"]
    assert launcher.task_results("personal", rows) == []
    # A row with no web facts (or a malformed one) is matched by title alone.
    rows[2]["web"] = "nonsense"
    assert launcher.task_results("nonsense", rows) == []


def test_task_page_for():
    assert launcher.task_page_for("pending:a/b") == "/tasks?peek=pending%3Aa%2Fb"
    assert launcher.task_page_for("") is None


def test_launcher_shown_route(home, tmp_path):
    """GET /api/launcher/shown: the rail's Search door's open state. False
    with no panel, the hook's answer with one, false if the hook raises."""
    client = _client(tmp_path)
    assert client.get("/api/launcher/shown").json() == {"shown": False}
    launcher.native_hooks["is_shown"] = lambda: True
    assert client.get("/api/launcher/shown").json() == {"shown": True}

    def boom():
        raise RuntimeError("panel gone")

    launcher.native_hooks["is_shown"] = boom
    assert client.get("/api/launcher/shown").json() == {"shown": False}


def test_launcher_show_route(home, tmp_path):
    """POST /api/launcher/show: the Claude rail's Search door. 404 with no
    panel in this process; with one, the hook is called (it hops to the
    main thread itself); the X-Fused guard holds."""
    client = _client(tmp_path)
    assert client.post("/api/launcher/show", headers=FUSED).status_code == 404
    assert client.get("/api/config").json()["launcher_available"] is False

    shown = []
    launcher.native_hooks["show"] = lambda anchor=None: shown.append(anchor)
    assert client.get("/api/config").json()["launcher_available"] is True
    assert client.post("/api/launcher/show").status_code in (400, 403)
    assert shown == []
    r = client.post("/api/launcher/show", headers=FUSED)
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert shown == [None]

    # The rail's anchor reaches the hook; junk is no anchor.
    r = client.post("/api/launcher/show", json={"anchor": {"left": 1180.5, "top": 12}}, headers=FUSED)
    assert r.status_code == 200
    assert shown[-1] == {"left": 1180.5, "top": 12.0}
    client.post("/api/launcher/show", json={"anchor": {"left": "x", "top": 12}}, headers=FUSED)
    assert shown[-1] is None
    client.post("/api/launcher/show", json={"anchor": [1, 2]}, headers=FUSED)
    assert shown[-1] is None
    before = len(shown)
    r = client.post("/api/launcher/show", json={"anchor": {"left": 10**400, "top": 12}}, headers=FUSED)
    assert r.status_code == 200 and len(shown) == before + 1 and shown[-1] is None
    before = len(shown)
    r = client.post("/api/launcher/show", json={"anchor": {"left": True, "top": 12}}, headers=FUSED)
    assert r.status_code == 200 and len(shown) == before + 1 and shown[-1] is None


def test_beside_frame_stands_like_window_a():
    """The panel's right edge a gap left of the rail, its top level with the
    door; clamped to the screen's visible frame (y-up)."""
    vis = (0.0, 0.0, 1920.0, 1055.0)
    # Rail's left edge at x=1870, door's top at y=1000 (screen, y-up).
    x, y = launcher.beside_frame(1870, 1000, 680, 74, vis)
    assert (x, y) == (1870 - 8 - 680, 1000 - 74)
    # Taller: the top stays, it grows down.
    assert launcher.beside_frame(1870, 1000, 680, 500, vis) == (1182, 500)
    # A narrow window near the screen's left: never off the left edge.
    assert launcher.beside_frame(300, 1000, 680, 74, vis)[0] == 0
    # Taller than the room under the door: pushed up to fit.
    assert launcher.beside_frame(1870, 60, 680, 700, vis) == (1182, 0)
    # A door above the visible frame (a second screen's numbers): the top clamps.
    assert launcher.beside_frame(1870, 2000, 680, 74, vis) == (1182, 1055 - 74)


def test_launcher_route_answers_tasks_and_survives_a_broken_listing(home, tmp_path, monkeypatch):
    from fused_render.server.routers import tasks as tasks_router

    client = _client(tmp_path)
    monkeypatch.setattr(tasks_router, "launcher_task_rows", lambda: [_task("k1", "Zebra stripes", tid="TASK-009")])
    body = client.get("/api/launcher?q=zebra").json()
    assert [(t["kind"], t["path"]) for t in body["tasks"]] == [("task", "k1")]
    assert client.get("/api/launcher").json()["tasks"] == []

    def boom():
        raise RuntimeError("listing gone")

    monkeypatch.setattr(tasks_router, "launcher_task_rows", boom)
    assert client.get("/api/launcher?q=zebra").json()["tasks"] == []


# ---- type filters and the palette --------------------------------------------


def _row(kind, name, **extra):
    return {"kind": kind, "name": name, "title": name, "path": "/p/" + name, "url": "/u",
            "pinned": False, "recent": False, "running": False, "icon": None, **extra}


def test_default_reply_is_unchanged_by_the_new_params(home, tmp_path):
    client = _client(tmp_path)
    for url in ("/api/launcher", "/api/launcher?q=zet", "/api/launcher?q=zet&type=nope"):
        body = client.get(url).json()
        assert set(body) == {"query", "apps", "bots", "tasks", "files", "files_reason", "remote"}
    # An empty query with a valid type searches nothing at all.
    body = client.get("/api/launcher?type=file").json()
    assert body["apps"] == body["files"] == body["bots"] == body["tasks"] == body["remote"] == []


@pytest.fixture
def groups(home, tmp_path, monkeypatch):
    """Every group answers with one recognisable row, so a `type` shows which ran."""
    from fused_render.server.routers import tasks as tasks_router

    monkeypatch.setattr(launcher, "results", lambda q, running=frozenset(): [
        _row("app", "A"), _row("appfile", "AF"), _row("canvas", "C"), _row("new-canvas", "N"),
        _row("home", "H", home=True)])
    monkeypatch.setattr(launcher, "registry", lambda running=frozenset(): [
        _row("app", "cat-app"), _row("appfile", "cat-file"), _row("canvas", "cat-one"),
        _row("canvas", "cat-two")])
    monkeypatch.setattr(launcher, "home_rows", lambda: [_row("home", "cat-home", home=True)])
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: True)
    monkeypatch.setattr(launcher, "bot_results", lambda q, limit=4: [_row("bot", "B")])
    monkeypatch.setattr(launcher, "file_results", lambda q, limit=6, exclude=(), total=False,
                        sizes=False: {"files": [_row("file", "F")], "reason": ""})
    monkeypatch.setattr(launcher, "remote_results", lambda q, limit=4: [_row("s3", "S")])
    monkeypatch.setattr(tasks_router, "launcher_task_rows", lambda: [_task("k1", "cat task")])
    return _client(tmp_path)


def _kinds(body):
    return {k: [r["kind"] for r in body[k]] for k in ("apps", "bots", "tasks", "files", "remote")}


def test_each_type_runs_only_its_group(groups):
    only = lambda **kw: {**{k: [] for k in ("apps", "bots", "tasks", "files", "remote")}, **kw}  # noqa: E731
    got = _kinds(groups.get("/api/launcher?q=cat&type=app").json())
    assert got == only(apps=["app", "appfile", "home"])  # no canvas, no new-canvas
    got = _kinds(groups.get("/api/launcher?q=cat&type=canvas").json())
    assert got == only(apps=["canvas", "canvas"])  # from the canvas-only registry
    assert _kinds(groups.get("/api/launcher?q=cat&type=task").json()) == only(tasks=["task"])
    assert _kinds(groups.get("/api/launcher?q=cat&type=bot").json()) == only(bots=["bot"])
    assert _kinds(groups.get("/api/launcher?q=cat&type=s3").json()) == only(remote=["s3"])
    body = groups.get("/api/launcher?q=cat&type=file").json()
    assert _kinds(body) == only(files=["file"])
    # An unknown type is no type: every group answers.
    got = _kinds(groups.get("/api/launcher?q=cat&type=zzz").json())
    assert got["bots"] == ["bot"] and got["remote"] == ["s3"] and got["files"] == ["file"]


def test_canvas_type_is_empty_with_canvases_off_and_new_canvas_leads(groups, monkeypatch):
    monkeypatch.setattr(launcher, "new_canvas_row", lambda q: _row("new-canvas", "Create"))
    got = groups.get("/api/launcher?q=cat&type=canvas").json()["apps"]
    assert [r["kind"] for r in got] == ["new-canvas", "canvas", "canvas"]
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: False)
    assert groups.get("/api/launcher?q=cat&type=canvas").json()["apps"] == []


def _fake_rank(monkeypatch, n, *, base="/h", truncated=None):
    from fused_render.index import config as index_config
    from fused_render.server.routers import index as index_router

    seen = {}

    def rank_body(cfg, root, q, limit=0, **kw):
        seen["limit"] = limit
        return {"base": base, "truncated": (n > limit) if truncated is None else truncated,
                "hits": [{"rel": f"f{i}.txt", "is_dir": False, "size": 1000 + i}
                         for i in range(min(n, limit))]}

    monkeypatch.setattr(index_config, "load_config", lambda: None)
    monkeypatch.setattr(index_router, "_rank_body", rank_body)
    return seen


def test_file_results_total_caps_rows_and_counts_the_fetch(monkeypatch):
    seen = _fake_rank(monkeypatch, 500)
    out = launcher.file_results("f", limit=launcher.FILE_FILTER_RESULTS, total=True, sizes=True)
    assert seen["limit"] == launcher.RANK_FETCH == 200
    assert len(out["files"]) == launcher.FILE_FILTER_RESULTS == 20
    assert out["total"] == 200 and out["more"] is True
    assert out["files"][0]["size"] == 1000
    out = launcher.file_results("f", limit=20, total=True)
    assert "size" not in out["files"][0]
    _fake_rank(monkeypatch, 7)
    out = launcher.file_results("f", limit=20, total=True)
    assert (len(out["files"]), out["total"], out["more"]) == (7, 7, False)
    # `more` is the index's truncation flag, not "the fetch filled up".
    _fake_rank(monkeypatch, launcher.RANK_FETCH, truncated=False)
    out = launcher.file_results("f", limit=20, total=True)
    assert out["total"] == launcher.RANK_FETCH and out["more"] is False
    _fake_rank(monkeypatch, launcher.RANK_FETCH, truncated=True)
    assert launcher.file_results("f", limit=20, total=True)["more"] is True
    # Without `total` the reply is what it always was.
    assert set(launcher.file_results("f")) == {"files", "reason"}


def test_file_type_reply_reports_the_count(home, tmp_path, monkeypatch):
    _fake_rank(monkeypatch, 500)
    body = _client(tmp_path).get("/api/launcher?q=f&type=file").json()
    assert len(body["files"]) == 20 and body["files_total"] == 200 and body["files_more"] is True


def test_file_type_reply_for_a_pasted_path_counts_one(home, tmp_path):
    f = tmp_path / "pasted.txt"
    f.write_text("x")
    body = _client(tmp_path).get("/api/launcher", params={"q": str(f), "type": "file"}).json()
    assert [r["path"] for r in body["files"]] == [str(f)]
    assert body["files_total"] == 1 and body["files_more"] is False


def _clone(root, env, name, mtime):
    d = root / env / name
    d.mkdir(parents=True)
    os.utime(d, (mtime, mtime))
    return (env, name, str(d))


def test_palette_recents_cap_order_and_opened_at(home, tmp_path, monkeypatch):
    from fused_render import canvases
    from fused_render.server.routers import apps as apps_router

    apps = []
    for i in range(6):
        d = tmp_path / f"app{i}"
        d.mkdir()
        apps.append({"path": str(d), "name": f"app{i}", "opened_at": 1000.0 - i})
    monkeypatch.setattr(apps_router, "recent_apps", lambda limit: apps[:limit])
    files = []
    for i in range(6):
        f = tmp_path / f"f{i}.txt"
        f.write_text("x")
        files.append(f)
    gone = tmp_path / "gone.txt"
    entries = [{"url": view_url_path(str(gone)), "openedAt": "2026-01-01T00:00:09+00:00"}]
    entries += [{"url": view_url_path(str(f)), "openedAt": f"2026-01-01T00:00:0{5 - i}+00:00"}
                for i, f in enumerate(files)]
    (home).mkdir(parents=True, exist_ok=True)
    (home / "recents.json").write_text(json.dumps({"entries": entries}))
    clones = [_clone(tmp_path / "cl", "prod", f"c{i}", 100 + i) for i in range(6)]
    monkeypatch.setattr(canvases, "cloned_canvases", lambda: clones)
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: True)

    body = _client(tmp_path).get("/api/launcher?view=palette").json()
    rec = body["recents"]
    assert [r["name"] for r in rec["apps"]] == ["app0", "app1", "app2", "app3"]
    assert [r["opened_at"] for r in rec["apps"]] == [1000.0, 999.0, 998.0, 997.0]
    # The vanished file is skipped; the rest keep the store's newest-first order.
    assert [r["name"] for r in rec["files"]] == ["f0.txt", "f1.txt", "f2.txt", "f3.txt"]
    assert all(isinstance(r["opened_at"], float) for r in rec["files"])
    assert rec["files"][0]["opened_at"] > rec["files"][1]["opened_at"]
    assert [r["name"] for r in rec["canvases"]] == ["c5", "c4", "c3", "c2"]
    assert all(r["opened_at"] is None for r in rec["canvases"])
    # Without view=palette the reply has no recents.
    assert "recents" not in _client(tmp_path).get("/api/launcher").json()

    monkeypatch.setattr(launcher, "_canvases_offered", lambda: False)
    assert _client(tmp_path).get("/api/launcher?view=palette").json()["recents"]["canvases"] == []


def test_palette_recent_folder_is_a_folder_row(home, tmp_path, monkeypatch):
    from fused_render.server.routers import apps as apps_router

    from fused_render.shell import recents

    monkeypatch.setattr(apps_router, "recent_apps", lambda limit: [])
    _fake_home(tmp_path, monkeypatch)
    # The store is files-only today (D22) and drops a folder at its own existence check;
    # let it through so the row's kind is what is under test.
    monkeypatch.setattr(recents, "_local_exists", os.path.exists)
    d = tmp_path / "plain_dir"
    d.mkdir()
    f = tmp_path / "a.txt"
    f.write_text("x")
    entries = [{"url": view_url_path(str(p)), "openedAt": "2026-01-01T00:00:09+00:00"} for p in (d, f)]
    home.mkdir(parents=True, exist_ok=True)
    (home / "recents.json").write_text(json.dumps({"entries": entries}))
    files = launcher.palette_recents()["files"]
    assert [(r["name"], r["kind"]) for r in files] == [("plain_dir", "folder"), ("a.txt", "file")]


def test_palette_recents_survive_broken_stores(home, monkeypatch):
    from fused_render.shell import recents

    def boom(*a, **k):
        raise RuntimeError("store gone")

    monkeypatch.setattr(recents, "_read", boom)
    monkeypatch.setattr(launcher, "recent_rows", boom)
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: False)
    assert launcher.palette_recents() == {"canvases": [], "files": [], "apps": [], "tasks": []}


def _fake_home(tmp_path, monkeypatch, *names):
    h = tmp_path / "userhome"
    h.mkdir()
    for n in names:
        (h / n).mkdir()
    monkeypatch.setenv("HOME", str(h))
    monkeypatch.setenv("USERPROFILE", str(h))
    return h


def test_palette_recents_tasks_pass_through_capped(home, tmp_path, monkeypatch):
    _fake_home(tmp_path, monkeypatch)
    rows = [_row("task", f"t{i}") for i in range(7)]
    assert [r["name"] for r in launcher.palette_recents(tasks=rows)["tasks"]] == ["t0", "t1", "t2", "t3"]
    assert launcher.palette_recents(limit=2, tasks=rows)["tasks"] == rows[:2]
    assert launcher.palette_recents()["tasks"] == []


def test_palette_empty_reply_lists_recent_tasks_newest_first(groups, monkeypatch):
    from fused_render.server.routers import tasks as tasks_router

    listing = [_task(f"k{i}", f"task {i}", tid=f"TASK-00{i}", at=float(i * 10)) for i in range(6)]
    listing.append(_task("kd", "a draft", at=999.0, kind="draft"))
    listing.append(_task("kz", "never ran", at=0.0))
    monkeypatch.setattr(tasks_router, "launcher_task_rows", lambda: listing)
    rec = groups.get("/api/launcher?view=palette").json()["recents"]
    assert [r["name"] for r in rec["tasks"]] == ["task 5", "task 4", "task 3", "task 2"]
    assert all(r["kind"] == "task" and r["url"].startswith("/tasks?peek=") for r in rec["tasks"])
    assert rec["tasks"][0]["id"] == "TASK-005" and rec["tasks"][0]["task"]["key"] == "k5"

    def boom():
        raise RuntimeError("listing gone")

    monkeypatch.setattr(tasks_router, "launcher_task_rows", boom)
    assert groups.get("/api/launcher?view=palette").json()["recents"]["tasks"] == []


def test_palette_chip_with_empty_query_lists_that_types_recents(groups, monkeypatch):
    from fused_render.server.routers import tasks as tasks_router

    listing = [_task(f"k{i}", f"task {i}", tid=f"TASK-0{i:02d}", at=float(i * 10)) for i in range(12)]
    monkeypatch.setattr(tasks_router, "launcher_task_rows", lambda: listing)
    rec = groups.get("/api/launcher?view=palette&type=task").json()["recents"]
    assert [r["name"] for r in rec["tasks"]] == [f"task {i}" for i in range(11, 2, -1)]
    assert len(rec["tasks"]) == launcher.PALETTE_FILTER_RECENTS == 9
    assert rec["apps"] == rec["files"] == rec["canvases"] == []

    calls = []
    monkeypatch.setattr(tasks_router, "launcher_task_rows", lambda: calls.append(1) or [])
    body = groups.get("/api/launcher?view=palette&type=app").json()
    assert set(body["recents"]) == {"apps", "canvases", "files", "tasks"}
    assert body["recents"]["tasks"] == body["recents"]["files"] == body["recents"]["canvases"] == []
    assert body["apps"] == []
    assert calls == []  # tasks are not read for an app chip


def test_palette_bot_chip_with_empty_query_lists_bots(groups, monkeypatch):
    monkeypatch.setattr(launcher, "_bot_registry", lambda: [_row("bot", f"B{i}") for i in range(8)])
    body = groups.get("/api/launcher?view=palette&type=bot").json()
    assert [r["name"] for r in body["bots"]] == [f"B{i}" for i in range(8)]  # the whole type (D1667)
    assert "recents" not in body
    assert groups.get("/api/launcher?type=bot").json()["bots"] == []  # not the palette
    assert groups.get("/api/launcher?view=palette&type=s3").json()["remote"] == []


def test_palette_app_chip_falls_back_only_without_recents(groups, monkeypatch):
    monkeypatch.setattr(launcher, "recent_rows", lambda limit=9, with_opened_at=False: [])
    monkeypatch.setattr(launcher, "desk_rows", lambda: [
        _row("app", "d1", path="/p/d1"), _row("canvas", "dc", path="/p/dc"), _row("app", "cat-app", path="/p/cat-app")])
    monkeypatch.setattr(launcher, "registry", lambda running=frozenset(): [
        _row("app", "cat-app", path="/p/cat-app"), _row("appfile", "af", path="/p/af"),
        _row("canvas", "c", path="/p/c")] + [_row("app", f"x{i}", path=f"/p/x{i}") for i in range(8)])
    apps = groups.get("/api/launcher?view=palette&type=app").json()["recents"]["apps"]
    assert [r["name"] for r in apps] == ["cat-app", "af"] + [f"x{i}" for i in range(8)]  # the whole type (D1667)
    assert all(r["opened_at"] is None for r in apps)
    monkeypatch.setattr(launcher, "recent_rows", lambda limit=9, with_opened_at=False: [_row("app", "rec")])
    apps = groups.get("/api/launcher?view=palette&type=app").json()["recents"]["apps"]
    assert [r["name"] for r in apps][0] == "rec"  # recents lead, the rest follow
    # The unfiltered empty state stays history-only.
    monkeypatch.setattr(launcher, "recent_rows", lambda limit=9, with_opened_at=False: [])
    assert groups.get("/api/launcher?view=palette").json()["recents"]["apps"] == []


def test_palette_file_chip_falls_back_to_existing_home_folders(groups, tmp_path, monkeypatch):
    h = _fake_home(tmp_path, monkeypatch, "Documents")
    monkeypatch.setattr(launcher, "_recent_file_rows", lambda limit: [])
    files = groups.get("/api/launcher?view=palette&type=file").json()["recents"]["files"]
    names = [r["name"] for r in files]
    assert names == [n for n in ("Desktop", "Documents", "Downloads") if (h / n).is_dir()]
    assert "Documents" in names and all(r["kind"] == "folder" and r["opened_at"] is None for r in files)


def test_palette_typed_reply_carries_the_mixed_list(groups):
    body = groups.get("/api/launcher?q=cat&view=palette").json()
    assert len(body["mixed"]) <= launcher.MAX_RESULTS
    assert {"app", "file", "bot", "s3"} <= {r["kind"] for r in body["mixed"]}
    assert all("size" in r for r in body["mixed"] if r["kind"] in ("file", "folder"))
    assert "mixed" not in groups.get("/api/launcher?q=cat").json()


def test_palette_searches_tasks(groups):
    body = groups.get("/api/launcher?q=cat&view=palette").json()
    assert [r["kind"] for r in body["tasks"]] == ["task"]
    assert "task" in {r["kind"] for r in body["mixed"]}
    typed = groups.get("/api/launcher?q=cat&view=palette&type=task")
    assert typed.status_code == 200
    assert [r["name"] for r in typed.json()["tasks"]] == ["cat task"]


def test_task_type_without_palette_still_returns_the_task(groups):
    body = groups.get("/api/launcher?q=cat&type=task").json()
    assert [r["kind"] for r in body["tasks"]] == ["task"]
    body = groups.get("/api/launcher?q=cat").json()
    assert [r["kind"] for r in body["tasks"]] == ["task"]


def test_mixed_rank_orders_by_score_group_and_recency():
    now = 1_000_000.0
    app = _row("app", "report")
    f_name = _row("file", "report.txt")
    f_path = _row("file", "notes.txt", path="/reports/notes.txt")
    # Equal prefix match: the app (-5) beats the file; a path-only file match is last.
    got = launcher.mixed_rank("report", {"apps": [app], "files": [f_path, f_name]}, now=now)
    assert [r["name"] for r in got] == ["report", "report.txt", "notes.txt"]
    # A name match beats a path-only match even if the index listed the path hit first.
    assert launcher.mixed_rank("report", {"files": [f_path, f_name]}, now=now)[0] is f_name
    # Recency lifts 3 points: a substring file opened an hour ago passes a word-start file.
    a = _row("file", "my-report.txt")      # word start -> 10
    b = _row("file", "xreport.txt", opened_at=now - 3600)  # substring 20 - 3 = 17
    c = _row("file", "xxreport.txt", opened_at=now - 3 * 86400)  # 20
    assert launcher.mixed_rank("report", {"files": [c, b, a]}, now=now) == [a, b, c]
    r = _row("bot", "zzreport", recent=True)
    plain = _row("bot", "yyreport")
    assert launcher.mixed_rank("report", {"bots": [plain, r]}, now=now) == [r, plain]
    # A group's own match that _score rejects (a task found by number) scores 25.
    task = _row("task", "Unrelated")
    far = _row("file", "elsewhere")  # 40
    assert launcher.mixed_rank("task-1", {"tasks": [task], "files": [far]}, now=now) == [task, far]


def test_mixed_rank_caps_at_nine_and_new_canvas_leads():
    files = [_row("file", f"report{i}.txt") for i in range(15)]
    new = _row("new-canvas", "Create canvas x")
    app = _row("app", "report")
    got = launcher.mixed_rank("report", {"apps": [app, new], "files": files}, now=0.0)
    assert len(got) == launcher.MAX_RESULTS == 9
    assert got[0] is new and got[1] is app
    # The index's order is kept inside the files group.
    assert [r["name"] for r in got[2:]] == [f"report{i}.txt" for i in range(7)]


def test_app_filter_not_crowded_out_by_canvases(monkeypatch):
    canvases = [_row("canvas", f"cat-canvas-{i}") for i in range(launcher.MAX_RESULTS + 3)]
    monkeypatch.setattr(launcher, "registry", lambda running=frozenset(): canvases + [_row("app", "cat-app")])
    monkeypatch.setattr(launcher, "home_rows", lambda: [])
    got = launcher.filtered_apps("cat", "app")
    assert [r["name"] for r in got] == ["cat-app"]


def test_stamp_file_recency_and_ranking(home, tmp_path, monkeypatch):
    import time

    from fused_render.shell import recents

    monkeypatch.setattr(recents, "_local_exists", os.path.exists)
    a = tmp_path / "report-a.txt"
    b = tmp_path / "report-b.txt"
    a.write_text("x")
    b.write_text("x")
    now = time.time()
    iso = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(now - 60))
    home.mkdir(parents=True, exist_ok=True)
    (home / "recents.json").write_text(json.dumps({"entries": [{"url": view_url_path(str(b)), "openedAt": iso}]}))
    rows = [launcher._file_row(str(a), False), launcher._file_row(str(b), False)]  # noqa: SLF001
    launcher.stamp_file_recency(rows)
    assert rows[0].get("opened_at") is None
    assert isinstance(rows[1]["opened_at"], float)
    ranked = launcher.mixed_rank("report", {"files": rows}, now=now)
    assert [r["name"] for r in ranked] == ["report-b.txt", "report-a.txt"]


def test_stamp_file_recency_never_raises(monkeypatch):
    from fused_render.shell import recents

    def boom(*a, **k):
        raise RuntimeError("gone")

    monkeypatch.setattr(recents, "_read", boom)
    rows = [_row("file", "x")]
    launcher.stamp_file_recency(rows)
    assert "opened_at" not in rows[0]


# ---- Cmd+K: no shell row, and the Pages group -------------------------------------


def test_palette_reply_has_no_shell_row_but_keeps_bots(groups):
    # The native page's rows are untouched (the shell row is still there) ...
    plain = groups.get("/api/launcher?q=cat").json()
    assert "home" in [r["kind"] for r in plain["apps"]]
    # ... Cmd+K (view=palette) drops it from every list, whatever the query.
    for url in ("/api/launcher?q=cat&view=palette", "/api/launcher?view=palette",
                "/api/launcher?q=cat&view=palette&type=app"):
        body = groups.get(url).json()
        assert "home" not in [r["kind"] for r in body["apps"]], url
        assert "home" not in [r["kind"] for r in body.get("mixed", [])], url


def test_palette_fused_query_finds_no_shell_row_and_native_still_does(home, tmp_path):
    client = _client(tmp_path)
    assert [x["name"] for x in client.get("/api/launcher?q=fused").json()["apps"]] == [
        "Fused Render", "Fused Bot"]
    body = client.get("/api/launcher?q=fused&view=palette").json()
    assert "Fused Render" not in [x["name"] for x in body["apps"] + body["mixed"]]
    assert "Open the shell" not in json.dumps(body)
    # One row opens /bots in Cmd+K: the Bots page, not the "Fused Bot" bottom row.
    names = [x["name"] for x in body["apps"] + body["mixed"]]
    assert "Fused Bot" not in names
    assert [x["url"] for x in body["mixed"]].count("/bots") <= 1
    # The app's display name still finds Home, through the page row's keywords.
    assert any(x["kind"] == "page" and x["url"] == "/home" for x in body["mixed"])


def test_page_rows_are_top_level_pages_only(home, monkeypatch):
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: True)
    rows = launcher.page_rows()
    by_url = {r["url"]: r for r in rows}
    assert all(r["kind"] == "page" and r["name"] and r["url"].startswith("/") for r in rows)
    assert len(by_url) == len(rows)
    for url in ("/home", "/tasks", "/bots", "/canvases", "/apps", "/marketplace",
                "/marketplace/installed", "/skills", "/claude-config", "/templates", "/preferences",
                "/ai-models"):
        assert url in by_url, url
    assert by_url["/marketplace"]["name"] == "Community"
    assert by_url["/preferences"]["name"] == "Preferences"
    assert by_url["/ai-models"]["name"] == "AI Models"
    # No settings groups and no AI Models tabs (D1666).
    assert not [u for u in by_url if "?" in u or u.startswith("/ai-models/")]


def test_page_search_matches_the_url_path_and_home_keywords(home):
    rows = launcher.page_rows()
    assert launcher.search("claude-config", rows)[0]["url"] == "/claude-config"
    assert launcher.search("ai-models", rows)[0]["url"] == "/ai-models"
    assert launcher.search("shell", rows)[0]["url"] == "/home"
    names = [r["name"] for r in rows]
    assert len(set(names)) == len(names)


def test_page_keyword_ranks_under_the_name_tiers(home):
    row = {"kind": "page", "name": "Zzz", "title": "Zzz", "path": "", "url": "/z", "keywords": ["settings"]}
    word = {**row, "name": "Open settings"}
    sub = {**row, "name": "Mysettingsx", "keywords": []}
    assert launcher._score("sett", word) < launcher._score("sett", row) < launcher._score("sett", sub)


def test_canvases_page_follows_the_canvases_flag(home, monkeypatch):
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: False)
    assert "/canvases" not in {r["url"] for r in launcher.page_rows()}
    monkeypatch.setattr(launcher, "_canvases_offered", lambda: True)
    assert "/canvases" in {r["url"] for r in launcher.page_rows()}


def test_monitor_page_follows_its_flag(home, monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "monitor_enabled", lambda: False)
    assert "/monitor" not in {r["url"] for r in launcher.page_rows()}
    monkeypatch.setattr(prefs, "monitor_enabled", lambda: True)
    assert "/monitor" in {r["url"] for r in launcher.page_rows()}


def test_page_search_matches_settings_and_preferences_words(home):
    got = launcher.search("settings", launcher.page_rows(), limit=50)
    assert "Preferences" in [r["name"] for r in got]
    got = launcher.search("preferences", launcher.page_rows())
    assert got[0]["name"] == "Preferences"
    for word in ("ai", "models"):
        assert "AI Models" in [r["name"] for r in launcher.search(word, launcher.page_rows(), limit=50)]
    assert launcher.search("qqqq", launcher.page_rows()) == []


def test_mixed_rank_takes_a_pages_group_last_on_ties_and_caps_it(home):
    pages = launcher.search("settings", launcher.page_rows(), limit=50)
    got = launcher.mixed_rank("settings", {"pages": pages})
    assert 0 < len(got) <= launcher.PAGE_MIXED_RESULTS
    app = _row("app", "settings")
    assert launcher.mixed_rank("settings", {"apps": [app], "pages": pages})[0] is app


def test_mixed_rank_a_page_beats_same_named_files(home):
    page = {"kind": "page", "name": "Preferences", "url": "/preferences"}
    files = [{"kind": "file", "name": n, "path": f"/x/{i}/{n}"}
             for i, n in enumerate(["Preferences", "preferences.md", "Preferences", "preferences.md"])]
    assert launcher.mixed_rank("preferences", {"files": files, "pages": [page]})[0] is page


def test_palette_typed_reply_ranks_pages_into_the_mixed_list(home, tmp_path):
    client = _client(tmp_path)
    mixed = client.get("/api/launcher?q=preferences&view=palette").json()["mixed"]
    assert "Preferences" in [r["name"] for r in mixed if r["kind"] == "page"]
    # An empty query lists no pages (recents stay as they are); the native page never gets any.
    body = client.get("/api/launcher?view=palette").json()
    assert "mixed" not in body and "pages" not in body
    assert "page" not in {r["kind"] for k in ("apps", "bots", "tasks", "files", "remote")
                          for r in client.get("/api/launcher?q=preferences").json()[k]}
    assert "pages" not in client.get("/api/launcher?q=preferences").json()


def test_pages_type_lists_every_page_empty_and_ranks_when_typed(home, tmp_path):
    client = _client(tmp_path)
    body = client.get("/api/launcher?view=palette&type=page").json()
    assert [r["url"] for r in body["pages"]] == [r["url"] for r in launcher.page_rows()]
    body = client.get("/api/launcher?view=palette&type=page&q=preferences").json()
    assert body["pages"][0]["name"] == "Preferences"
    assert all(r["kind"] == "page" for r in body["pages"])
    # Without view=palette the native page ignores the type: the default reply.
    plain = client.get("/api/launcher?type=page&q=preferences").json()
    assert "pages" not in plain


def _no_slow_groups(monkeypatch):
    """The address field (BT-14, D1740) must never reach buckets, tasks, bots or pages."""
    from fused_render.server.routers import tasks as tasks_router

    def boom(*a, **k):
        raise AssertionError("searched a slow group")

    for name in ("remote_results", "bot_results", "page_results", "task_results"):
        monkeypatch.setattr(launcher, name, boom)
    monkeypatch.setattr(tasks_router, "launcher_task_rows", boom)


def test_address_view_typed_is_apps_and_files_mixed(groups, monkeypatch):
    _no_slow_groups(monkeypatch)
    body = groups.get("/api/launcher?q=cat&view=address&type=task").json()  # type is ignored
    assert set(body) == {"query", "apps", "files", "files_reason", "mixed"}
    assert [r["kind"] for r in body["apps"]] == ["app", "appfile", "canvas", "new-canvas"]  # no home row
    assert [r["kind"] for r in body["files"]] == ["file"]
    assert {r["kind"] for r in body["mixed"]} <= {"app", "appfile", "canvas", "new-canvas", "file"}
    assert "file" in {r["kind"] for r in body["mixed"]}


def test_address_view_pasted_path_is_its_one_row(home, tmp_path, monkeypatch):
    _no_slow_groups(monkeypatch)
    f = tmp_path / "pasted.txt"
    f.write_text("x")
    body = _client(tmp_path).get("/api/launcher", params={"q": str(f), "view": "address"}).json()
    assert set(body) == {"query", "apps", "files", "files_reason", "mixed"}
    assert [r["path"] for r in body["files"]] == [str(f)] and body["mixed"] == body["files"]
    assert body["apps"] == []


def test_address_view_empty_lists_recents_without_tasks(groups, monkeypatch):
    _no_slow_groups(monkeypatch)
    body = groups.get("/api/launcher?view=address").json()
    assert set(body) == {"query", "apps", "files", "recents"}
    assert body["files"] == [] and body["query"] == ""
    # Every app and canvas as Cmd+K names it (the registry), nothing else.
    assert [r["name"] for r in body["apps"]] == ["cat-app", "cat-file", "cat-one", "cat-two"]
    assert set(body["recents"]) == {"canvases", "files", "apps", "tasks"}
    assert body["recents"]["tasks"] == []


@pytest.mark.usefixtures("browser_switch_on")
def test_a_site_file_row_prints_its_site_key(tmp_path):
    """A browser profile's site file (D1742): ⌘K and the recents name it by
    its site key, never `.fusedsite`; its path and url are the file's."""
    site = tmp_path / "en.wikipedia.org.fusedsite"
    site.write_text("{}")
    row = launcher._file_row(str(site), False)  # noqa: SLF001
    assert row["name"] == row["title"] == "en.wikipedia.org"
    assert row["path"].endswith("en.wikipedia.org.fusedsite")
    folder = launcher._file_row(str(tmp_path / "x.fusedsite"), True)  # noqa: SLF001
    assert folder["name"] == "x.fusedsite"


def test_address_view_never_lists_a_site_file(home, tmp_path, monkeypatch):
    """D1743 / BT-17: a profile's site file is never an address-field row —
    not in the recents, not by name, not pasted (a site is its profile's
    history rows; another profile's file would leak across profiles)."""
    _no_slow_groups(monkeypatch)
    site = tmp_path / "github.com.fusedsite"
    site.write_text("{}")
    plain = tmp_path / "github-notes.md"
    plain.write_text("x")
    site_row = launcher._file_row(str(site), False)  # noqa: SLF001
    plain_row = launcher._file_row(str(plain), False)  # noqa: SLF001
    monkeypatch.setattr(launcher, "palette_recents",
                        lambda *a, **k: {"apps": [], "canvases": [], "files": [site_row, plain_row],
                                            "tasks": []})
    monkeypatch.setattr(launcher, "file_results",
                        lambda q, *a, **k: {"files": [site_row, plain_row], "reason": ""})
    client = _client(tmp_path)
    empty = client.get("/api/launcher?view=address").json()
    assert [r["path"] for r in empty["recents"]["files"]] == [str(plain)]
    typed = client.get("/api/launcher?q=github&view=address").json()
    assert [r["path"] for r in typed["files"]] == [str(plain)]
    assert str(site) not in [r.get("path") for r in typed["mixed"]]
    pasted = client.get("/api/launcher", params={"q": str(site), "view": "address"}).json()
    assert pasted["files"] == [] and pasted["mixed"] == []
    # …nor its site folder (D1816); a plain folder still is one.
    from fused_render.server.routers import launcher as routes
    from fused_render.shell import browser_profiles

    monkeypatch.setattr(browser_profiles, "is_site_folder", lambda p: p == str(tmp_path / "github.com"))
    rows = [launcher._file_row(str(tmp_path / n), True) for n in ("github.com", "github")]  # noqa: SLF001
    assert routes._no_site_files(rows) == rows[1:]  # noqa: SLF001
    assert rows[0]["url"].endswith("/github.com?_site=1") and "?" not in rows[1]["url"]
    assert rows[0]["site"] is True and rows[0]["name"] == "github.com" and "site" not in rows[1]
