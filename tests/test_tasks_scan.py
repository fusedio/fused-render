"""The listing's read of a transcript and of the disk around it (D1610).

Two rewrites that must not change an answer: the line screens (one pass per
key where there were two per spelling) and the reader (a block at a time
where it took the file whole). Each is pinned against the definition it
replaced. And the one-pass disk memo: a build asks the disk each question
once, and nothing it learned outlives the build.
"""
import itertools
import json
import os
import random
import threading
from pathlib import PureWindowsPath

import pytest

from fused_render import _view_url_codec, current_apps, tasks_store
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod
from tests.test_tasks_api import _ai_title, _already_using, _assistant, _user, _write_transcript


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))


@pytest.fixture()
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture()
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state" / "claude-sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(d))
    _already_using(d)
    return d


@pytest.fixture(autouse=True)
def _clear_caches():
    tasks_mod.reset_cache()
    yield
    tasks_mod.reset_cache()


# ------------------------------------------------------------ the line screens

# The definitions `_line_verdict` replaced, word for word.
_OLD_USER = ('"type":"user"', '"type": "user"')
_OLD_SIDECHAIN = ('"isSidechain":true', '"isSidechain": true')
_OLD_API_ERROR = ('"isApiErrorMessage":true', '"isApiErrorMessage": true')
_OLD_ASSISTANT = ('"type":"assistant"', '"type": "assistant"')
_OLD_TEXT = ('"type":"text"', '"type": "text"')


def _old_reply_fate(line):
    if any(hint in line for hint in _OLD_USER):
        return None
    if any(hint in line for hint in _OLD_SIDECHAIN):
        return None
    if any(hint in line for hint in _OLD_API_ERROR):
        return True
    if (any(hint in line for hint in _OLD_ASSISTANT)
            and any(hint in line for hint in _OLD_TEXT)):
        return False
    return None


def _old_assistant_row(line):
    if any(hint in line for hint in _OLD_USER):
        return False
    if any(hint in line for hint in _OLD_SIDECHAIN):
        return False
    return any(hint in line for hint in _OLD_ASSISTANT)


_FRAGMENTS = [
    '"type":"user"', '"type": "user"', '"type":"assistant"', '"type": "assistant"',
    '"type":"text"', '"type": "text"', '"type":"tool_use"', '"type":  "user"',
    '"isSidechain":true', '"isSidechain": true', '"isSidechain":false',
    '"isApiErrorMessage":true', '"isApiErrorMessage": true',
    '"isApiErrorMessage":false', '\\"type\\":\\"user\\"', '"type":', '"type":"',
    '"userType":"external"', "plain words", '"role":"user"', '"type":"usermore"',
]


def test_the_one_pass_screen_answers_as_the_two_spelling_screen_did():
    lines = ["", "{}"]
    for n in (1, 2, 3):
        for combo in itertools.permutations(_FRAGMENTS, n):
            lines.append("{" + ",".join(combo) + "}")
            if len(lines) > 9000:
                break
    rng = random.Random(7)
    for _ in range(3000):
        lines.append("".join(rng.choice(_FRAGMENTS + [",", " ", "x"])
                             for _ in range(rng.randint(1, 9))))
    for line in lines:
        assert tasks_mod._line_verdict(line) == (
            _old_reply_fate(line),
            # An error row is never asked whether it is an assistant row
            # (`_note_served` leaves first), and the old screen answered it
            # the same way all the same.
            _old_assistant_row(line)), line
        assert tasks_mod._reply_fate(line) == _old_reply_fate(line)
        assert tasks_mod._assistant_row(line) == _old_assistant_row(line)


def test_a_worktree_line_is_still_noted_through_the_one_word_screen():
    rec = tasks_mod._new_scan()
    tasks_mod._absorb(rec, json.dumps({
        "type": "user", "cwd": "/repo",
        "toolUseResult": {"worktreePath": "/repo/.claude/worktrees/wt-1"}}))
    assert rec["worktrees"] == ["/repo/.claude/worktrees/wt-1"]


# -------------------------------------------------------------- the block reader


def _records():
    big = "é" * 5000 + " " + "x" * 9000  # multi-byte, and longer than a block
    return [
        _user("first words", 1_700_000_000.0),
        _assistant("a reply\nsecond line", 1_700_000_010.0),
        _user(big, 1_700_000_020.0),
        _assistant("see https://github.com/acme/app/pull/12", 1_700_000_030.0),
        _ai_title("A title"),
        _user("last words", 1_700_000_040.0),
        _assistant("the newest reply", 1_700_000_050.0),
    ]


