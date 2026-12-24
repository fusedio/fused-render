"""Browser profiles: the registry, the folders and the engine stores
(shell/browser_profiles.py, D1741).

Every path is under tmp_path: the workspace (FUSED_RENDER_DIR), the app home
(FUSED_RENDER_HOME, where the registry and the engine stores live) and the
per-session stores. Reconcile is called with `force=True` wherever a test
needs it, so nothing waits on the throttle's clock.
"""
import json
import os
import shutil

import pytest

from fused_render import claude_session_move, tasks_store
from fused_render.server import fs_mutate
from fused_render.shell import browser_profiles as bp
from fused_render.shell import browser_sites as sites
from fused_render.shell import prefs


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(state))
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    # No engine in this process unless a test says so (bp._ENGINE).
    monkeypatch.setitem(bp._ENGINE, "started", False)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    # The rename's chat relocation is claude_session_move's business, tested
    # there; here it is recorded.
    calls = []
    monkeypatch.setattr(claude_session_move, "relocate",
                        lambda a, b, **k: calls.append((a, b)) or {"moved": [], "pending": [],
                                                                   "complete": True})
    return calls


def _on():
    prefs.write_pref("browser_enabled", True)


def _browser(tmp_path):
    return tmp_path / "Fused" / "browser"


def _registry():
    return json.loads(open(bp.registry_path()).read())["profiles"]


# ---- names and ids ------------------------------------------------------------


def test_ids():
    pid = bp.new_id()
    assert bp.valid_id(pid) and pid.startswith("bp_") and len(pid) == 15
    for bad in ("bp_0123", "bp_0123456789AB", "../bp_0123456789ab", "bp_0123456789abc",
                None, 7, "", "bp_0123456789a/"):
        assert not bp.valid_id(bad)
    with pytest.raises(ValueError):
        bp.store_dir("../../etc")


@pytest.mark.parametrize("raw, name", [
    ("  Work  ", "Work"),
    ("Client   X", "Client X"),
    ("x" * 60, "x" * 40),
    ("Tab\tname", "Tab name"),
])
def test_names_are_cleaned(raw, name):
    assert bp.clean_name(raw) == (name, None)


@pytest.mark.parametrize("raw, error", [
    ("", "Enter a name."),
    ("   ", "Enter a name."),
    (None, "Enter a name."),
    ("a/b", "A name cannot contain / or :."),
    ("a:b", "A name cannot contain / or :."),
    (".hidden", "A name cannot start with a dot."),
])
def test_bad_names_are_refused_in_a_sentence(raw, error):
    assert bp.clean_name(raw) == (None, error)


def test_a_name_used_by_any_capitals_is_refused(tmp_path):
    _on()
    bp.ensure_default()
    assert bp.create("personal") == (None, "Name already used.")
    (_browser(tmp_path) / "Notes").mkdir()  # a plain folder there counts too
    assert bp.create("NOTES") == (None, "Name already used.")


# ---- lazy creation ----------------------------------------------------------


def test_nothing_is_made_while_the_switch_is_off(tmp_path):
    assert bp.ensure_default() is None
    assert bp.engine_store(None) is None
    bp.before_engine_start(str(tmp_path / "home" / "chromium" / "profile"))
    assert not _browser(tmp_path).exists()


def test_first_profile_is_personal_with_a_google_site(tmp_path):
    _on()
    row = bp.ensure_default()
    folder = _browser(tmp_path) / "Personal"
    assert row["name"] == "Personal" and row["colour"] == "blue" and row["letter"] == "P"
    assert row["path"] == str(folder)
    assert (folder / "google.com" / ".fused" / "site.json").is_file()
    marker = json.loads((folder / ".fused" / "profile.json").read_text())
    assert marker["v"] == 1 and marker["id"] == row["id"] and marker["colour"] == "blue"
    assert (_browser(tmp_path) / ".gitignore").read_text() == "*\n"
    assert "do not edit" in (_browser(tmp_path) / "CLAUDE.md").read_text().lower()
    assert bp.ensure_default()["id"] == row["id"], "made once"
    assert _registry()[row["id"]]["path"] == str(folder)


