"""tasks_index: one sqlite file per derivation stamp, pruned."""
import os
import threading
import time

import pytest

from fused_render import tasks_index, tasks_store

A = "a" * 16
B = "b" * 16


@pytest.fixture()
def state(tmp_path, monkeypatch):
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path))
    # `seed` looks for transcripts it holds nothing for (`_adopt`): never in
    # the developer's real ~/.claude.
    (tmp_path / "projects").mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(tmp_path / "projects"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(tasks_index, "_provisional", set())
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: A)
    monkeypatch.setattr(tasks_index, "_pruned", False)
    monkeypatch.setattr(tasks_index, "_enabled", False)
    tasks_index._saved.clear()
    saved_heads = dict(tasks_store._HEAD_CACHE)
    yield tmp_path
    tasks_store._HEAD_CACHE.clear()
    tasks_store._HEAD_CACHE.update(saved_heads)
    tasks_index._saved.clear()


def _transcript(tmp_path, name):
    p = tmp_path / name
    p.write_text("x" * 10)
    size = os.stat(p).st_size
    tasks_store._HEAD_CACHE[str(p)] = (size, "/cwd", 1.0, "prompt", None, None, True)
    return str(p), {"size": size}


def test_path_is_keyed_by_fingerprint(state, monkeypatch):
    assert "tasks-index-aaaa" in tasks_index.path()
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    assert "tasks-index-bbbb" in tasks_index.path()


def test_two_stamps_do_not_evict_each_other(state, monkeypatch):
    pa, sa = _transcript(state, "a.jsonl")
    pb, sb = _transcript(state, "b.jsonl")
    tasks_index.seed({}, threading.Lock())  # enables saving
    assert tasks_index.save({pa: sa}, threading.Lock()) == 1

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    tasks_index._saved.clear()
    tasks_index.seed({}, threading.Lock())
    assert tasks_index.save({pb: sb}, threading.Lock()) == 1

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: A)
    tasks_index._saved.clear()
    cache = {}
    hits, total = tasks_index.seed(cache, threading.Lock())
    assert hits >= 1 and pa in cache and pb not in cache


def _fake(tmp_path, name, age_days):
    f = tmp_path / name
    f.write_text("x")
    t = time.time() - age_days * 86400
    os.utime(f, (t, t))
    return f


def test_prune_keeps_newest_and_removes_legacy(state):
    tasks_index.seed({}, threading.Lock())  # creates the current file
    cur = os.path.basename(tasks_index.path())
    fakes = [_fake(state, f"tasks-index-{i:016x}.sqlite", i) for i in range(1, 7)]
    old = _fake(state, "tasks-index-ffffffffffffffff.sqlite", 30)
    legacy = _fake(state, "tasks-index.sqlite", 1)
    legacy_wal = _fake(state, "tasks-index.sqlite-wal", 1)
    scan_json = _fake(state, "tasks-scan.json", 90)
    tasks_index._pruned = False
    tasks_index._prune()
    left = {p.name for p in state.iterdir() if p.name.startswith("tasks-index")}
    assert cur in left
    assert not legacy.exists() and not legacy_wal.exists()
    assert not scan_json.exists()  # the cache before this index: nothing reads it
    assert not old.exists()
    # The donor (newest other) and one more; see `_KEEP_OTHERS`.
    kept = [f for f in fakes if f.exists()]
    assert kept == fakes[:2]


def test_prune_never_raises(state, monkeypatch):
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(state / "missing"))
    tasks_index._pruned = False
    assert tasks_index._prune() is None


# ------------------------------------------- the stamp is the derivation (D1610)


def _real_stamp(monkeypatch):
    """The real `_fingerprint`, recomputed (it is memoised per process)."""
    monkeypatch.setattr(tasks_index, "_stamp", None)
    return _FINGERPRINT()


_FINGERPRINT = tasks_index._fingerprint


def test_a_release_with_the_same_derivation_keeps_its_index(monkeypatch):
    before = _real_stamp(monkeypatch)
    monkeypatch.setattr(tasks_index, "__version__", "999.0.0")
    assert _real_stamp(monkeypatch) == before


def test_a_build_with_no_source_is_stamped_by_its_version(monkeypatch):
    def unreadable(_obj):
        raise OSError("frozen: no source")

    monkeypatch.setattr(tasks_index.inspect, "getsource", unreadable)
    one = _real_stamp(monkeypatch)
    monkeypatch.setattr(tasks_index, "__version__", "999.0.0")
    assert _real_stamp(monkeypatch) != one


