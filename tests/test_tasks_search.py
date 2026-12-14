"""tasks_search: the transcript index behind `GET /api/tasks/search`.

Every transcript is under tmp_path; nothing reads the real ~/.claude. Passes
are run synchronously (`tasks_search.sync()`), never by waiting on the
background thread a search starts.
"""
import json
import os

import pytest
from fastapi.testclient import TestClient

from fused_render import tasks_search, tasks_store
from fused_render.server import create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))


@pytest.fixture(autouse=True)
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state" / "claude-sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    # A pass is never started behind a test's back: the endpoint tests run
    # `sync()` themselves and the next search must not race another one.
    monkeypatch.setattr(tasks_search, "FRESH_AFTER_SEC", 1e9)
    tasks_mod.reset_cache()
    tasks_store._HEAD_CACHE.clear()
    yield
    tasks_mod.reset_cache()
    tasks_store._HEAD_CACHE.clear()


@pytest.fixture(autouse=True)
def no_real_wake(monkeypatch):
    from fused_render import schedule_wake
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)


def _user(text, i=0):
    return {"type": "user", "uuid": f"u{i}", "timestamp": "2026-12-09T10:00:00Z",
            "cwd": "/tmp/proj",
            "message": {"role": "user", "content": [{"type": "text", "text": text}]}}


def _assistant(*blocks, i=0):
    return {"type": "assistant", "uuid": f"a{i}", "timestamp": "2026-12-09T10:00:01Z",
            "message": {"role": "assistant", "content": list(blocks)}}


def _tool_result(text, i=0):
    return {"type": "user", "uuid": f"t{i}", "timestamp": "2026-12-09T10:00:02Z",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "x",
                 "content": [{"type": "text", "text": text}]}]}}


def _line(record):
    # Compact, like Claude Code writes it: the byte screens look for that.
    return json.dumps(record, separators=(",", ":")) + "\n"


def _write(projects_dir, sid, records, bucket="-tmp-proj"):
    d = projects_dir / bucket
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"{sid}.jsonl"
    p.write_text("".join(_line(r) for r in records))
    return p


def _keys(*paths):
    return {str(p): os.path.splitext(os.path.basename(p))[0] for p in paths}


def _rows():
    con = tasks_search._connect()
    try:
        return con.execute("SELECT COUNT(*) FROM msgs").fetchone()[0]
    finally:
        con.close()


def test_only_conversation_text_is_extracted():
    assert tasks_search.line_text(_line(_user("hello there")).encode()) == "hello there"
    # Machinery prefixes come off, as the listing strips them.
    wrapped = "<live-app-state>{}</live-app-state>\nthe words"
    assert tasks_search.line_text(_line(_user(wrapped)).encode()) == "the words"
    assert tasks_search.line_text(
        _line(_assistant({"type": "text", "text": "an answer"})).encode()) == "an answer"
    # Tool calls, thinking and tool results carry no conversation.
    assert tasks_search.line_text(_line(_assistant(
        {"type": "tool_use", "id": "x", "name": "Bash", "input": {"command": "ls"}})).encode()) == ""
    assert tasks_search.line_text(_line(_assistant(
        {"type": "thinking", "thinking": "secret"})).encode()) == ""
    assert tasks_search.line_text(_line(_tool_result("tool output")).encode()) == ""
    sidechain = dict(_user("a subagent brief"), isSidechain=True)
    assert tasks_search.line_text(_line(sidechain).encode()) == ""
    # Control characters never reach the index (\x02/\x03 are the snippet's
    # highlight markers); tabs and newlines are prose and stay.
    assert tasks_search.line_text(
        _line(_user("a\x02b\x03c\x00d\tz")).encode()) == "abcd\tz"


def test_tool_result_lines_are_skipped_before_parsing(monkeypatch):
    calls = []
    real = json.loads
    monkeypatch.setattr(tasks_search.json, "loads", lambda b: calls.append(b) or real(b))
    assert tasks_search.line_text(_line(_tool_result("needle")).encode()) == ""
    assert calls == []


def test_append_reads_only_the_new_bytes(projects_dir):
    p = _write(projects_dir, "s1", [_user("first alpha message"),
                                    _assistant({"type": "text", "text": "reply bravo"}, i=1)])
    assert tasks_search.sync() == 1
    assert _rows() == 2
    with open(p, "a") as fh:
        fh.write(_line(_user("later charlie words", i=2)))
    assert tasks_search.sync() == 1
    assert _rows() == 3  # appended, not re-indexed from the top
    keys = _keys(p)
    assert [h["key"] for h in tasks_search.search("charlie", keys)] == ["s1"]
    assert [h["key"] for h in tasks_search.search("ALPHA", keys)] == ["s1"]
    assert tasks_search.sync() == 0  # nothing moved, nothing read


def test_a_half_written_line_waits_for_its_newline(projects_dir):
    p = _write(projects_dir, "s1", [_user("whole line")])
    with open(p, "a") as fh:
        fh.write(_line(_user("partial delta", i=1))[:-10])
    tasks_search.sync()
    assert tasks_search.search("delta", _keys(p)) == []
    with open(p, "a") as fh:
        fh.write(_line(_user("partial delta", i=1))[-10:])
    tasks_search.sync()
    assert [h["key"] for h in tasks_search.search("delta", _keys(p))] == ["s1"]


def test_a_rewrite_reindexes_the_file(projects_dir):
    p = _write(projects_dir, "s1", [_user("old echo text"), _user("more old text", i=1)])
    tasks_search.sync()
    # Shrunk: the old rows go.
    p.write_text(_line(_user("new foxtrot")))
    tasks_search.sync()
    assert tasks_search.search("echo", _keys(p)) == []
    assert tasks_search.search("foxtrot", _keys(p))
    assert _rows() == 1
    # Rewritten LONGER with a different head: the guard bytes no longer match,
    # so it is not mistaken for an append.
    p.write_text(_line(_user("golf replaces it all")) + _line(_user("and hotel", i=1)))
    tasks_search.sync()
    assert tasks_search.search("foxtrot", _keys(p)) == []
    assert tasks_search.search("hotel", _keys(p))
    assert _rows() == 2