def test_an_existing_browser_folder_is_used_as_it_is(tmp_path):
    _on()
    (_browser(tmp_path) / "Personal").mkdir(parents=True)   # a plain folder by that name
    (_browser(tmp_path) / "Personal" / "mine.txt").write_text("keep")
    row = bp.ensure_default()
    assert row["name"] == "Personal 2"
    assert (_browser(tmp_path) / "Personal" / "mine.txt").read_text() == "keep"
    # Its browsing records stay out of any repo above it all the same.
    assert (_browser(tmp_path) / ".gitignore").read_text() == "*\n"


def test_a_folder_without_a_marker_is_plain(tmp_path):
    _on()
    bp.ensure_default()
    (_browser(tmp_path) / "Plain").mkdir()
    broken = _browser(tmp_path) / "Broken"
    (broken / ".fused").mkdir(parents=True)
    (broken / ".fused" / "profile.json").write_text("{nope")
    assert [r["name"] for r in bp.list_profiles()] == ["Personal"]
    assert broken.exists(), "nothing is deleted"


# ---- create / colour / rename / delete ------------------------------------------


def test_create_picks_an_unused_colour_and_orders_by_age(tmp_path):
    _on()
    bp.ensure_default()
    work, err = bp.create("Work")
    assert err is None and work["colour"] == "green"
    teal, _ = bp.create("Client", "teal")
    assert teal["colour"] == "teal"
    assert bp.create("X", "magenta") == (None, "Pick one of the colours.")
    assert [r["name"] for r in bp.list_profiles()][0] == "Personal"
    assert bp.default_profile()["name"] == "Personal"


def test_set_colour(tmp_path):
    _on()
    row = bp.ensure_default()
    out, err = bp.set_colour(row["id"], "red")
    assert err is None and out["colour"] == "red"
    assert bp.get(row["id"])["colour"] == "red"
    assert bp.set_colour(row["id"], "nope") == (None, "Pick one of the colours.")


def test_rename_goes_through_the_fs_rename_route(tmp_path, monkeypatch, env):
    _on()
    row = bp.ensure_default()
    sites.attach("sess-1", row, "https://a.com/", folder=sites.ensure_file(row["path"], "a.com"), now=1)
    seen = []
    real = fs_mutate.api_fs_rename
    monkeypatch.setattr(fs_mutate, "api_fs_rename",
                        lambda body, x_fused: seen.append(body) or real(body=body, x_fused=x_fused))
    out, err = bp.rename(row["id"], "Home")
    new = str(_browser(tmp_path) / "Home")
    assert err is None and out["id"] == row["id"] and out["name"] == "Home" and out["path"] == new
    assert seen == [{"src": row["path"], "dst": new}]
    assert env == [(row["path"], new)], "the chats follow, as for any folder renamed in the app"
    assert sites.web_record("sess-1")["origin"] == os.path.join(new, "a.com")
    assert _registry()[row["id"]]["path"] == new and _registry()[row["id"]]["name"] == "Home"


def test_rename_to_other_capitals_of_the_same_name(tmp_path):
    _on()
    row = bp.ensure_default()
    out, err = bp.rename(row["id"], "PERSONAL")
    assert err is None and out["name"] == "PERSONAL"
    assert os.listdir(_browser(tmp_path)).count("PERSONAL") == 1


def test_rename_refusals(tmp_path):
    _on()
    row = bp.ensure_default()
    bp.create("Work")
    assert bp.rename(row["id"], "work") == (None, "Name already used.")
    assert bp.rename("bp_000000000000", "X") == (None, None)