def test_the_stamp_reaches_every_helper_the_scan_calls():
    from fused_render.server.routers import tasks as router

    parts, sourced, modules, unstamped = tasks_index._reachable(
        router, (router._scan, router._rescan, router._new_scan))
    names = {part.split("=", 1)[0] for part in parts}
    assert sourced
    # The two the hand-kept list had missed, a constant, and a regex.
    assert {"_absorb", "_note_prs", "_limit_facts", "_LIMIT_HINTS",
            "_PR_URL_RE", "_WT_VALUE_FLAGS"} <= names
    # The modules the derivation delegates into, found by the walk: each is
    # hashed whole. A third one appearing here is stamped without anyone
    # having to remember to list it.
    assert {m.__name__ for m in modules} == {
        "fused_render.tasks_store", "fused_render.server.routers.claude_sessions"}
    # WHAT THE STAMP LEAVES OUT, pinned: caches and locks are state, not
    # derivation. A name added to this set by a change to the scan is a
    # module-level dict, list or set the derivation now reads — if it is a
    # TABLE and not a cache, make it a tuple or a frozenset so it is stamped;
    # the package version no longer covers for it (D1610).
    assert unstamped == {"_SCAN", "_SCAN_LOCK", "_PASS", "_ABSENT"}


def test_reachable_follows_calls_and_spells_a_frozenset_one_way():
    import types as _types

    mod = _types.ModuleType("fake_derivation")
    exec(
        "FLAGS = frozenset({'-b', '-B', '--reason'})\n"
        "CACHE = {}\n"
        "def leaf(x):\n    return x in FLAGS\n"
        "def unrelated():\n    return 2\n"
        "def root(x):\n    CACHE[x] = leaf(x)\n    return [leaf(y) for y in x]\n",
        mod.__dict__)
    for fn in (mod.leaf, mod.unrelated, mod.root):
        fn.__module__ = mod.__name__
    mod.alias = mod.leaf  # a second binding of one function
    parts, _sourced, _modules, unstamped = tasks_index._reachable(mod, (mod.root,))
    names = [part.split("=", 1)[0] for part in parts]
    assert names == ["FLAGS", "leaf", "root"]
    assert parts[0] == "FLAGS=frozenset('--reason', '-B', '-b')"
    assert unstamped == {"CACHE"}


# ------------------------------------- a new stamp adopts the last one's (D1610)


@pytest.fixture()
def many(state, monkeypatch):
    """Twenty transcripts under a projects dir, and the facts stamp A holds."""
    projects = state / "projects"
    (projects / "p").mkdir(parents=True)
    cache = {}
    for i in range(20):
        f = projects / "p" / f"s{i:02d}.jsonl"
        f.write_text("x" * (10 + i))
        size = os.stat(f).st_size
        tasks_store._HEAD_CACHE[str(f)] = (size, "/cwd", 1.0, f"prompt {i}",
                                           "", None, True)
        cache[str(f)] = {"offset": size, "size": size, "count": 1, "title": f"t{i}",
                         "tail": [{"body": "hi", "at": 1.0, "anchor": "u"}]}
    tasks_index.seed({}, threading.Lock())
    assert tasks_index.save(cache, threading.Lock()) == 20
    tasks_store._HEAD_CACHE.clear()
    tasks_index._saved.clear()
    yield cache


def test_a_new_stamp_adopts_the_last_ones_facts_until_they_are_read_again(
        many, monkeypatch):
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    cache = {}
    seeded, held = tasks_index.seed(cache, threading.Lock())

    assert (seeded, held) == (0, 0)
    assert sorted(cache) == sorted(many) == tasks_index.provisional()
    one = sorted(cache)[0]
    # Cut to a blank record's keys: one this derivation added is there.
    assert cache[one]["title"] == "t0" and cache[one]["worktrees"] == []
    assert tasks_store._HEAD_CACHE[one][3] == "prompt 0"
    # Another derivation's fact is never stored under this stamp...
    assert tasks_index.save(cache, threading.Lock()) == 0
    # ...until the transcript was read again.
    tasks_index.settle(one)
    assert tasks_index.save(cache, threading.Lock()) == 1
    assert one not in tasks_index.provisional()