def test_a_long_tool_result_is_skipped_without_buffering_it(projects_dir, monkeypatch):
    # Reads of 64 bytes: the tool result spans many of them, and is dropped
    # from its head, not held until its newline.
    monkeypatch.setattr(tasks_search, "_CHUNK", 64)
    p = _write(projects_dir, "s1", [_user("before kilo"), _tool_result("y" * 2000, i=1),
                                    _user("after lima", i=2)])
    seen = []
    real = tasks_search.line_message
    monkeypatch.setattr(tasks_search, "line_message", lambda b: seen.append(len(b)) or real(b))
    tasks_search.sync()
    assert max(seen) < 1000
    assert tasks_search.search("kilo", _keys(p)) and tasks_search.search("lima", _keys(p))
    assert _rows() == 2
    # Unfinished at the end of the file: the offset waits at its start, so the
    # line's tail is never read as a line of its own.
    with open(p, "a") as fh:
        fh.write(_line(_tool_result("z" * 2000, i=3))[:-5])
    tasks_search.sync()
    with open(p, "a") as fh:
        fh.write(_line(_tool_result("z" * 2000, i=3))[-5:] + _line(_user("then mike", i=4)))
    tasks_search.sync()
    assert tasks_search.search("mike", _keys(p))
    assert _rows() == 3


def test_a_running_pass_reports_refreshing():
    assert tasks_search.status()["refreshing"] is False
    tasks_search._thread = object()  # what `ensure_fresh` holds while a pass runs
    try:
        assert tasks_search.status()["refreshing"] is True
    finally:
        tasks_search._thread = None


def test_the_reader_opens_a_path_that_needs_quoting(projects_dir, tmp_path, monkeypatch):
    # A space and `#` still need quoting, and both are legal on Windows.
    d = tmp_path / "state dir #1"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    p = _write(projects_dir, "s1", [_user("november words")])
    tasks_search.sync()
    hits, ready, failed = tasks_search.query("november", _keys(p))
    assert [h["key"] for h in hits] == ["s1"] and ready and not failed


def test_a_deleted_transcript_takes_its_rows(projects_dir):
    p = _write(projects_dir, "s1", [_user("india words")])
    tasks_search.sync()
    p.unlink()
    tasks_search.sync()
    assert _rows() == 0


def test_short_queries_and_unknown_files_answer_nothing(projects_dir):
    p = _write(projects_dir, "s1", [_user("ab juliet")])
    tasks_search.sync()
    assert tasks_search.search("ab", _keys(p)) == []
    assert tasks_search.search("  j ", _keys(p)) == []
    # A file that is no task's (not in the map) answers nothing.
    assert tasks_search.search("juliet", {}) == []
    assert tasks_search.search("juliet", {"/elsewhere.jsonl": "x"}) == []


def test_queries_never_create_or_wait_for_the_file(projects_dir):
    p = _write(projects_dir, "s1", [_user("oscar words")])
    # No pass has run: not ready, no hits, and the search did not create it.
    assert tasks_search.query("oscar", _keys(p)) == ([], False, False)
    assert not os.path.exists(tasks_search.path())
    tasks_search.sync()
    hits, ready, failed = tasks_search.query("oscar", _keys(p))
    assert [h["key"] for h in hits] == ["s1"] and ready and not failed


def test_a_failed_pass_ends_building_with_an_error(monkeypatch):
    def boom():
        raise RuntimeError("disk on fire")
    monkeypatch.setattr(tasks_search, "sync", boom)
    tasks_search._run()  # what the background thread runs, called inline
    assert tasks_search.status()["building"] is False
    assert tasks_search.status()["error"] is True


def test_a_retry_clears_the_last_failure_as_it_starts(monkeypatch):
    # While the retry runs the answer is `refreshing`, not `error`: the page
    # keeps asking, and sees what the retry finds.
    import threading
    gate = threading.Event()
    monkeypatch.setattr(tasks_search, "FRESH_AFTER_SEC", 0.0)
    with tasks_search._STATE:
        tasks_search._failed = True
    monkeypatch.setattr(tasks_search, "sync", gate.wait)
    tasks_search.ensure_fresh()
    try:
        status = tasks_search.status()
        assert status["error"] is False and status["refreshing"] is True
    finally:
        gate.set()
        tasks_search.reset()


def test_snippet_is_one_line_around_the_match():
    body = "line one\n\n" + "x " * 80 + "\x02Needle\x03 tail\nend"
    out = tasks_search.snippet(body)
    assert "\n" not in out and "  " not in out
    assert "Needle" in out and "\x02" not in out
    assert out.startswith("…") and len(out) <= tasks_search.SNIPPET_CHARS + 2


def test_endpoint_maps_hits_to_listing_keys(projects_dir, tmp_path):
    a = _write(projects_dir, "sess-a", [
        _user("first prompt"), _tool_result("kilo in a tool result", i=1),
        _assistant({"type": "text", "text": "Claude said lima here"}, i=2)])
    # ONE SESSION, TWO FILES (routers/tasks._collect): the conversation in the
    # worktree bucket, and the stub the CLI re-creates under the original cwd,
    # which holds no conversation rows. Only the file the listing picked counts.
    b = _write(projects_dir, "sess-b", [_user("mike in the worktree")],
               bucket="-tmp-proj--claude-worktrees-x")
    stub = projects_dir / "-tmp-proj" / "sess-b.jsonl"
    record = _user("november only in the stub")
    del record["uuid"]
    stub.write_text(_line(record))
    tasks_search.sync()
    client = TestClient(create_app(start_dir=str(tmp_path)))

    body = client.get("/api/tasks/search", params={"q": "lima"}).json()
    assert body["building"] is False and body["error"] is False
    assert body["total"] == body["indexed"] == 3
    assert [h["key"] for h in body["hits"]] == ["sess-a"]
    assert "lima" in body["hits"][0]["snippet"]

    assert client.get("/api/tasks/search", params={"q": "kilo"}).json()["hits"] == []
    assert [h["key"] for h in client.get(
        "/api/tasks/search", params={"q": "mike"}).json()["hits"]] == ["sess-b"]
    assert client.get("/api/tasks/search", params={"q": "november"}).json()["hits"] == []
    assert client.get("/api/tasks/search", params={"q": "li"}).json()["hits"] == []
    assert {str(a), str(b)} <= set(tasks_store.transcripts())


def test_tokens_parse_like_the_page():
    assert tasks_search.parse_query('  Deploy  "the CAFÉ   menu" deploy ab') == [
        "deploy", "the cafe menu", "ab"]
    # A word and the same word quoted are two tokens, as the page parses them.
    assert tasks_search.parse_query('deploy "deploy" zebra deploy') == ["deploy", "deploy", "zebra"]
    assert tasks_search.parse_query('"half typed') == ["half typed"]
    assert tasks_search.lookup_tokens("ab deploy xyz") == ["deploy", "xyz"]
    assert tasks_search.lookup_tokens("x" * 500) == ["x" * tasks_search.MAX_QUERY]
    assert tasks_search.lookup_tokens("") == []