def _fake_trash(monkeypatch, tmp_path):
    trash = tmp_path / "Trash"
    trash.mkdir(exist_ok=True)
    monkeypatch.setattr(fs_mutate, "_trash_supported", lambda: True)

    def move(path):
        dest = str(trash / os.path.basename(path))
        shutil.move(path, dest)
        return dest
    monkeypatch.setattr(fs_mutate, "_move_to_trash", move)
    return trash


def test_delete(tmp_path, monkeypatch):
    _on()
    trash = _fake_trash(monkeypatch, tmp_path)
    personal = bp.ensure_default()
    work, _ = bp.create("Work")
    store = bp.store_dir(work["id"])
    os.makedirs(store)
    out, err, status = bp.delete(work["id"])
    assert err is None and status == 200
    assert out["deleted"] == work["id"] and out["store"] == "pending"
    assert out["trashed_to"] == str(trash / "Work")
    assert not os.path.exists(work["path"]) and (trash / "Work").is_dir()
    assert _registry()[work["id"]]["deleted"]
    assert os.path.isdir(store), "the engine may still hold it: removed at the next start"
    assert bp.delete(personal["id"]) == (None, "The last profile cannot be deleted.", 400)
    assert bp.delete("bp_000000000000")[2] == 404


def test_delete_removes_the_store_when_the_engine_lets_it_go(tmp_path, monkeypatch):
    _on()
    _fake_trash(monkeypatch, tmp_path)
    bp.ensure_default()
    work, _ = bp.create("Work")
    store = bp.store_dir(work["id"])
    os.makedirs(store)
    asked = []
    bp.set_store_release(lambda path: asked.append(path) or True)
    out, _err, _status = bp.delete(work["id"])
    assert out["store"] == "removed" and asked == [store]
    assert not os.path.exists(store)
    # The engine may write a few files back before it quits: the entry stays
    # `deleted` until the next start sweeps the folder once more.
    assert _registry()[work["id"]]["deleted"]
    os.makedirs(os.path.join(store, "GCM Store"))
    bp.before_engine_start(os.path.dirname(store))
    assert not os.path.exists(store) and work["id"] not in _registry()


# ---- reconcile: changes made outside the app ------------------------------------


def test_renamed_in_finder_is_found_again_and_its_chats_follow(tmp_path, env):
    _on()
    row = bp.ensure_default()
    sites.attach("sess-1", row, "https://a.com/", folder=sites.ensure_file(row["path"], "a.com"), now=1)
    new = str(_browser(tmp_path) / "Home")
    os.rename(row["path"], new)
    bp.reconcile(force=True)
    assert env == [(row["path"], new)]
    assert bp.get(row["id"])["path"] == new
    assert sites.web_record("sess-1")["origin"] == os.path.join(new, "a.com")
    assert _registry()[row["id"]]["path"] == new


def _held_while(monkeypatch, running):
    """relocate leaves the move pending while `running[0]` is true."""
    calls = []

    def relocate(a, b, **k):
        calls.append((a, b))
        done = not running[0]
        return {"moved": ["s"] if done else [], "pending": [] if done else ["s"],
                "complete": done}

    monkeypatch.setattr(claude_session_move, "relocate", relocate)
    return calls


def _moves():
    return json.loads(open(bp.registry_path()).read()).get("moves")


@pytest.mark.parametrize("how", ["app", "finder"])
def test_a_rename_that_left_a_running_chat_behind_is_retried(tmp_path, monkeypatch, how):
    _on()
    row = bp.ensure_default()
    old = row["path"]
    running = [True]
    calls = _held_while(monkeypatch, running)
    new = str(_browser(tmp_path) / "Home")
    if how == "app":
        assert bp.rename(row["id"], "Home")[1] is None
    else:
        os.rename(old, new)
    bp.reconcile(force=True)
    assert calls[0] == (old, new) and _moves() == {old: row["id"]}
    # Meanwhile the old path IS the profile's folder: never "missing".
    assert bp.current_path(old) == new
    assert (bp.current_path(os.path.join(old, "a.com"))
            == os.path.join(new, "a.com"))
    n = len(calls)
    bp.reconcile(force=True)
    assert len(calls) == n + 1 and calls[-1] == (old, new), "tried again while it runs"
    running[0] = False
    bp.reconcile(force=True)
    assert _moves() == {}
    n = len(calls)
    bp.reconcile(force=True)
    assert len(calls) == n, "done: not tried again"
    assert bp.current_path(old) == old