def test_adoption_leaves_out_what_changed_and_what_does_not_fit(many, monkeypatch):
    paths = sorted(many)
    grown, odd = paths[0], paths[1]
    with open(grown, "a") as f:
        f.write("more")
    import sqlite3

    con = sqlite3.connect(tasks_index.path())
    con.execute("UPDATE transcripts SET scan=? WHERE path=?",
                ('{"size": %d, "offset": 0, "count": 1, "tail": [{"at": 1}]}'
                 % os.stat(odd).st_size, odd))
    con.commit()
    con.close()

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    cache = {}
    tasks_index.seed(cache, threading.Lock())

    assert grown not in cache and odd not in cache
    assert len(cache) == 18


def test_an_ordinary_launch_adopts_nothing(many, monkeypatch):
    """Stamp B already holds all but a few: those are read by the build."""
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    held = {p: many[p] for p in sorted(many)[:10]}
    for p in held:
        tasks_store._HEAD_CACHE[p] = (held[p]["size"], "/cwd", 1.0, "x", "", None, True)
    tasks_index.seed({}, threading.Lock())
    tasks_index._provisional.clear()
    assert tasks_index.save(held, threading.Lock()) == 10
    tasks_index._saved.clear()

    cache = {}
    seeded, _held = tasks_index.seed(cache, threading.Lock())

    assert seeded == 10 and len(cache) == 10
    assert tasks_index.provisional() == []


def test_fits_refuses_a_row_today_s_listing_could_not_read():
    from fused_render.server.routers import tasks as router

    head = ["/cwd", 1.0, "p", "", None, True]
    scan = {"size": 5, "offset": 5, "count": 0, "tail": []}
    pr = {"repo": "a/b", "number": 3, "url": "https://github.com/a/b/pull/3"}
    assert tasks_index._fits(head, scan, 5)
    # What this derivation writes itself always fits.
    assert tasks_index._fits(head, {**router._new_scan(), "size": 5, "offset": 5,
                                    "prs": [pr], "worktrees": ["/r/.claude/worktrees/w"]}, 5)
    assert not tasks_index._fits(head[:5], scan, 5)
    assert not tasks_index._fits([7, 1.0, "p", "", None, True], scan, 5)
    assert not tasks_index._fits(["/cwd", "soon", "p", "", None, True], scan, 5)
    assert not tasks_index._fits(["/cwd", 1.0, None, "", None, True], scan, 5)
    assert not tasks_index._fits(head, {**scan, "size": 4}, 5)
    assert not tasks_index._fits(head, {**scan, "offset": 9}, 5)
    assert not tasks_index._fits(head, {**scan, "count": "1"}, 5)
    assert not tasks_index._fits(head, {**scan, "tail": [{"body": "x"}]}, 5)
    assert not tasks_index._fits(head, {**scan, "title": None}, 5)
    assert not tasks_index._fits(head, {**scan, "reply_at": "now"}, 5)
    # A row `_row_prs` would lose its row on, or fail the whole build on.
    assert not tasks_index._fits(head, {**scan, "prs": [{"number": 3}]}, 5)
    assert not tasks_index._fits(head, {**scan, "prs": [{**pr, "repo": None}]}, 5)
    # A string here is a list of characters by the time teardown reads it.
    assert not tasks_index._fits(head, {**scan, "worktrees": "/r/.claude/worktrees/w"}, 5)
    assert not tasks_index._fits(head, {**scan, "gh_pr_tool_ids": [1]}, 5)


def test_adoption_takes_only_the_keys_this_derivation_knows(many, monkeypatch):
    import sqlite3

    one = sorted(many)[0]
    con = sqlite3.connect(tasks_index.path())
    (text,) = con.execute("SELECT scan FROM transcripts WHERE path=?", (one,)).fetchone()
    con.execute("UPDATE transcripts SET scan=? WHERE path=?",
                (text[:-1] + ', "a_key_of_another_derivation": 1}', one))
    con.commit()
    con.close()

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    cache = {}
    tasks_index.seed(cache, threading.Lock())

    from fused_render.server.routers import tasks as router
    assert set(cache[one]) == set(router._new_scan())


def test_prune_keeps_the_newest_other_index_however_old(state):
    """It is what the next stamp adopts from, and prune runs first."""
    tasks_index.seed({}, threading.Lock())  # creates the current file
    donor = _fake(state, "tasks-index-00000000000000aa.sqlite", 30)
    older = _fake(state, "tasks-index-00000000000000bb.sqlite", 45)
    tasks_index._pruned = False
    tasks_index._prune()
    assert donor.exists() and not older.exists()


