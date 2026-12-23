"""One chat's transcript to another folder (`claude_session_move.move_session`,
D1816). These are people's real histories: every test here ends on "no line is
lost". Temp dirs only.
"""
import json
import os
import threading

import pytest

from fused_render import claude_session_move as move
from fused_render import tasks_store

SID = "s1"


@pytest.fixture(autouse=True)
def store(tmp_path, monkeypatch):
    from fused_render.claude_agent import agent

    root = tmp_path / "projects"
    root.mkdir()
    monkeypatch.setattr(move, "PROJECTS_DIR", str(root))
    monkeypatch.setattr(move, "SESSIONS_DIR", str(tmp_path / "sessions"))
    monkeypatch.setattr(move.roots, "projects_roots", lambda d: [("claude", d)])
    monkeypatch.setattr(move.roots, "sessions_roots", lambda d: [("claude", d)])
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "home" / "claude-sessions"))
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    move._DIVERGED.clear()
    return root


class Chat:
    def __init__(self, root, tmp_path):
        self.old, self.new = str(tmp_path / "Personal"), str(tmp_path / "Personal" / "reddit.com")
        self.bucket, self.target = root / move.munge(self.old), root / move.munge(self.new)
        self.src, self.dst = self.bucket / f"{SID}.jsonl", self.target / f"{SID}.jsonl"
        self.side, self.new_side = self.bucket / SID, self.target / SID
        self.bucket.mkdir()
        self.write(self.src, 3)

    def rows(self, n, cwd):
        out = [{"type": "user", "cwd": cwd, "n": 0, "message": {"content": "hi"}}]
        for i in range(1, n):
            out.append({"type": "assistant", "cwd": cwd, "n": i, "message": {"content": [
                {"type": "text", "text": f"reply {i} {self.old}/notes.md"}]}})
        return out

    def write(self, path, n, cwd=None):
        path.parent.mkdir(exist_ok=True)
        path.write_text("".join(json.dumps(r) + "\n" for r in self.rows(n, cwd or self.old)))

    def add(self, path, n):
        with open(path, "a") as fh:
            fh.write(json.dumps({"type": "assistant", "cwd": self.old, "n": n, "message": {"content": []}}) + "\n")

    def ns(self, path):
        return [json.loads(line)["n"] for line in path.read_text().splitlines()]

    def go(self):
        return move.move_session(SID, self.old, self.new)

    def left(self):
        return sorted(p.name for d in (self.bucket, self.target) if d.is_dir() for p in d.iterdir())


@pytest.fixture()
def chat(store, tmp_path):
    return Chat(store, tmp_path)


def test_moved_whole_with_its_mode_and_times(chat):
    os.chmod(chat.src, 0o600)
    os.utime(chat.src, ns=(10**18, 10**18))
    assert chat.go() == move.MOVED
    st = os.stat(chat.dst)
    assert st.st_mode & 0o777 == 0o600 and st.st_mtime_ns == 10**18
    assert chat.ns(chat.dst) == [0, 1, 2] and chat.left() == [f"{SID}.jsonl"]
    assert {json.loads(x)["cwd"] for x in chat.dst.read_text().splitlines()} == {chat.new}
    assert f"{chat.old}/notes.md" in chat.dst.read_text(), "a file still in the old folder"
    assert chat.go() == move.MOVED, "asked again: still moved"


def test_only_the_rows_own_cwd_and_its_side_folders_paths_change(chat):
    ref = f"{chat.side}/tool-results/a.txt"
    row = {"type": "user", "toolUseResult": {"cwd": chat.old, "file": ref}, "cwd": chat.old, "n": 0,
           "message": {"content": [{"type": "tool_use", "input": {"cwd": chat.old}}]}}
    done = json.dumps({"type": "assistant", "message": {"content": []}})
    raw = json.dumps(row) + "\nnot json \"cwd\": " + json.dumps(chat.old) + "\n" + done + "\n"
    chat.src.write_text(raw)
    assert chat.go() == move.MOVED
    first, second, _ = chat.dst.read_text().splitlines()
    got = json.loads(first)
    assert got["cwd"] == chat.new
    assert got["toolUseResult"] == {"cwd": chat.old, "file": f"{chat.new_side}/tool-results/a.txt"}
    assert got["message"] == row["message"]
    assert second == raw.splitlines()[1]


