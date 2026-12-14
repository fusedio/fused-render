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
    assert got == ["Photos", "OpenSVG"]  # substring beats subsequence
    assert launcher.search("zz", r) == []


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