def test_a_token_sent_twice_is_answered_at_both_positions(projects_dir):
    # `deploy "deploy" zebra` is three tokens on the page; a hit's indexes are
    # its positions, so `zebra` must come back as 2, never as 1 ("deploy").
    p = _write(projects_dir, "s", [_user("zebra crossing")])
    q = _write(projects_dir, "t", [_user("deploy it"), _user("zebra too", i=1)])
    tasks_search.sync()
    by = {h["key"]: h for h in tasks_search.search('deploy "deploy" zebra', _keys(p, q))}
    assert by["s"]["tokens"] == [2]
    assert by["t"]["tokens"] == [0, 1, 2] and by["t"]["count"] == 2
    msgs = tasks_search.task_messages('deploy "deploy" zebra', str(q))[0]
    assert sorted(m["tokens"] for m in msgs) == [[0, 1], [2]]


def test_accents_fold_on_a_sqlite_without_remove_diacritics(projects_dir, monkeypatch):
    # sqlite < 3.45 rejects the option: the pass indexes folded text itself,
    # and the snippet still reads the words as said.
    monkeypatch.setattr(tasks_search, "_tokenizer", lambda con: "trigram case_sensitive 0")
    p = _write(projects_dir, "s", [_user("the Café menu is ready")])
    tasks_search.sync()
    keys = _keys(p)
    [hit] = tasks_search.search('"cafe menu"', keys)
    assert hit["key"] == "s" and "Café menu" in hit["snippet"]
    assert [h["key"] for h in tasks_search.search("CAFÉ", keys)] == ["s"]
    [msg] = tasks_search.task_messages("cafe", str(p))[0]
    assert "Café" in msg["snippet"]


def test_erase_takes_the_conversation_out_of_the_index(projects_dir, state_dir, tmp_path):
    p = _write(projects_dir, "sess-a", [_user("romeo words"), _user("more romeo", i=1)])
    keep = _write(projects_dir, "sess-b", [_user("romeo elsewhere")])
    tasks_search.sync()
    # Another build's index is never opened by this erase: it gets a marker.
    other = state_dir / "tasks-search-0000000000000000.sqlite"
    other.write_bytes(open(tasks_search.path(), "rb").read())
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert {h["key"] for h in client.get("/api/tasks/search", params={"q": "romeo"}).json()["hits"]} \
        == {"sess-a", "sess-b"}
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200 and not p.exists()
    # Gone from the index before the erase answered, without another pass.
    assert _rows() == 1
    con = tasks_search._connect()
    try:
        assert [row[0] for row in con.execute("SELECT path FROM files")] == [str(keep)]
    finally:
        con.close()
    import sqlite3
    con = sqlite3.connect(str(other))
    try:
        assert con.execute("SELECT COUNT(*) FROM msgs").fetchone()[0] == 3
    finally:
        con.close()
    [(_name, sid, path)] = tasks_search._forget_markers()
    assert sid == "sess-a" and path == str(p)


def test_forget_leaves_no_copy_of_the_words_on_disk(projects_dir, state_dir):
    # Not just the rows: the FTS segments, freed pages and WAL frames that
    # held the text are scrubbed too (review, PR #2797).
    word = b"quixoticzephyr"
    _write(projects_dir, "sess-a", [_user("the quixoticzephyr plan"),
                                    _user("quixoticzephyr again", i=1)])
    keep = _write(projects_dir, "sess-b", [_user("other words")])
    # A connection held open, as a live server holds one: the WAL is not
    # folded back and removed on the last close.
    import sqlite3
    tasks_search.sync()
    held = sqlite3.connect(tasks_search.path())
    held.execute("SELECT COUNT(*) FROM files").fetchone()
    try:
        _write(projects_dir, "sess-c", [_user("third quixoticzephyr")])
        tasks_search.sync()

        def on_disk() -> bool:
            return any(word in (state_dir / n).read_bytes()
                       for n in os.listdir(state_dir) if n.startswith("tasks-search-"))

        assert on_disk()
        for sid in ("sess-a", "sess-c"):
            gone = projects_dir / "-tmp-proj" / f"{sid}.jsonl"
            gone.unlink()
            tasks_search.forget(sid, str(gone))
        assert not on_disk()
        assert tasks_search.search("other", _keys(keep))
        if sqlite3.sqlite_version_info >= (3, 44):
            row = held.execute("SELECT v FROM docs_config WHERE k='secure-delete'").fetchone()
            assert row and row[0] == 1
    finally:
        held.close()


def test_forget_drops_its_own_index_when_it_cannot_edit_it(state_dir):
    junk = state_dir / os.path.basename(tasks_search.path())
    junk.write_bytes(b"not a database")
    tasks_search.forget("sess-a")
    assert not junk.exists()


def test_secure_delete_is_on_from_the_first_connection(projects_dir, state_dir):
    # A rewritten transcript's old words leave the segments at the next pass,
    # not only after the first erase switched the option on (review, #2797).
    import sqlite3
    if sqlite3.sqlite_version_info < (3, 44):
        pytest.skip("FTS5 secure-delete needs sqlite 3.44")
    word = b"gossamerquokka"
    p = _write(projects_dir, "sess-a", [_user("the gossamerquokka plan")])
    tasks_search.sync()
    con = tasks_search._connect()
    try:
        assert con.execute("SELECT v FROM docs_config WHERE k='secure-delete'").fetchone()[0] == 1
    finally:
        con.close()
    p.write_text(_line(_user("something else entirely")))  # shorter: re-indexed whole
    tasks_search.sync()
    con = sqlite3.connect(tasks_search.path())
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.close()
    assert word not in open(tasks_search.path(), "rb").read()


def test_the_fingerprint_names_the_sqlite_library(monkeypatch):
    import sqlite3
    before = tasks_search.path()
    monkeypatch.setattr(tasks_search, "_stamp", None)
    monkeypatch.setattr(sqlite3, "sqlite_version", "3.0.0")
    assert tasks_search.path() != before