def test_a_pending_move_follows_a_second_rename_and_drops_with_the_profile(tmp_path, monkeypatch):
    _on()
    row = bp.ensure_default()
    bp.create("Work")
    old = row["path"]
    calls = _held_while(monkeypatch, [True])
    bp.rename(row["id"], "Home")
    bp.rename(row["id"], "Away")
    away = str(_browser(tmp_path) / "Away")
    bp.reconcile(force=True)
    assert (old, away) in calls[2:] and bp.current_path(old) == away
    _fake_trash(monkeypatch, tmp_path)
    bp.delete(row["id"])
    bp.reconcile(force=True)
    assert _moves() == {}


def test_an_ordinary_folder_move_is_never_noted(tmp_path, monkeypatch):
    _on()
    bp.ensure_default()
    _held_while(monkeypatch, [True])
    src, dst = tmp_path / "Fused" / "notes", tmp_path / "Fused" / "notes2"
    src.mkdir()
    os.rename(src, dst)
    fs_mutate.settle_folder_move(str(src), str(dst))
    assert _moves() is None
    assert bp.current_path(str(src)) == str(src)


def test_a_finder_copy_gets_a_fresh_id(tmp_path):
    _on()
    row = bp.ensure_default()
    shutil.copytree(row["path"], str(_browser(tmp_path) / "Personal copy"))
    bp.reconcile(force=True)
    rows = bp.list_profiles()
    assert len(rows) == 2 and len({r["id"] for r in rows}) == 2
    assert bp.get(row["id"])["path"] == row["path"], "the original keeps its id"
    copy = next(r for r in rows if r["id"] != row["id"])
    assert (_browser(tmp_path) / "Personal copy" / "google.com" / ".fused" / "site.json").exists()
    assert copy["colour"] == row["colour"]


def test_moved_out_and_back(tmp_path, monkeypatch):
    _on()
    bp.ensure_default()
    work, _ = bp.create("Work")
    outside = str(tmp_path / "Desktop-Work")
    shutil.move(work["path"], outside)
    bp.reconcile(force=True)
    assert bp.get(work["id"]) is None
    missing = [r for r in bp.list_profiles(include_missing=True) if r["missing"]]
    assert [(r["id"], r["name"]) for r in missing] == [(work["id"], "Work")]
    assert _registry()[work["id"]]["gone_since"]
    shutil.move(outside, work["path"])
    bp.reconcile(force=True)
    assert bp.get(work["id"])["path"] == work["path"]
    assert _registry()[work["id"]]["gone_since"] is None


def test_gone_for_30_days_is_marked_deleted(tmp_path, monkeypatch):
    _on()
    bp.ensure_default()
    work, _ = bp.create("Work")
    shutil.rmtree(work["path"])
    bp.reconcile(force=True)
    reg = json.loads(open(bp.registry_path()).read())
    reg["profiles"][work["id"]]["gone_since"] -= bp.GONE_KEEP_S + 10
    open(bp.registry_path(), "w").write(json.dumps(reg))
    bp.reconcile(force=True)
    assert _registry()[work["id"]]["deleted"]


def test_restored_from_the_trash_after_an_app_delete_is_a_new_profile(tmp_path, monkeypatch):
    _on()
    trash = _fake_trash(monkeypatch, tmp_path)
    bp.ensure_default()
    work, _ = bp.create("Work")
    sites.attach("sess-w", work, "https://w.com/", now=1)
    bp.delete(work["id"])
    shutil.move(str(trash / "Work"), work["path"])
    bp.reconcile(force=True)
    back = next(r for r in bp.list_profiles() if r["name"] == "Work")
    assert back["id"] != work["id"], "signed out: a fresh store"
    assert _registry()[work["id"]]["deleted"], "the old store is still removed"
    assert sites.web_record("sess-w")["profile"] == back["id"]