def _write_raw(projects_dir, records):
    """`_write_transcript` with the bytes Claude Code writes: UTF-8, not
    `\\u` escapes — so a multi-byte character really is several bytes on
    disk, and a block boundary can fall beside one."""
    d = projects_dir / "-encoded-sess-a"
    d.mkdir(parents=True, exist_ok=True)
    path = d / "sess-a.jsonl"
    lines = []
    for i, record in enumerate(records):
        record = {**record, "cwd": "/p", "sessionId": "sess-a", "uuid": f"sess-a-{i}"}
        lines.append(json.dumps(record, ensure_ascii=False))
    path.write_bytes(("\n".join(lines) + "\n").encode("utf-8"))
    return path


@pytest.mark.parametrize("block", [7, 64, 1000, 4096])
def test_a_transcript_read_in_blocks_is_the_transcript_read_whole(
        projects_dir, monkeypatch, block):
    path = str(_write_raw(projects_dir, _records()))
    assert "é".encode("utf-8") * 3 in open(path, "rb").read()
    whole = tasks_mod._rescan(path)

    monkeypatch.setattr(tasks_mod, "_SCAN_BLOCK", block)
    assert tasks_mod._rescan(path) == whole

    assert whole["count"] == 3 and whole["title"] == "A title"
    assert whole["tail"][1]["body"].startswith("é" * 2000)
    assert whole["reply"] == "the newest reply"
    assert whole["prs"][0]["number"] == 12
    assert whole["offset"] == whole["size"] == os.path.getsize(path)


@pytest.mark.parametrize("block", [7, 64, 4096])
def test_a_half_written_last_line_waits_for_its_newline(projects_dir, monkeypatch, block):
    monkeypatch.setattr(tasks_mod, "_SCAN_BLOCK", block)
    path = _write_transcript(projects_dir, "sess-a", "/p", _records()[:2])
    full = os.path.getsize(path)
    half = json.dumps({**_user("half written", 1_700_000_060.0), "cwd": "/p"})
    with path.open("a") as f:
        f.write(half[:40])

    rec = tasks_mod._scan(str(path))
    assert rec["count"] == 1 and rec["offset"] == full

    with path.open("a") as f:
        f.write(half[40:] + "\n")
    rec = tasks_mod._scan(str(path))
    assert rec["count"] == 2 and rec["tail"][-1]["body"] == "half written"
    assert rec["offset"] == os.path.getsize(path)


# ------------------------------------------------------------- one pass, one ask


def _stats_of(monkeypatch, path):
    """Every `os.stat` of `path` (which `getsize`, `getmtime` and `exists` are)."""
    seen = []
    real_stat = os.stat

    def counting_stat(target, *args, **kwargs):
        if isinstance(target, (str, os.PathLike)) and os.fspath(target) == str(path):
            seen.append(target)
        return real_stat(target, *args, **kwargs)

    monkeypatch.setattr(os, "stat", counting_stat)
    return seen


def test_a_listing_build_stats_each_transcript_once(projects_dir, state_dir, monkeypatch):
    path = _write_transcript(projects_dir, "sess-a", "/home/me/proj", _records())
    os.utime(path, (1_700_000_000, 1_700_000_000))
    tasks_mod._task_rows()  # the read; the build below is the warm one
    seen = _stats_of(monkeypatch, path)

    rows = tasks_mod._task_rows()

    assert [r["key"] for r in rows] == ["sess-a"]
    assert len(seen) == 1


def test_the_memo_is_one_pass_long_and_the_calling_thread_s(tmp_path, monkeypatch):
    target = tmp_path / "t.jsonl"
    target.write_text("x")
    seen = _stats_of(monkeypatch, target)

    # Outside a pass: every ask reaches the disk.
    tasks_mod._transcript_stat(str(target))
    tasks_mod._transcript_stat(str(target))
    assert len(seen) == 2

    with tasks_mod._disk_memo():
        first = tasks_mod._transcript_stat(str(target))
        with tasks_mod._disk_memo():  # nested: the same view
            target.write_text("grown")
            assert tasks_mod._transcript_stat(str(target)) == first
        # Another thread is not in this pass: it asks the disk, and sees the
        # file as it is now.
        elsewhere = {}
        other = threading.Thread(
            target=lambda: elsewhere.setdefault("stat", tasks_mod._transcript_stat(str(target))))
        other.start()
        other.join(10)
        assert elsewhere["stat"] != first and elsewhere["stat"][0] == len("grown")
        assert tasks_mod._fs("exists", str(target)) is True
        target.unlink()
        assert tasks_mod._fs("exists", str(target)) is True
        assert tasks_mod._realpath(str(tmp_path)) == os.path.realpath(str(tmp_path))
    assert len(seen) == 5  # this pass: one stat, one `exists`; the other thread: one

    # The pass is over: the disk is asked again, and says the file is gone.
    assert tasks_mod._transcript_stat(str(target)) is None
    assert tasks_mod._fs("exists", str(target)) is False