def test_forget_waits_for_a_running_pass(projects_dir, state_dir, monkeypatch):
    # A forget during a pass stops it between two files and runs after it:
    # never deleting the live file, never a stall on the pass's lock.
    import threading
    for i in range(6):
        _write(projects_dir, f"sess-{i}", [_user(f"walrus number {i}")])
    tasks_search.sync()  # the file exists; the next pass re-reads appended files
    for i in range(6):
        with open(projects_dir / "-tmp-proj" / f"sess-{i}.jsonl", "a") as fh:
            fh.write(_line(_user("walrus again", i=1)))
    entered, release = threading.Event(), threading.Event()
    real = tasks_search._index_one
    order = []

    def slow(*a, **k):
        order.append("index")
        entered.set()
        release.wait(5)
        return real(*a, **k)

    monkeypatch.setattr(tasks_search, "_index_one", slow)
    real_scrub = tasks_search._scrub
    # Recorded inside the lock: the stopped pass resumes after the forget
    # (`_resume_locked`) and indexes again.
    monkeypatch.setattr(tasks_search, "_scrub",
                        lambda *a, **k: (order.append("forget"), real_scrub(*a, **k))[1])
    pass_thread = threading.Thread(target=tasks_search.sync)
    pass_thread.start()
    assert entered.wait(5)
    gone = projects_dir / "-tmp-proj" / "sess-0.jsonl"
    gone.unlink()
    forgot = threading.Thread(target=tasks_search.forget, args=("sess-0", str(gone)))
    forgot.start()
    for _ in range(100):  # forget asks the pass to stop
        if tasks_search._YIELD.is_set():
            break
        threading.Event().wait(0.01)
    release.set()
    pass_thread.join(5)
    forgot.join(5)
    # The pass stopped after the file it was on, then the forget ran.
    assert order[:2] == ["index", "forget"]
    tasks_search.reset()  # the resumed pass, done
    assert os.path.exists(tasks_search.path())  # the live file is kept
    keys = _keys(*[projects_dir / "-tmp-proj" / f"sess-{i}.jsonl" for i in range(6)])
    assert {h["key"] for h in tasks_search.search("walrus", keys)} == {f"sess-{i}" for i in range(1, 6)}


def test_a_pass_an_erase_stopped_runs_again_after_it(projects_dir, state_dir, monkeypatch):
    # Bugbot, #2924: a re-ask never starts a pass, so the stopped one must
    # resume by itself, or the files it had not reached stay stale.
    import threading
    for i in range(4):
        _write(projects_dir, f"sess-{i}", [_user(f"heron number {i}")])
    tasks_search.sync()
    for i in range(4):
        with open(projects_dir / "-tmp-proj" / f"sess-{i}.jsonl", "a") as fh:
            fh.write(_line(_user("heron appended", i=1)))
    entered, release = threading.Event(), threading.Event()
    real = tasks_search._index_one
    first = []

    def slow(*a, **k):
        if not first:
            first.append(1)
            entered.set()
            release.wait(5)
        return real(*a, **k)

    monkeypatch.setattr(tasks_search, "_index_one", slow)
    monkeypatch.setattr(tasks_search, "FRESH_AFTER_SEC", 0.0)
    tasks_search.ensure_fresh()
    assert entered.wait(5)
    monkeypatch.setattr(tasks_search, "FRESH_AFTER_SEC", 1e9)  # no search starts one
    forgot = threading.Thread(target=tasks_search.forget, args=("sess-x",))
    forgot.start()
    for _ in range(200):
        if tasks_search._YIELD.is_set():
            break
        threading.Event().wait(0.01)
    release.set()
    forgot.join(5)
    for _ in range(500):  # the resumed pass, on its own
        with tasks_search._STATE:
            idle = tasks_search._thread is None
        if idle and not tasks_search._unfinished:
            break
        threading.Event().wait(0.01)
    keys = _keys(*[projects_dir / "-tmp-proj" / f"sess-{i}.jsonl" for i in range(4)])
    assert {h["key"] for h in tasks_search.search("appended", keys)} == {f"sess-{i}" for i in range(4)}


def test_a_blocked_checkpoint_is_retried_not_answered_by_deleting(projects_dir, state_dir, monkeypatch):
    _write(projects_dir, "sess-a", [_user("narwhal words")])
    keep = _write(projects_dir, "sess-b", [_user("narwhal too")])
    tasks_search.sync()
    real = tasks_search._checkpoint
    monkeypatch.setattr(tasks_search, "_checkpoint", lambda con: False)
    (projects_dir / "-tmp-proj" / "sess-a.jsonl").unlink()
    tasks_search.forget("sess-a")
    assert os.path.exists(tasks_search.path())
    assert tasks_search._read_pending() == {os.path.basename(tasks_search.path()): "checkpoint"}
    assert {h["key"] for h in tasks_search.search("narwhal", _keys(keep))} == {"sess-b"}
    monkeypatch.setattr(tasks_search, "_checkpoint", real)
    tasks_search.redo_pending().join(5)
    assert tasks_search._read_pending() == {}
    assert not [n for n in os.listdir(state_dir) if ".pending-" in n]


def _as(monkeypatch, stamp):
    """Run as the process of build `stamp`: every build sharing the state dir
    has its own index file (the installed app beside a dev server)."""
    monkeypatch.setattr(tasks_search, "_stamp", stamp * 16)
    tasks_search.reset()
    return tasks_search.path()


def test_an_erase_never_opens_another_builds_index_and_it_catches_up(projects_dir, state_dir, monkeypatch):
    # Two processes, two stamps, one state dir (review, #2924): A's erase only
    # writes a marker; B applies it to ITS index at its next pass.
    import sqlite3
    word = b"zanzibarquokka"
    _write(projects_dir, "sess-a", [_user("the zanzibarquokka plan")])
    keep = _write(projects_dir, "sess-b", [_user("zanzibar other words")])
    b_file = _as(monkeypatch, "b")
    tasks_search.sync()
    a_file = _as(monkeypatch, "a")
    tasks_search.sync()
    opened = []
    real_connect = sqlite3.connect
    monkeypatch.setattr(tasks_search.sqlite3, "connect",
                        lambda target, *a, **k: (opened.append(str(target)), real_connect(target, *a, **k))[1])
    (projects_dir / "-tmp-proj" / "sess-a.jsonl").unlink()
    tasks_search.forget("sess-a", str(projects_dir / "-tmp-proj" / "sess-a.jsonl"))
    assert opened and all(b_file not in o for o in opened)
    assert word not in open(a_file, "rb").read()
    monkeypatch.setattr(tasks_search.sqlite3, "connect", real_connect)
    assert word in open(b_file, "rb").read() + (open(b_file + "-wal", "rb").read() if os.path.exists(b_file + "-wal") else b"")
    _as(monkeypatch, "b")
    tasks_search.sync()  # B's next pass
    on_disk = open(b_file, "rb").read() + (open(b_file + "-wal", "rb").read() if os.path.exists(b_file + "-wal") else b"")
    assert word not in on_disk
    assert {h["key"] for h in tasks_search.search("zanzibar", _keys(keep))} == {"sess-b"}
    con = real_connect(b_file)
    try:
        assert con.execute("SELECT COUNT(*) FROM forgot").fetchone()[0] == 1
    finally:
        con.close()