def test_reconcile_is_throttled(tmp_path, monkeypatch):
    _on()
    bp.ensure_default()
    runs = []
    monkeypatch.setattr(bp, "_reconcile", lambda root: runs.append(root))
    bp.reconcile(force=True)
    bp.reconcile()
    bp.reconcile()
    assert len(runs) == 1


# ---- engine stores ----------------------------------------------------------------


def test_engine_store(tmp_path):
    bp._ENGINE["live"] = True
    assert bp.engine_store(None) is None, "switch off: the global store"
    _on()
    assert bp.engine_store(None) is None, "no profile yet: the global store"
    row = bp.ensure_default()
    root = os.path.join(str(tmp_path / "home"), "chromium", "profile")
    assert bp.engine_store(None) == os.path.join(root, "tab-" + row["id"])
    work, _ = bp.create("Work")
    assert bp.engine_store(work["id"]) == os.path.join(root, "tab-" + work["id"])
    assert bp.engine_store("bp_000000000000") == os.path.join(root, "tab-" + row["id"])
    assert bp.engine_store("../x") == os.path.join(root, "tab-" + row["id"])


def test_before_engine_start_copies_the_cookie_jar_once(tmp_path):
    root = tmp_path / "home" / "chromium" / "profile"
    (root / "Default" / "Network").mkdir(parents=True)
    (root / "Default" / "Network" / "Cookies").write_bytes(b"jar")
    (root / "Default" / "Network" / "Cookies-journal").write_bytes(b"j")
    (root / "Default" / "Network" / "TransportSecurity").write_bytes(b"no")
    (root / "Default" / "Local Storage").mkdir()
    _on()
    bp.before_engine_start(str(root))
    personal = bp.default_profile()
    store = root / ("tab-" + personal["id"])
    assert (store / "Network" / "Cookies").read_bytes() == b"jar"
    assert (store / "Network" / "Cookies-journal").exists()
    assert not (store / "Network" / "TransportSecurity").exists()
    assert not (store / "Local Storage").exists()
    assert oct(os.stat(store).st_mode & 0o777) == "0o700"
    # once: a later start (store gone or not) copies nothing again
    shutil.rmtree(store)
    bp.before_engine_start(str(root))
    assert not store.exists()


def test_before_engine_start_survives_a_failed_copy(tmp_path, monkeypatch):
    root = tmp_path / "home" / "chromium" / "profile"
    root.mkdir(parents=True)
    _on()
    monkeypatch.setattr(bp, "_copy_cookie_jar", lambda *a: (_ for _ in ()).throw(OSError("busy")))
    bp.before_engine_start(str(root))
    assert bp.default_profile() is not None


def test_before_engine_start_removes_only_deleted_stores(tmp_path, monkeypatch):
    _on()
    _fake_trash(monkeypatch, tmp_path)
    root = tmp_path / "home" / "chromium" / "profile"
    bp.ensure_default()
    work, _ = bp.create("Work")
    keep, _ = bp.create("Keep")
    for pid in (work["id"], keep["id"], "bp_999999999999"):
        (root / ("tab-" + pid)).mkdir(parents=True)
    bp.delete(work["id"])
    bp.before_engine_start(str(root))
    assert not (root / ("tab-" + work["id"])).exists()
    assert (root / ("tab-" + keep["id"])).exists()
    assert (root / "tab-bp_999999999999").exists(), "unknown to the registry: never swept"
    assert work["id"] not in _registry()


def test_before_engine_start_never_raises(monkeypatch, tmp_path):
    _on()
    monkeypatch.setattr(bp, "reconcile", lambda force=False: 1 / 0)
    bp.before_engine_start(str(tmp_path))
    assert bp._ENGINE == {"started": True, "live": False}