def test_resumed_during_the_copy_keeps_every_line(chat, monkeypatch):
    real = move._put

    def put(src, dst, rewrite=None):
        out = real(src, dst, rewrite)
        if src == str(chat.src):
            chat.add(chat.src, 3)          # a terminal's `claude --resume`
        return out
    monkeypatch.setattr(move, "_put", put)
    assert chat.go() == move.WAITING
    assert chat.ns(chat.src) == [0, 1, 2, 3] and not chat.dst.exists()
    monkeypatch.setattr(move, "_put", real)
    assert chat.go() == move.MOVED and chat.ns(chat.dst) == [0, 1, 2, 3]


def test_a_line_written_as_the_source_is_set_aside_is_kept(chat, monkeypatch):
    real = os.rename

    def rename(a, b):
        real(a, b)
        if b.endswith(move._ASIDE):
            chat.add(b, 3)                 # a writer that had it open
    monkeypatch.setattr(move.os, "rename", rename)
    assert chat.go() == move.WAITING
    monkeypatch.setattr(move.os, "rename", real)
    assert chat.ns(chat.src) == [0, 1, 2, 3] and chat.go() == move.MOVED
    assert chat.ns(chat.dst) == [0, 1, 2, 3]


def test_a_transcript_begun_anew_as_the_old_one_goes_is_never_written_over(chat, monkeypatch):
    real = os.rename

    def rename(a, b):
        real(a, b)
        if b.endswith(move._ASIDE):
            chat.add(chat.src, 9)
    monkeypatch.setattr(move.os, "rename", rename)
    assert chat.go() == move.WAITING
    monkeypatch.setattr(move.os, "rename", real)
    assert chat.ns(chat.src) == [9] and chat.ns(chat.dst) == [0, 1, 2]
    assert chat.go() == move.WAITING, "two histories: both kept"
    assert chat.ns(chat.src) == [9] and chat.ns(chat.dst) == [0, 1, 2]


@pytest.mark.parametrize("cut", [False, True])
def test_a_copy_cut_short_is_made_whole(chat, cut):
    """A crash after a copy, the chat going on in the old place since; `cut`:
    the copy ends mid-line."""
    chat.write(chat.dst, 2, chat.new)
    if cut:
        chat.dst.write_bytes(chat.dst.read_bytes()[:-20])
    assert chat.go() == move.MOVED
    assert chat.ns(chat.dst) == [0, 1, 2] and not chat.src.exists()


def test_a_crash_after_the_copy_is_finished_and_new_turns_stay(chat):
    chat.write(chat.dst, 4, chat.new)       # copied, then resumed in its new place
    assert chat.go() == move.MOVED
    assert chat.ns(chat.dst) == [0, 1, 2, 3] and not chat.src.exists()


def test_two_different_histories_are_both_kept_and_not_called_done(chat, caplog):
    chat.write(chat.dst, 3, chat.new)
    chat.add(chat.src, 7)
    chat.add(chat.dst, 8)
    before = chat.src.read_bytes(), chat.dst.read_bytes()
    assert [chat.go(), chat.go()] == [move.WAITING] * 2
    assert (chat.src.read_bytes(), chat.dst.read_bytes()) == before
    assert sum("both are kept" in r.message for r in caplog.records) == 1
    assert chat.left() == [f"{SID}.jsonl"] * 2, "no temp files"


def test_the_side_folder_goes_first_and_merges(chat):
    for rel, text in (("tool-results/a.txt", "A"), ("tool-results/b.txt", "B")):
        path = chat.side / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    (chat.side / "subagents").mkdir()
    (chat.side / "subagents" / "agent-1.jsonl").write_text(json.dumps({"cwd": chat.old}) + "\n")
    (chat.new_side / "tool-results").mkdir(parents=True)
    (chat.new_side / "tool-results" / "a.txt").write_text("A")
    (chat.new_side / "tool-results" / "c.txt").write_text("C")
    assert chat.go() == move.MOVED
    assert not chat.side.exists()
    assert {p.name: p.read_text() for p in (chat.new_side / "tool-results").iterdir()} == {"a.txt": "A", "b.txt": "B", "c.txt": "C"}
    assert json.loads((chat.new_side / "subagents" / "agent-1.jsonl").read_text()) == {"cwd": chat.new}