def test_another_builds_live_index_is_never_deleted_for_being_outranked(projects_dir, state_dir, monkeypatch):
    _write(projects_dir, "sess-a", [_user("yellow words")])
    files = []
    for stamp in "bcdefg":  # many builds, all written recently
        files.append(_as(monkeypatch, stamp))
        tasks_search.sync()
    stale = _as(monkeypatch, "h")
    tasks_search.sync()
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(stale + suffix):
            os.utime(stale + suffix, (1, 1))  # nothing wrote it for 14 days
    _as(monkeypatch, "a")
    monkeypatch.setattr(tasks_search, "_pruned", False)
    tasks_search.sync()  # this build's first connection prunes
    assert all(os.path.exists(f) for f in files)
    assert not os.path.exists(stale)
    tasks_search.forget("sess-z")  # an erase deletes nobody's file
    assert all(os.path.exists(f) for f in files)


def test_prune_takes_a_deleted_builds_pending_marks_with_it(projects_dir, state_dir, monkeypatch):
    _write(projects_dir, "sess-a", [_user("teal words")])
    stale = _as(monkeypatch, "h")
    tasks_search.sync()
    tasks_search._mark_pending(os.path.basename(stale), "checkpoint")
    os.utime(stale, (1, 1))
    _as(monkeypatch, "a")
    # Another build's marks alone never start this build's catch-up.
    assert tasks_search.redo_pending() is None
    monkeypatch.setattr(tasks_search, "_pruned", False)
    tasks_search.sync()
    assert not os.path.exists(stale)
    assert not [n for n in os.listdir(state_dir) if ".pending-" in n]


def test_an_open_index_is_never_pruned_however_old(projects_dir, state_dir, monkeypatch):
    # sqlite drops the SHM on a clean close: one there means a connection
    # holds the file — maybe a build whose passes found nothing for weeks.
    import sqlite3
    _write(projects_dir, "sess-a", [_user("plum words")])
    other = _as(monkeypatch, "h")
    tasks_search.sync()
    held = sqlite3.connect(other)
    held.execute("SELECT COUNT(*) FROM files").fetchone()
    try:
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(other + suffix):
                os.utime(other + suffix, (1, 1))
        assert os.path.exists(other + "-shm")
        _as(monkeypatch, "a")
        monkeypatch.setattr(tasks_search, "_pruned", False)
        tasks_search.sync()
        assert os.path.exists(other)
    finally:
        held.close()


def test_an_index_unused_past_the_markers_life_is_rebuilt(projects_dir, state_dir, monkeypatch):
    # An erase whose marker expired while this index sat unused must not
    # come back from it: rebuilt before it is used.
    word = b"saffronkestrel"
    p = _write(projects_dir, "sess-a", [_user("the saffronkestrel note")])
    tasks_search.sync()
    p.unlink()  # erased elsewhere; its marker long gone
    full = tasks_search.path()
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(full + suffix):
            os.utime(full + suffix, (1, 1))
    tasks_search.reset()
    thread = tasks_search.redo_pending()  # the startup catch-up drops it
    assert thread is not None
    thread.join(5)
    assert not os.path.exists(full)
    # …and a process that searches first drops it before reading it, too.
    p2 = _write(projects_dir, "sess-b", [_user("the saffronkestrel again")])
    tasks_search.sync()
    p2.unlink()
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(full + suffix):
            os.utime(full + suffix, (1, 1))
    tasks_search.reset()
    tasks_search._connect().close()
    assert word not in open(full, "rb").read() and _rows() == 0


def test_a_mark_from_a_failed_scrub_is_applied_at_the_next_pass(projects_dir, state_dir, monkeypatch):
    word = b"cobaltheron"
    _write(projects_dir, "sess-a", [_user("the cobaltheron note")])
    tasks_search.sync()
    con = tasks_search._connect()
    con.execute("CREATE TABLE IF NOT EXISTS forgot (marker TEXT PRIMARY KEY)")
    con.close()
    tasks_search._write_forget("sess-a", None)  # as a scrub that never ran
    (projects_dir / "-tmp-proj" / "sess-a.jsonl").unlink()
    tasks_search.redo_pending().join(5)  # startup catch-up applies it
    assert word not in open(tasks_search.path(), "rb").read()
    assert _rows() == 0


def test_parallel_forgets_keep_the_pass_stopped_until_the_last_one(projects_dir, state_dir, monkeypatch):
    # One forget ending must not clear the stop another is still waiting on.
    import threading
    _write(projects_dir, "sess-a", [_user("violet words")])
    tasks_search.sync()
    gates = [threading.Event(), threading.Event()]
    inside = [threading.Event(), threading.Event()]
    calls = []
    real = tasks_search._scrub

    def slow(*a, **k):
        n = len(calls)
        calls.append(n)
        inside[n].set()
        gates[n].wait(5)
        return real(*a, **k)

    monkeypatch.setattr(tasks_search, "_scrub", slow)
    a = threading.Thread(target=tasks_search.forget, args=("sess-x",))
    a.start()
    assert inside[0].wait(5)
    b = threading.Thread(target=tasks_search.forget, args=("sess-y",))
    b.start()
    for _ in range(200):
        if tasks_search._forgetting == 2:
            break
        threading.Event().wait(0.01)
    assert tasks_search._forgetting == 2
    gates[0].set()
    a.join(5)
    assert tasks_search._YIELD.is_set()  # B is still waiting: a pass must keep stopping
    assert inside[1].wait(5)
    gates[1].set()
    b.join(5)
    assert not tasks_search._YIELD.is_set() and tasks_search._forgetting == 0