def test_before_engine_start_with_the_switch_off_touches_nothing(tmp_path, monkeypatch, env):
    """Profiles made while the switch was on, then the switch off: the
    start-up scans nothing, writes no registry, rewrites no marker, moves no
    chat and sweeps no store — even with a folder renamed in Finder and a
    deleted profile's store waiting."""
    _on()
    _fake_trash(monkeypatch, tmp_path)
    root = tmp_path / "home" / "chromium" / "profile"
    bp.ensure_default()
    work, _ = bp.create("Work")
    gone, _ = bp.create("Gone")
    (root / ("tab-" + gone["id"])).mkdir(parents=True)
    bp.delete(gone["id"])
    os.rename(work["path"], str(_browser(tmp_path) / "Clients"))
    prefs.write_pref("browser_enabled", False)
    before = open(bp.registry_path(), "rb").read()
    marker = (_browser(tmp_path) / "Clients" / ".fused" / "profile.json").read_bytes()
    env.clear()

    def scan(*_a, **_k):
        raise AssertionError("scanned with the switch off")

    monkeypatch.setattr(bp, "_scan", scan)
    bp.before_engine_start(str(root))
    assert open(bp.registry_path(), "rb").read() == before
    assert (_browser(tmp_path) / "Clients" / ".fused" / "profile.json").read_bytes() == marker
    assert (root / ("tab-" + gone["id"])).is_dir()
    assert env == [], "no chat moved"
    assert bp._ENGINE == {"started": True, "live": False}


def test_browser_folder_files_are_written_into_a_folder_that_was_there(tmp_path):
    """`.gitignore` (`*`) and `CLAUDE.md` whenever profiles are live and one
    is missing — also in a `browser/` folder the user had before; never with
    the switch off, and a file already there is left as it is."""
    own = _browser(tmp_path)
    own.mkdir()
    (own / "CLAUDE.md").write_text("mine\n")
    assert bp.ensure_default() is None
    assert sorted(os.listdir(own)) == ["CLAUDE.md"], "switch off: nothing written"
    _on()
    bp.ensure_default()
    assert (own / ".gitignore").read_text() == "*\n"
    assert (own / "CLAUDE.md").read_text() == "mine\n"
    (own / ".gitignore").unlink()
    (own / "CLAUDE.md").unlink()
    bp.ensure_default()                               # the profile is there already
    assert (own / ".gitignore").read_text() == "*\n"
    text = " ".join((own / "CLAUDE.md").read_text().split())
    assert "`.fused/site.json` is one web site" in text and "do not read them unless the user asks" in text
    # The text of before D1816 is replaced, word for word only.
    (own / "CLAUDE.md").write_text(bp._OLD_CLAUDE_MD)
    bp.ensure_default()
    assert (own / "CLAUDE.md").read_text() == bp.CLAUDE_MD
    (own / "CLAUDE.md").write_text(bp._OLD_CLAUDE_MD + "mine\n")
    bp.ensure_default()
    assert (own / "CLAUDE.md").read_text() == bp._OLD_CLAUDE_MD + "mine\n"


def test_a_move_with_no_registry_creates_nothing(tmp_path):
    from fused_render import app_state_move

    old, new = str(tmp_path / "Fused" / "a"), str(tmp_path / "Fused" / "b")
    app_state_move._rewrite_browser(old, new)
    assert not os.path.exists(bp.registry_path())
    assert not os.path.exists(os.path.dirname(bp.registry_path()))
    assert not os.path.exists(os.path.join(tasks_store.STATE_DIR, sites.WEB_FILE))
    assert not _browser(tmp_path).exists()


# ---- the default for new tabs (D1830) ---------------------------------------------