def test_a_donor_this_sqlite_will_not_open_read_only_is_read_the_ordinary_way(
        many, monkeypatch):
    """Some SQLite builds refuse a WAL database opened read-only once its
    `-shm` is gone (macOS's own 3.51): adoption must not depend on the build."""
    import sqlite3

    real_connect = sqlite3.connect
    opened = []

    def connect(database, *args, **kwargs):
        opened.append((str(database), bool(kwargs.get("uri"))))
        if kwargs.get("uri") and "mode=ro" in str(database):
            raise sqlite3.OperationalError("unable to open database file")
        return real_connect(database, *args, **kwargs)
    monkeypatch.setattr(tasks_index.sqlite3, "connect", connect)
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)

    cache = {}
    tasks_index.seed(cache, threading.Lock())

    assert len(cache) == 20 and len(tasks_index.provisional()) == 20
    assert any(uri for _db, uri in opened), "read-only is tried first"


def test_a_donor_that_is_not_an_index_is_passed_over(state, monkeypatch):
    (state / "projects" / "p").mkdir(parents=True)
    for i in range(20):
        (state / "projects" / "p" / f"s{i:02d}.jsonl").write_text("x")
    (state / "tasks-index-00000000000000cc.sqlite").write_text("not a database")

    cache = {}
    assert tasks_index.seed(cache, threading.Lock()) == (0, 0)
    assert cache == {} and tasks_index.provisional() == []


def test_prune_and_adoption_rank_the_others_the_same_way(state):
    """By last WRITE, the `-wal` included: ranked by the main file alone, the
    prune could keep a staler index and delete the one adoption would pick."""
    tasks_index.seed({}, threading.Lock())  # creates the current file
    written_lately = _fake(state, "tasks-index-00000000000000aa.sqlite", 20)
    _fake(state, "tasks-index-00000000000000aa.sqlite-wal", 1)
    checkpointed_later = _fake(state, "tasks-index-00000000000000bb.sqlite", 16)

    assert [os.path.basename(p) for p in tasks_index._donors()] == [
        written_lately.name, checkpointed_later.name]
    tasks_index._pruned = False
    tasks_index._prune()
    assert written_lately.exists() and not checkpointed_later.exists()


def test_fits_wants_a_prompt_s_at_to_be_there():
    head = ["/cwd", 1.0, "p", "", None, True]
    scan = {"size": 5, "offset": 5, "count": 1, "tail": [{"body": "x", "anchor": "u", "at": None}]}
    assert tasks_index._fits(head, scan, 5)
    scan["tail"] = [{"body": "x", "anchor": "u"}]
    assert not tasks_index._fits(head, scan, 5)


def test_a_donor_row_that_is_not_text_costs_that_row_only(many, monkeypatch):
    import sqlite3

    odd = sorted(many)[0]
    con = sqlite3.connect(tasks_index.path())
    con.execute("UPDATE transcripts SET head=7 WHERE path=?", (odd,))
    con.commit()
    con.close()

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    cache = {}
    tasks_index.seed(cache, threading.Lock())

    assert odd not in cache and len(cache) == 19


def test_a_donor_that_can_supply_only_a_few_is_passed_over(many, monkeypatch):
    """Twenty transcripts missing, but only five of the donor's rows still
    match the disk: an ordinary launch (the rest are files no index holds or
    files that changed), not a new stamp. Nothing is adopted, nothing deferred."""
    for path in sorted(many)[5:]:
        with open(path, "a") as f:
            f.write("grew")

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    cache = {}
    assert tasks_index.seed(cache, threading.Lock()) == (0, 0)

    assert cache == {} and tasks_index.provisional() == []


def test_a_donor_passed_over_is_not_read_in_full(many, monkeypatch):
    import sqlite3

    for path in sorted(many)[5:]:
        with open(path, "a") as f:
            f.write("grew")
    asked = []
    real_connect = sqlite3.connect

    class Spy:
        def __init__(self, con):
            self.con = con

        def execute(self, sql, *args):
            asked.append(sql)
            return self.con.execute(sql, *args)

        def close(self):
            self.con.close()

    def connect(database, *args, **kwargs):
        con = real_connect(database, *args, **kwargs)
        return Spy(con) if "aaaa" in str(database) else con
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: B)
    monkeypatch.setattr(tasks_index.sqlite3, "connect", connect)

    tasks_index.seed({}, threading.Lock())

    assert asked and all("scan" not in sql for sql in asked)