def test_pending_marks_from_many_writers_are_all_kept(state_dir):
    # Processes of one stamp share its pending marks: none is lost.
    import threading
    me = os.path.basename(tasks_search.path())
    threads = [threading.Thread(target=tasks_search._mark_pending, args=(me, "checkpoint")) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len([n for n in os.listdir(state_dir) if n.startswith(me + ".pending-")]) == 12
    tasks_search._mark_pending("tasks-search-0000000000000000.sqlite", "unlink")
    assert tasks_search._read_pending() == {me: "checkpoint"}  # another stamp's is not ours


def test_a_mark_written_during_a_redo_stays(projects_dir, state_dir, monkeypatch):
    _write(projects_dir, "sess-a", [_user("indigo words")])
    tasks_search.sync()
    me = os.path.basename(tasks_search.path())
    tasks_search._mark_pending(me, "checkpoint")
    real = tasks_search._checkpoint

    def and_another(con):
        tasks_search._mark_pending(me, "checkpoint")  # another process, meanwhile
        return real(con)

    monkeypatch.setattr(tasks_search, "_checkpoint", and_another)
    tasks_search._redo_pending()
    assert len([n for n in os.listdir(state_dir) if ".pending-" in n]) == 1


def test_a_redo_never_deletes_a_file_it_cannot_open(projects_dir, state_dir, monkeypatch):
    import sqlite3
    _write(projects_dir, "sess-a", [_user("amber words")])
    tasks_search.sync()
    me = os.path.basename(tasks_search.path())
    tasks_search._mark_pending(me, "checkpoint")

    def locked(*a, **k):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(tasks_search.sqlite3, "connect", locked)
    tasks_search._redo_pending()
    assert os.path.exists(tasks_search.path())
    assert tasks_search._read_pending() == {me: "checkpoint"}


def test_the_startup_catch_up_never_blocks_warm(projects_dir, state_dir):
    import time as _time
    _write(projects_dir, "sess-a", [_user("ochre words")])
    tasks_search.sync()
    tasks_search._write_forget("sess-a", None)
    assert tasks_search._LOCK.acquire(timeout=5)  # a pass running
    try:
        t0 = _time.monotonic()
        thread = tasks_search.redo_pending()
        assert thread is not None and _time.monotonic() - t0 < 0.5 and thread.is_alive()
    finally:
        tasks_search._LOCK.release()
    thread.join(5)
    assert _rows() == 0


def test_a_file_the_os_will_not_delete_is_deleted_later(state_dir, monkeypatch):
    own = state_dir / os.path.basename(tasks_search.path())
    own.write_bytes(b"x")
    real = os.unlink

    def locked(p, *a, **k):
        if str(p) == str(own):
            raise PermissionError("in use")
        return real(p, *a, **k)

    monkeypatch.setattr(os, "unlink", locked)
    tasks_search.forget("sess-a")
    assert own.exists() and tasks_search._read_pending() == {own.name: "unlink"}
    monkeypatch.setattr(os, "unlink", real)
    tasks_search.redo_pending().join(5)
    assert not own.exists() and tasks_search._read_pending() == {}


def test_a_re_ask_starts_a_pass_when_none_ever_ran(projects_dir, tmp_path, monkeypatch):
    # A page still polling (`refresh=0`) a process that never built the index
    # (restarted, or the file deleted) must not read "building" forever.
    _write(projects_dir, "sess-a", [_user("oscar words")])
    client = TestClient(create_app(start_dir=str(tmp_path)))
    started = []
    monkeypatch.setattr(tasks_search, "ensure_fresh", lambda: started.append(1))
    r = client.get("/api/tasks/search", params={"q": "oscar", "refresh": "0"})
    assert r.status_code == 200 and r.json()["building"] is True
    assert started == [1]


def test_each_token_is_answered_anywhere_in_the_thread(projects_dir):
    # Two words in two DIFFERENT messages of one conversation: each token is
    # held, so the page can AND them; a third task holds only one.
    a = _write(projects_dir, "a", [
        _user("please deploy it", i=0),
        _assistant({"type": "text", "text": "rolled back the canary"}, i=1),
        _user("deploy again", i=2)])
    b = _write(projects_dir, "b", [_user("only a deploy here")])
    tasks_search.sync()
    hits, ready, failed = tasks_search.query("deploy canary", _keys(a, b))
    assert ready and not failed
    by = {h["key"]: h for h in hits}
    assert by["a"]["tokens"] == [0, 1] and by["b"]["tokens"] == [0]
    # In a the two never meet in one message: the count is every message
    # holding either (what its accordion lists), and the snippet is its
    # newest message holding either.
    assert by["a"]["count"] == 3 and by["b"]["count"] == 1
    msgs, total, _, _ = tasks_search.task_messages("deploy canary", str(a))
    assert total == 3 and len(msgs) == 3
    assert by["a"]["snippet"] == "deploy again"
    p = _write(projects_dir, "c", [_user("deploy the canary now"), _user("deploy later", i=1),
                                   _user("canary and deploy again", i=2)])
    tasks_search.sync()
    [c] = tasks_search.search("deploy canary", _keys(p))
    assert c["tokens"] == [0, 1] and c["count"] == 2
    assert c["snippet"] == "canary and deploy again"


def test_limit_keeps_the_tasks_holding_every_token(projects_dir):
    # Many newer tasks hold only the common word; the one older task holding
    # both must survive a limit of one.
    old = _write(projects_dir, "old", [_user("the rare zebra")])
    newer = [_write(projects_dir, f"n{i}", [_user(f"the common {i}")]) for i in range(5)]
    tasks_search.sync()
    hits = tasks_search.search("the zebra", _keys(old, *newer), limit=1)
    assert hits[0]["key"] == "old" and hits[0]["tokens"] == [0, 1] and hits[0]["snippet"]
    # …and the limit cuts only the snippets: every task holding a token is
    # still answered, so the page's AND never hides one (review, #2924).
    assert {h["key"] for h in hits} == {"old", *(f"n{i}" for i in range(5))}
    assert all(h["snippet"] == "" and h["tokens"] == [0] for h in hits[1:])


def test_a_quoted_phrase_is_exact_and_accents_fold(projects_dir):
    p = _write(projects_dir, "s", [_user("the Café menu is ready"),
                                   _user("menu, then café", i=1)])
    tasks_search.sync()
    keys = _keys(p)
    assert [h["key"] for h in tasks_search.search('"cafe menu"', keys)] == ["s"]
    assert tasks_search.search('"menu cafe"', keys) == []
    [hit] = tasks_search.search("CAFE", keys)
    assert hit["key"] == "s" and "café" in hit["snippet"].lower()
    # Regex and FTS syntax are just characters.
    assert tasks_search.search('menu* OR "(x)" NEAR', keys) == []


def test_endpoint_reports_its_tokens(projects_dir, tmp_path):
    p = _write(projects_dir, "sess-a", [_user("oscar papa quebec")])
    tasks_search.sync()
    client = TestClient(create_app(start_dir=str(tmp_path)))
    body = client.get("/api/tasks/search", params={"q": 'ab oscar "papa quebec"'}).json()
    assert body["tokens"] == ["oscar", "papa quebec"]
    assert body["hits"] == [{"key": "sess-a", "snippet": body["hits"][0]["snippet"],
                             "count": 1, "tokens": [0, 1], "role": "user",
                             "at": body["hits"][0]["at"], "anchor": "u0"}]
    assert body["hits"][0]["at"] > 0
    # Nothing long enough to look up: no collect, no hits.
    assert client.get("/api/tasks/search", params={"q": "ab c"}).json()["hits"] == []
    assert str(p) in tasks_store.transcripts()


def test_a_re_ask_only_reads(projects_dir, tmp_path, monkeypatch):
    # `refresh=0` (the page's polls while a pass catches up) starts no pass
    # and no key-map refresh: each poll starting the next one kept the page
    # polling a full search every two seconds (review, PR #2797).
    p = _write(projects_dir, "sess-a", [_user("oscar words")])
    tasks_search.sync()
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.get("/api/tasks/search", params={"q": "oscar"}).json()["hits"]
    started, refreshed = [], []
    monkeypatch.setattr(tasks_search, "ensure_fresh", lambda: started.append(1))
    monkeypatch.setattr(tasks_mod, "_refresh_search_keys_soon", lambda: refreshed.append(1))
    monkeypatch.setattr(tasks_mod, "_SEARCH_KEYS_TTL_S", 0.0)
    for url in ("/api/tasks/search", "/api/tasks/sess-a/search"):
        r = client.get(url, params={"q": "oscar", "refresh": "0"})
        assert r.status_code == 200
    assert started == [] and refreshed == []
    client.get("/api/tasks/search", params={"q": "oscar"})
    assert started == [1] and refreshed == [1]
    assert str(p) in tasks_store.transcripts()


def test_row_branches_read_head_and_pr_heads(tmp_path, monkeypatch):
    main = tmp_path / "repo"
    (main / ".git" / "worktrees" / "wt").mkdir(parents=True)
    (main / ".git" / "worktrees" / "wt" / "HEAD").write_text("ref: refs/heads/agent/fix-rail-2\n")
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / ".git").write_text(f"gitdir: {main / '.git' / 'worktrees' / 'wt'}\n")
    # A MAIN checkout (`.git` is a directory): its branch says nothing about
    # this task, so it is skipped — or every row would read "main".
    checkout = tmp_path / "checkout"
    (checkout / ".git").mkdir(parents=True)
    (checkout / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
    # A linked worktree with a detached HEAD names no branch.
    (main / ".git" / "worktrees" / "det").mkdir(parents=True)
    (main / ".git" / "worktrees" / "det" / "HEAD").write_text("0123abcd\n")
    detached = tmp_path / "detached"
    detached.mkdir()
    (detached / ".git").write_text(f"gitdir: {main / '.git' / 'worktrees' / 'det'}\n")
    monkeypatch.setattr(tasks_mod.pr_status, "head_refs",
                        lambda refs: {"o/r#7": "feature/x"} if "o/r#7" in refs else {})
    rec = {"worktrees": [str(checkout), str(wt), str(detached), str(tmp_path / "gone")]}
    assert tasks_mod._row_branches(rec, [{"repo": "o/r", "number": 7}]) == [
        "agent/fix-rail-2", "feature/x"]
    assert tasks_mod._row_branches(None, []) == []


def test_task_messages_lists_one_tasks_matching_messages(projects_dir, tmp_path):
    p = _write(projects_dir, "sess-a", [
        _user("deploy the rail", i=0),
        _assistant({"type": "text", "text": "the rail is deployed"}, i=1),
        _user("unrelated words", i=2),
        _user("rail again", i=3)])
    tasks_search.sync()
    msgs, total, ready, failed = tasks_search.task_messages("rail deploy", str(p))
    # Only the messages holding BOTH (some do), newest first — the hit's count.
    assert ready and not failed and total == 2
    assert [m["snippet"] for m in msgs] == ["the rail is deployed", "deploy the rail"]
    [hit] = tasks_search.search("rail deploy", _keys(p))
    assert hit["count"] == total
    # Claude's text lands on the turn it answers: the typed message before it.
    assert msgs[0]["role"] == "assistant" and msgs[0]["anchor"] == "u0"
    assert msgs[1]["role"] == "user" and msgs[1]["anchor"] == "u0"
    rail = tasks_search.task_messages("rail", str(p))[0]
    assert rail[0]["snippet"] == "rail again" and rail[0]["anchor"] == "u3"
    assert tasks_search.task_messages("rail", str(p), limit=1)[0][0]["snippet"] == "rail again"
    assert tasks_search.task_messages("ab", str(p))[1] == 0

    client = TestClient(create_app(start_dir=str(tmp_path)))
    body = client.get("/api/tasks/sess-a/search", params={"q": "rail deploy"}).json()
    assert body["total"] == 2 and len(body["messages"]) == 2 and body["error"] is False
    assert body["refreshing"] is False
    assert client.get("/api/tasks/nope/search", params={"q": "rail"}).status_code == 404


def test_the_turn_carries_across_an_incremental_read(projects_dir):
    p = _write(projects_dir, "s", [_user("first question", i=0)])
    tasks_search.sync()
    with open(p, "a") as fh:
        fh.write(_line(_assistant({"type": "text", "text": "an answer about zebras"}, i=1)))
    tasks_search.sync()
    [m] = tasks_search.task_messages("zebras", str(p))[0]
    assert m["anchor"] == "u0"


def test_a_line_typed_mid_run_is_a_user_message_that_lands_on_itself(projects_dir):
    # A line typed into a running turn is a `queued_command` attachment, drawn
    # by the chat as its own bubble (keyed by `source_uuid`): it is found as
    # the reader's message, lands on itself, and Claude's text after it answers
    # THAT bubble. Machine-queued commands are nobody's words and move nothing.
    def queued(text, uuid, **extra):
        return {"type": "attachment", "uuid": f"r-{uuid}", "timestamp": "2026-12-09T10:00:03Z",
                "attachment": {"type": "queued_command", "source_uuid": uuid,
                               "prompt": [{"type": "text", "text": text}], **extra}}
    p = _write(projects_dir, "s", [
        _user("start the long job", i=0),
        _assistant({"type": "text", "text": "working on the walrus"}, i=1),
        queued("<terminal-hint>meta</terminal-hint>\n\nalso check the walrus logs", "q1"),
        _assistant({"type": "text", "text": "the walrus logs are clean"}, i=2),
        queued("walrus task-notification done", "q2", commandMode="task-notification"),
        queued("walrus peer note", "q3", origin={"kind": "peer"}),
        queued("walrus meta note", "q4", isMeta=True),
        _assistant({"type": "text", "text": "a walrus notification arrived"}, i=3)])
    tasks_search.sync()
    got = {m["snippet"]: (m["role"], m["anchor"])
           for m in tasks_search.task_messages("walrus", str(p))[0]}
    assert got == {"working on the walrus": ("assistant", "u0"),
                   "also check the walrus logs": ("user", "q1"),
                   "the walrus logs are clean": ("assistant", "q1"),
                   "a walrus notification arrived": ("assistant", "q1")}


def test_snippets_read_as_words_not_markdown():
    md = ("## OpenVPN now\n- **Your Mac's VPN is connected again**\n"
          "| a | b |\n|---|---|\n| **OpenVPN server** | `openvpn` |\n"
          "See [the docs](https://x.y/z) and *this* or _that_.\n```bash\nrun it\n```\n> quoted")
    out = tasks_search.plain(md)
    assert "OpenVPN now" in out and "#" not in out
    assert "Your Mac's VPN is connected again" in out and "**" not in out
    assert "OpenVPN server openvpn" in out and "|" not in out and "---" not in out and "`" not in out
    assert "See the docs and this or that." in out and "https" not in out
    assert "run it" in out and "quoted" in out and "> " not in out
    # snake_case and arithmetic keep their characters.
    assert tasks_search.plain("my_var_name = 2 * 3 * 4") == "my_var_name = 2 * 3 * 4"


def test_a_snippet_is_marked_on_the_plain_words(projects_dir):
    p = _write(projects_dir, "s", [_assistant({"type": "text", "text": "## OpenVPN now\n| **OpenVPN server** |"}, i=0)])
    tasks_search.sync()
    [hit] = tasks_search.search("openvpn server", _keys(p))
    assert hit["snippet"].startswith("OpenVPN now") and "**" not in hit["snippet"] and "|" not in hit["snippet"]


def test_a_key_map_refresh_reads_as_refreshing():
    # A task the expired map does not name yet answers nothing until the
    # refresh lands: the page re-asks only while something says so.
    assert tasks_mod._search_status()["refreshing"] is False
    tasks_mod._SEARCH_KEYS_REFRESHING.set()
    try:
        assert tasks_mod._search_status()["refreshing"] is True
    finally:
        tasks_mod._SEARCH_KEYS_REFRESHING.clear()


def test_a_stale_own_index_that_will_not_delete_is_never_read(projects_dir, state_dir, monkeypatch):
    # Review, #2924: the age check is not "done" until the file is gone.
    p = _write(projects_dir, "sess-a", [_user("the umberlynx note")])
    tasks_search.sync()
    full = tasks_search.path()
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(full + suffix):
            os.utime(full + suffix, (1, 1))
    tasks_search.reset()
    real = os.unlink

    def locked(target, *a, **k):
        if str(target).startswith(full):
            raise PermissionError("in use")
        return real(target, *a, **k)

    monkeypatch.setattr(os, "unlink", locked)
    with pytest.raises(OSError):
        tasks_search._connect()
    assert not tasks_search._own_checked
    assert tasks_search.search("umberlynx", _keys(p)) == []
    monkeypatch.setattr(os, "unlink", real)
    tasks_search.sync()  # the next use deletes it and rebuilds
    assert tasks_search._own_checked
    assert [h["key"] for h in tasks_search.search("umberlynx", _keys(p))] == ["sess-a"]


def test_a_resumed_pass_that_fails_is_not_restarted_at_once(monkeypatch):
    # Review, #2924: the resume flag is cleared as the resumed pass starts.
    import threading
    calls = []

    def boom():
        calls.append(1)
        raise RuntimeError("cannot open")

    monkeypatch.setattr(tasks_search, "sync", boom)
    with tasks_search._STATE:
        tasks_search._unfinished = True
        tasks_search._resume_locked()
    for _ in range(300):
        with tasks_search._STATE:
            if tasks_search._thread is None:
                break
        threading.Event().wait(0.01)
    threading.Event().wait(0.1)
    assert calls == [1] and not tasks_search._unfinished
    assert tasks_search.status()["error"] is True


def test_an_erase_is_honoured_by_another_build_before_its_next_pass(projects_dir, state_dir, monkeypatch):
    # Review, #2924: B's index still holds A's erased session until B's next
    # pass; B's answers leave it out meanwhile.
    gone = _write(projects_dir, "sess-a", [_user("the larkspurvole plan")])
    keep = _write(projects_dir, "sess-b", [_user("larkspurvole elsewhere")])
    _as(monkeypatch, "b")
    tasks_search.sync()
    keys = _keys(gone, keep)
    assert {h["key"] for h in tasks_search.search("larkspurvole", keys)} == {"sess-a", "sess-b"}
    _as(monkeypatch, "a")
    tasks_search.forget("sess-a", str(gone))
    _as(monkeypatch, "b")
    with tasks_search._STATE:
        tasks_search._built = True  # B already built; no pass runs here
    assert {h["key"] for h in tasks_search.search("larkspurvole", keys)} == {"sess-b"}
    assert tasks_search.task_messages("larkspurvole", str(gone))[:2] == ([], 0)
    assert tasks_search.task_messages("larkspurvole", str(keep))[1] == 1


def test_a_pending_unlink_of_an_unreadable_index_never_blocks_a_pass(projects_dir, state_dir):
    # Review, #2924: the pending delete runs before the index is opened.
    p = _write(projects_dir, "sess-a", [_user("the quillmarten note")])
    own = state_dir / os.path.basename(tasks_search.path())
    own.write_bytes(b"not a database")
    tasks_search._mark_pending(own.name, "unlink")
    tasks_search.sync()
    assert tasks_search._read_pending() == {}
    assert [h["key"] for h in tasks_search.search("quillmarten", _keys(p))] == ["sess-a"]
    own.write_bytes(b"not a database")
    tasks_search._mark_pending(own.name, "unlink")
    tasks_search.reset()
    tasks_search.redo_pending().join(5)  # the startup catch-up too
    assert not own.exists() and tasks_search._read_pending() == {}


def test_a_re_ask_rebuilds_a_vanished_index_inside_the_cooldown(projects_dir, monkeypatch):
    # Review, #2924: a missing file with no pass running is not "building"
    # for the rest of the freshness window; a failed pass keeps its cooldown.
    import time as _time
    started = []
    monkeypatch.setattr(tasks_search, "sync", lambda: started.append(1))
    with tasks_search._STATE:
        tasks_search._built = True
        tasks_search._last_pass = _time.monotonic()
    tasks_search.ensure_started()
    for _ in range(300):
        with tasks_search._STATE:
            if tasks_search._thread is None:
                break
        _time.sleep(0.01)
    assert started == [1]
    with tasks_search._STATE:
        tasks_search._failed = True
        tasks_search._last_pass = _time.monotonic()
    tasks_search.ensure_started()
    assert started == [1]