def test_preferred(tmp_path):
    _on()
    row = bp.ensure_default()
    work, _ = bp.create("Work")
    assert bp.preferred() == row["id"]
    bp.set_preferred(work["id"])
    assert bp.preferred() == work["id"]
    # What names no profile stays the first one's, whatever the pick.
    assert bp.default_profile()["id"] == row["id"] == bp.resolve(None)["id"]
    prefs.write_pref(bp.PREFERRED_PREF, "bp_000000000000")
    assert bp.preferred() == row["id"]


# ---- the engine's lookup is cheap (D1741: AppKit's main thread) -------------------


def test_engine_store_never_reconciles_or_moves_chats(tmp_path, monkeypatch):
    """`engine_store` runs on the main thread as a view is made: no
    reconcile, no chat relocation, no wait on `_LOCK` — and a profile renamed
    in Finder (not reconciled yet) keeps its store, which goes by id."""
    import threading

    _on()
    bp._ENGINE["live"] = True
    row = bp.ensure_default()
    work, _ = bp.create("Work")

    def slow(*_a, **_k):
        raise AssertionError("slow work on the engine's lookup")

    monkeypatch.setattr(bp, "reconcile", slow)
    monkeypatch.setattr(bp, "_settle_move", slow)
    monkeypatch.setattr(fs_mutate, "settle_folder_move", slow)
    monkeypatch.setattr(claude_session_move, "relocate", slow)
    os.rename(work["path"], str(_browser(tmp_path) / "Clients"))
    held, out = threading.Event(), {}

    def hold():
        with bp._LOCK:
            held.set()
            done.wait(5)

    done = threading.Event()
    t = threading.Thread(target=hold)
    t.start()
    held.wait(5)
    try:
        worker = threading.Thread(target=lambda: out.update(
            work=bp.engine_store(work["id"]), unknown=bp.engine_store("bp_000000000000"),
            bad=bp.engine_store("../x"), ready=bp.engine_ready()))
        worker.start()
        worker.join(5)
        assert not worker.is_alive(), "engine_store waited on _LOCK"
    finally:
        done.set()
        t.join(5)
    root = os.path.join(str(tmp_path / "home"), "chromium", "profile")
    assert out == {"work": os.path.join(root, "tab-" + work["id"]),
                   "unknown": os.path.join(root, "tab-" + row["id"]),
                   "bad": os.path.join(root, "tab-" + row["id"]),
                   "ready": True}


def test_engine_ready_needs_the_switch_and_a_profile(tmp_path):
    bp._ENGINE["live"] = True
    assert bp.engine_ready() is False
    _on()
    assert bp.engine_ready() is False, "no profile yet"
    bp.ensure_default()
    assert bp.engine_ready() is True
    prefs.write_pref("browser_enabled", False)
    assert bp.engine_ready() is False


def test_profiles_come_alive_only_in_a_run_whose_engine_started_with_them(tmp_path):
    """The switch turned on while the app runs: no store, no hello.profiles,
    "restart" — Personal's one-time cookie copy needs the next start."""
    root = str(tmp_path / "home" / "chromium" / "profile")
    os.makedirs(root)
    bp.before_engine_start(root)                      # the engine starts, switch off
    assert bp._ENGINE == {"started": True, "live": False}
    _on()                                             # turned on mid-run
    assert bp.waiting_for_restart() is True
    assert bp.engine_store(None) is None and bp.engine_ready() is False
    assert not _browser(tmp_path).exists(), "nothing is made before the restart"
    bp.before_engine_start(root)                      # the next start, switch on
    assert bp._ENGINE == {"started": True, "live": True}
    assert bp.waiting_for_restart() is False
    personal = bp.default_profile()
    assert bp.engine_store(None) == os.path.join(root, "tab-" + personal["id"])
    assert bp.engine_ready() is True


# ---- site files of before D1816 -----------------------------------------------------