def test_a_row_owns_the_canvas_dict_the_memo_answered_with(tmp_path, monkeypatch):
    monkeypatch.setattr(tasks_mod, "_task_canvas_of",
                        lambda target: {"env": "prod", "name": "c", "file": ""})
    with tasks_mod._disk_memo():
        one = tasks_mod._task_canvas("/x/c")
        two = tasks_mod._task_canvas("/x/c")
    assert one == two and one is not two


def test_a_cached_tombstone_answer_does_not_open_the_transcript(tmp_path, monkeypatch):
    path = tmp_path / "s.jsonl"
    path.write_text(json.dumps({
        "type": "user", "timestamp": "2023-11-14T22:14:00Z",
        "message": {"role": "user", "content": "hello"}}) + "\n")
    assert tasks_store.user_row_after(str(path), 1.0) is True

    import builtins

    opened = []
    real_open = builtins.open

    def counting_open(file, *args, **kwargs):
        if str(file) == str(path):
            opened.append(file)
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", counting_open)
    assert tasks_store.user_row_after(str(path), 1.0) is True
    assert opened == []
    # A different question, or different bytes, is read.
    assert tasks_store.user_row_after(str(path), 2_000_000_000.0) is False
    assert len(opened) == 1


# --------------------------------------------------- the desk's pass over the rows


def _old_unread(folder, opened_at, rows):
    for row in rows:
        if row.get("status") in current_apps._NOT_FINISHED:
            continue
        project = str(row.get("project") or "")
        if not project or not current_apps.is_under(project, folder):
            continue
        count = row.get("unread")
        if isinstance(count, (int, float)) and not isinstance(count, bool) and count <= 0:
            continue
        if float(row.get("happened_at") or 0.0) > opened_at:
            return True
    return False


def _old_active_at(folder, rows):
    newest = 0.0
    for row in rows:
        if row.get("status") == "archived":
            continue
        project = str(row.get("project") or "")
        if not project or not current_apps.is_under(project, folder):
            continue
        newest = max(newest, float(row.get("happened_at") or 0.0))
    return newest


def test_the_desk_s_one_pass_answers_as_its_per_app_loops_did():
    rng = random.Random(11)
    folders = ["/a", "/a/b", "/a/b2", "/c", "/c/d/e", "/zz"]
    statuses = ["done", "blocked", "upcoming", "in_progress", "needs_attention",
                "archived", "queued"]
    for _ in range(200):
        rows = []
        for _ in range(rng.randint(0, 25)):
            row = {"status": rng.choice(statuses),
                   "project": rng.choice(folders + ["", "/a/b/deep", "/other"]),
                   "happened_at": rng.choice([0.0, None, 5.0, 10.0, 15.5])}
            unread = rng.choice([None, 0, 1, 3, True, False, -1])
            if unread is not None:
                row["unread"] = unread
            rows.append(row)
        facts = current_apps._project_facts(rows)
        for folder in folders:
            for opened_at in (0.0, 5.0, 12.0, 99.0):
                assert current_apps._app_facts(folder, opened_at, facts) == (
                    _old_unread(folder, opened_at, rows),
                    _old_active_at(folder, rows)), (folder, opened_at, rows)


# -------------------------------------------------------------- the path's shape


@pytest.mark.parametrize("path", [
    "/Users/me/proj", "", "relative/x", "C:\\Users\\me", "C:/Users/me", "C:foo",
    "c:\\", "\\\\server\\share\\x", "\\\\server\\c:\\x", "/odd:name/in/posix",
    "a:b", ":", "//host/share:/x",
])
def test_is_drive_path_answers_as_the_path_object_did(path):
    p = PureWindowsPath(path)
    assert _view_url_codec._is_drive_path(path) == (p.drive.endswith(":") and bool(p.root))