def test_a_side_file_that_differs_keeps_everything_where_it_is(chat):
    for side, text in ((chat.side, "one"), (chat.new_side, "two")):
        side.mkdir(parents=True)
        (side / "x.txt").write_text(text)
    assert chat.go() == move.WAITING
    assert chat.src.exists() and (chat.side / "x.txt").read_text() == "one"
    assert (chat.new_side / "x.txt").read_text() == "two"


def test_a_crash_before_the_side_folder_went_is_finished(chat, monkeypatch):
    chat.side.mkdir()
    (chat.side / "x.txt").write_text("x")
    real = move._drop_side
    monkeypatch.setattr(move, "_drop_side", lambda *a: (_ for _ in ()).throw(OSError("crash")))
    assert chat.go() == move.WAITING and not chat.src.exists()
    monkeypatch.setattr(move, "_drop_side", real)
    assert chat.go() == move.MOVED
    assert (chat.new_side / "x.txt").read_text() == "x" and not chat.side.exists()


def test_the_side_folder_is_finished_when_the_transcript_went_before(chat):
    chat.write(chat.dst, 3, chat.new)
    chat.src.unlink()
    chat.side.mkdir()
    (chat.side / "x.txt").write_text("x")
    assert chat.go() == move.MOVED
    assert (chat.new_side / "x.txt").read_text() == "x" and not chat.side.exists()


@pytest.mark.parametrize("copied", [True, False])
def test_a_crash_with_the_source_set_aside_is_taken_up(chat, copied):
    if copied:
        chat.write(chat.dst, 3, chat.new)
    os.rename(chat.src, str(chat.src) + move._ASIDE)
    assert chat.go() == move.MOVED
    assert chat.ns(chat.dst) == [0, 1, 2] and chat.left() == [f"{SID}.jsonl"]


def test_two_at_once_lose_nothing(chat):
    chat.write(chat.src, 3000)
    start, got = threading.Barrier(4), []

    def run():
        start.wait()
        got.append(chat.go())
    threads = [threading.Thread(target=run) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert move.MOVED in got and set(got) <= {move.MOVED, move.WAITING}
    assert chat.ns(chat.dst) == list(range(3000)) and chat.left() == [f"{SID}.jsonl"]


def test_the_lock_is_the_one_a_resume_takes(chat, tmp_path, monkeypatch):
    """`agent._web_resume` spells the path itself (it may not import this)."""
    from fused_render.claude_agent import agent

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    os.makedirs(tasks_store.STATE_DIR, exist_ok=True)
    with open(os.path.join(tasks_store.STATE_DIR, "web.json"), "w") as fh:
        json.dump({SID: {"origin": chat.new}}, fh)
    os.makedirs(chat.new)
    monkeypatch.setattr(agent, "PROJECTS", move.PROJECTS_DIR)
    seen = []

    @agent._web_resume
    def start(file, message, session_id, model=""):
        seen.append((file, chat.go()))
        return "ran"
    assert start(chat.new, "hi", SID) == "ran"
    assert seen == [(chat.old, move.WAITING)], "started where the transcript is; no move meanwhile"
    assert chat.go() == move.MOVED
    start(chat.old, "hi", session_id=SID)
    assert seen[-1][0] == chat.new


def test_a_chat_one_of_our_hosts_holds_is_running(chat, tmp_path, monkeypatch):
    from fused_render.claude_agent import agent

    run = tmp_path / "runs" / "20261223-000000-abc"
    run.mkdir(parents=True)
    (run / "meta.json").write_text(json.dumps({"resumed_from": SID}))
    (run / "pid").write_text(str(os.getpid()))
    assert chat.go() == move.WAITING, "just started: no host.json yet"
    (run / "host.json").write_text(json.dumps({"pid": os.getpid()}))
    assert chat.go() == move.WAITING
    (run / "host.json").unlink()
    (run / "pid").unlink()
    assert chat.go() == move.MOVED


def test_unreadable_is_asked_again_and_absent_is_said(chat):
    chat.src.write_text("no rows with a folder\n")
    assert chat.go() == move.WAITING and chat.src.exists()
    chat.src.unlink()
    assert chat.go() == move.ABSENT


def test_a_failed_write_leaves_the_source_and_no_temp_file(chat, monkeypatch):
    monkeypatch.setattr(move.os, "fsync", lambda fd: (_ for _ in ()).throw(OSError("full")))
    assert chat.go() == move.WAITING
    assert chat.ns(chat.src) == [0, 1, 2] and chat.left() == [f"{SID}.jsonl"]