def _old_layout(row, sid="sess-1"):
    path = os.path.join(row["path"], "reddit.com.fusedsite")
    with open(path, "w") as fh:
        json.dump({"v": 1, "site": "reddit.com", "last": 5, "visits": [
            {"url": "https://www.reddit.com/", "title": "Reddit", "count": 1, "last": 5}]}, fh)
    tasks_store._update(sites.WEB_FILE, lambda s: (s.update({sid: {
        "profile": row["id"], "origin": path, "provisional": False, "updated": 1}}), True))
    return path


def test_the_reconcile_migrates_the_old_site_files(tmp_path, monkeypatch):
    from fused_render import claude_session_move
    from fused_render.shell import storage

    _on()
    row = bp.ensure_default()
    old = _old_layout(row)
    home = os.path.join(row["path"], "reddit.com")
    os.makedirs(storage.home_dir(), exist_ok=True)
    recents = os.path.join(storage.home_dir(), "recents.json")
    storage.write_json(recents, {"entries": [{"url": "/explorer/view" + old, "title": "reddit.com"}]})
    asked = []
    monkeypatch.setattr(claude_session_move, "move_session",
                        lambda sid, a, b: asked.append((sid, a, b)) or (
                            claude_session_move.MOVED if len(asked) > 1 else claude_session_move.WAITING))
    bp.reconcile(force=True)
    assert not os.path.exists(old) and sites.is_site(home)
    assert storage.read_json(recents)["entries"][0]["url"] == "/explorer/view" + home
    assert asked == [("sess-1", row["path"], home)] and sites.web_record("sess-1")["moving"]
    bp.reconcile(force=True)                          # it was running: asked again
    assert len(asked) == 2 and "moving" not in sites.web_record("sess-1")
    bp.reconcile(force=True)
    assert len(asked) == 2
    # A settled profile is not read again: one stat.
    monkeypatch.setattr(sites, "migrate_folder", lambda *a: pytest.fail("read again"))
    bp.reconcile(force=True)


def test_nothing_migrates_with_the_switch_off(tmp_path):
    _on()
    row = bp.ensure_default()
    old = _old_layout(row)
    prefs.write_pref("browser_enabled", False)
    before = sites.web_record("sess-1")
    bp.reconcile(force=True)
    assert os.path.isfile(old) and not os.path.exists(os.path.join(row["path"], "reddit.com"))
    assert sites.web_record("sess-1") == before
    assert bp.is_site_folder(os.path.join(row["path"], "google.com")) is False, "a plain folder"


def test_the_profile_a_path_is_in(tmp_path):
    _on()
    row = bp.ensure_default()
    site = os.path.join(row["path"], "google.com")
    for path in (row["path"], row["path"] + "/", site, os.path.join(site, "a", "b.md")):
        assert bp.profile_at(path)[0] == row["path"] and bp.profile_at(path)[1]["id"] == row["id"]
    for path in (str(_browser(tmp_path)), str(tmp_path), "", None, str(_browser(tmp_path) / "calls")):
        assert bp.profile_at(path) is None
    assert bp.is_site_folder(site) and not bp.is_site_folder(row["path"])
    assert not bp.is_site_folder(os.path.join(site, ".fused"))
    own = os.path.join(row["path"], "example.com")
    os.mkdir(own)
    assert not bp.is_site_folder(own), "a folder of the person's own"


def test_a_file_directly_in_the_browser_folder_is_in_no_profile(tmp_path):
    """`browser/CLAUDE.md` (the app writes it) is a FILE where a profile folder
    would be: asking which profile it is in answers None, never raises (the
    Recents list did: NotADirectoryError on `CLAUDE.md/.fused/profile.json`)."""
    _on()
    _browser(tmp_path).mkdir(parents=True, exist_ok=True)
    note = _browser(tmp_path) / "CLAUDE.md"
    note.write_text("# notes\n")
    assert bp.profile_at(str(note)) is None
    assert bp.is_site_folder(str(note)) is False and bp.is_profile_folder(str(note)) is False
    assert bp.profile_at(str(note / "inside.md")) is None
